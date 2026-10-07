#!/usr/bin/env python3
"""Resident CPU Qwen3-ASR-0.6B with bounded incremental PCM sessions.

The incremental accumulated-audio/prefix-rollback strategy follows Qwen's
Apache-2.0 streaming implementation: https://github.com/QwenLM/Qwen3-ASR
Loopback clients use independent CPU admission; image and speech GPU jobs cannot suspend ASR.
"""

import asyncio
import base64
import io
import json
import math
import os
import re
import threading
import time
from contextlib import asynccontextmanager, suppress
from contextvars import copy_context
from functools import partial
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field
from qwen_asr import Qwen3ASRModel

engine = None
operation = threading.Lock()
ROOT = Path(os.environ.get("ASR_MODEL_ROOT", "/model"))
MODEL_NAME = "Qwen3-ASR-0.6B"
MODEL_REVISION = "5eb144179a02acc5e5ba31e748d22b0cf3e303b0"
LANGUAGES = json.loads((ROOT / "config.json").read_text())["support_languages"]
TEMPLATE = (
    "<|im_start|>system\n{context}<|im_end|>\n<|im_start|>user\n"
    "<|audio_start|><|audio_pad|><|audio_end|><|im_end|>\n<|im_start|>assistant\n"
)


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    language: str | None = None
    context: str = Field(default="", max_length=2000)
    max_new_tokens: int = Field(default=128, ge=64, le=4096)
    chunk_seconds: float = Field(default=1.0, ge=0.5, le=2.0)

    def checked(self):
        if self.language and self.language.lower() not in {x.lower() for x in LANGUAGES}:
            raise ValueError("Unsupported recognition language")
        return self


class CpuEngine:
    def __init__(self):
        torch.set_num_threads(int(os.environ.get("ASR_CPU_THREADS", "4")))
        torch.set_num_interop_threads(1)
        # Explicit placement and a CPU-only wheel make GPU allocation impossible.
        self.asr = Qwen3ASRModel.from_pretrained(
            str(ROOT),
            dtype=torch.bfloat16,
            device_map="cpu",
            attn_implementation="sdpa",
            local_files_only=True,
            max_inference_batch_size=1,
            max_new_tokens=128,
        )
        if any(p.device.type != "cpu" for p in self.asr.model.parameters()):
            raise RuntimeError("Recognition must use CPU exclusively")
        self.asr.model.eval()

    def get_tokenizer(self):
        return self.asr.processor.tokenizer

    def decode(self, prompt, samples, budget):
        inputs = (
            self.asr.processor(text=[prompt], audio=[samples], return_tensors="pt", padding=True)
            .to("cpu")
            .to(torch.bfloat16)
        )
        with torch.inference_mode():
            output = self.asr.model.generate(**inputs, max_new_tokens=budget, do_sample=False)
        tokens = output.sequences[:, inputs["input_ids"].shape[1] :]
        if tokens.shape[1] >= budget:
            raise ValueError("Recognition generation/context budget exhausted")
        return self.asr.processor.batch_decode(
            tokens, skip_special_tokens=True, clean_up_tokenization_spaces=False
        )[0]


def initialize():
    global engine
    config = json.loads((ROOT / "config.json").read_text())
    if config["thinker_config"]["text_config"]["hidden_size"] != 1024:
        raise RuntimeError("Expected the provisioned Qwen3-ASR-0.6B model")
    engine = CpuEngine()
    engine.decode(TEMPLATE.format(context=""), np.zeros(16000, dtype=np.float32), 64)


@asynccontextmanager
async def lifespan(_app):
    await asyncio.to_thread(initialize)
    yield


app = FastAPI(lifespan=lifespan)


async def native_call(function, *args, **kwargs):
    # A cancelled HTTP/WS task must not release admission while its native CPU
    # thread still runs. Join it before propagating cancellation.
    # Use an executor future rather than a child Task: event-loop shutdown
    # cancels Tasks directly, even when a parent shields them.
    task = asyncio.get_running_loop().run_in_executor(
        None, copy_context().run, partial(function, *args, **kwargs)
    )
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Shutdown and disconnect can both cancel the request. Keep shielding
        # the native worker through every cancellation until its CPU work ends.
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        with suppress(Exception):
            task.result()
        raise


@app.get("/health")
def health():
    return {
        "ok": engine is not None,
        "resident": engine is not None,
        "active": operation.locked(),
        "model": MODEL_NAME,
        "device": "cpu",
        "backend": "transformers",
        "chunk_seconds": 1.0,
    }


@app.get("/v1/asr")
def metadata():
    return {
        **health(),
        "gpu": "",
        "languages": LANGUAGES,
        "models": {"repo": "Qwen/Qwen3-ASR-0.6B", "revision": MODEL_REVISION},
        "max_duration_seconds": 1800,
        "streaming": True,
        "stream_chunk_seconds": 1.0,
        "chunk_seconds": 15,
        "defaults": {"language": None, "context": "", "max_new_tokens": 1024},
    }


class Incremental:
    def __init__(self, options, model):
        self.options, self.model = options, model
        self.audio = np.zeros(0, dtype=np.float32)
        self.raw, self.completed, self.text, self.language = "", [], "", None
        self.chunks, self.duration = 0, 0
        self.tokenizer = model.get_tokenizer()

    def decode(self, samples, final=False):
        self.audio = np.concatenate((self.audio, samples))
        self.duration += len(samples) / 16000
        if (len(self.audio) == 0 and final) or (
            len(self.audio) and np.max(np.abs(self.audio)) < 0.00001
        ):
            if len(self.audio) >= 15 * 16000:
                self.audio = np.zeros(0, dtype=np.float32)
            return {
                "type": "final" if final else "partial",
                "text": self.text,
                "language": self.language,
                "durationMs": round(self.duration * 1000),
                "model": MODEL_NAME,
            }
        prefix = ""
        if self.chunks >= 2:
            tokens = self.tokenizer.encode(self.raw)
            for rollback in range(5, len(tokens) + 1):
                prefix = self.tokenizer.decode(tokens[:-rollback])
                if "\ufffd" not in prefix:
                    break
        prompt = TEMPLATE.format(context=self.options.context)
        if self.options.language:
            language = next(x for x in LANGUAGES if x.lower() == self.options.language.lower())
            prompt += f"language {language}<asr_text>"
        prompt += prefix
        # Respect the engine context as well as the requested generation budget.
        # Failure is explicit if either budget is exhausted, never silent truncation.
        available = (
            2048 - len(self.tokenizer.encode(prompt)) - math.ceil(len(self.audio) / 16000 * 30) - 32
        )
        if available < 64:
            raise ValueError("Recognition context is too long for the streaming engine")
        budget = min(self.options.max_new_tokens, available)
        self.raw = prefix + self.model.decode(prompt, self.audio, budget)
        if self.options.language:
            text, language = self.raw, self.options.language
        else:
            match = re.fullmatch(r"language\s+(.+?)<asr_text>(.*)", self.raw, re.S)
            language, text = (match.group(1), match.group(2)) if match else (None, "")
        self.language = language
        self.text = " ".join([*self.completed, text.strip()]).strip()
        self.chunks += 1
        # Keep encoder work bounded for long commands. These are segment
        # boundaries, not word alignment; every submitted sample is decoded.
        if len(self.audio) >= 15 * 16000 and not final:
            self.completed.append(text.strip())
            self.audio, self.raw, self.chunks = np.zeros(0, dtype=np.float32), "", 0
        return {
            "type": "final" if final else "partial",
            "text": self.text,
            "language": self.language,
            "durationMs": round(self.duration * 1000),
            "model": MODEL_NAME,
        }


class Recorded(Options):
    max_new_tokens: int = Field(default=1024, ge=64, le=4096)
    audio: str = Field(min_length=1, max_length=90_000_000)


@app.post("/v1/audio/transcriptions")
async def transcribe(data: Recorded, request: Request):
    data.checked()
    if engine is None or not operation.acquire(blocking=False):
        raise HTTPException(409, "Recognition unavailable or busy")
    started = time.monotonic()
    try:
        binary = base64.b64decode(data.audio, validate=True)
        if len(binary) > 64 * 1024 * 1024:
            raise ValueError("Audio exceeds 64 MiB")
        samples, rate = sf.read(io.BytesIO(binary), dtype="float32")
        if (
            rate != 16000
            or samples.ndim != 1
            or not np.isfinite(samples).all()
            or not 0 < len(samples) <= 1800 * 16000
        ):
            raise ValueError("Expected bounded mono 16k WAV")
        state = Incremental(data, engine)
        segments = []
        for start in range(0, len(samples), 15 * rate):
            if await request.is_disconnected():
                raise HTTPException(499, "Recognition cancelled")
            chunk = samples[start : start + 15 * rate]
            if np.max(np.abs(chunk)) < 0.00001:
                state.duration += len(chunk) / rate
                continue
            event = await native_call(state.decode, chunk)
            text = (
                state.completed[-1]
                if len(chunk) == 15 * rate
                else event["text"].removeprefix(" ".join(state.completed)).strip()
            )
            if text:
                segments.append(
                    {
                        "startMs": round(start / rate * 1000),
                        "endMs": round((start + len(chunk)) / rate * 1000),
                        "text": text,
                    }
                )
        text = " ".join(x["text"] for x in segments)
        if len(text) > 250000:
            raise ValueError("Transcript too long")
        return {
            "transcript": text,
            "language": state.language,
            "durationMs": round(len(samples) / rate * 1000),
            "transcriptionModel": MODEL_NAME,
            "transcriptionStatus": "complete" if text else "no_speech",
            "segments": segments,
            "device": "cpu",
            "seconds": round(time.monotonic() - started, 3),
        }
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(500, "Recognition failed") from None
    finally:
        operation.release()


@app.websocket("/ws/asr")
@app.websocket("/v1/asr/stream")
async def stream(websocket: WebSocket):
    await websocket.accept()
    if engine is None or not operation.acquire(blocking=False):
        await websocket.close(code=1013, reason="Recognition unavailable or busy")
        return
    receiver = None
    pending = np.zeros(0, dtype=np.float32)
    changed = asyncio.Event()
    total = 0
    finishing = False
    try:
        options = Options.model_validate_json(
            await asyncio.wait_for(websocket.receive_text(), 5)
        ).checked()
        state = Incremental(options, engine)
        await websocket.send_json(
            {"type": "ready", "model": MODEL_NAME, "chunkSeconds": options.chunk_seconds}
        )
        size = round(options.chunk_seconds * 16000)

        async def receive():
            nonlocal pending, total, finishing
            try:
                while True:
                    message = await asyncio.wait_for(websocket.receive(), 10)
                    if message["type"] == "websocket.disconnect":
                        raise WebSocketDisconnect()
                    data = message.get("bytes")
                    if data is not None:
                        if not 0 < len(data) <= 64000 or len(data) % 2:
                            raise ValueError("Expected bounded int16 mono PCM")
                        total += len(data)
                        if total > 120 * 32000:
                            raise ValueError("Streaming audio exceeds 120 seconds")
                        pending = np.concatenate(
                            (pending, np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768)
                        )
                        changed.set()
                    elif message.get("text") == '{"type":"finish"}':
                        if total == 0:
                            raise ValueError("Empty recording")
                        finishing = True
                        return
                    else:
                        raise ValueError("Unknown streaming message")
            finally:
                changed.set()

        receiver = asyncio.create_task(receive())
        while True:
            await changed.wait()
            changed.clear()
            if receiver.done():
                await receiver  # Propagate disconnect/validation before further decoding.
            if len(pending) < size and not finishing:
                continue
            # Coalesce frames received during CPU inference. Retain every sample,
            # while avoiding a backlog of redundant partial decodes.
            capacity = 15 * 16000 - len(state.audio)
            chunk, pending = pending[:capacity], pending[capacity:]
            final = finishing and len(pending) == 0
            event = await native_call(state.decode, chunk, final)
            await websocket.send_json(event)
            if final:
                return
            if len(pending) >= size or finishing:
                changed.set()
    except WebSocketDisconnect:
        pass
    except Exception:
        with suppress(RuntimeError, WebSocketDisconnect):
            await websocket.send_json(
                {
                    "type": "error",
                    "message": "Streaming recognition failed; recording may be retried.",
                }
            )
    finally:
        if receiver is not None:
            receiver.cancel()
            await asyncio.gather(receiver, return_exceptions=True)
        operation.release()
        with suppress(RuntimeError):
            await websocket.close()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host="127.0.0.1",
        port=int(os.environ.get("ASR_PORT", "8894")),
        log_level="warning",
        ws_max_size=65536,
        ws_max_queue=16,
    )
