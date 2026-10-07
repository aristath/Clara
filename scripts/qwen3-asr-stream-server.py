#!/usr/bin/env python3
"""Resident B60 vLLM ASR with incremental PCM sessions and coordinated sleep.

The incremental accumulated-audio/prefix-rollback strategy follows Qwen's
Apache-2.0 streaming implementation: https://github.com/QwenLM/Qwen3-ASR
Only the loopback GPU gateway may call this service. It owns admission.
"""

import asyncio
import base64
import fcntl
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
from vllm import LLM, SamplingParams

engine = None
operation = threading.Lock()
sleeping = False
ROOT = Path(os.environ.get("ASR_MODEL_ROOT", "/model"))
GPU_LOCK = Path(os.environ.get("CLARA_GPU_LOCK", "/coord/gpu.lock"))
IMAGE_LEASE = Path(os.environ.get("CLARA_IMAGE_LEASE", "/tts/image-active.json"))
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


def initialize():
    global engine
    if torch.xpu.device_count() != 1 or "Pro B60" not in torch.xpu.get_device_name(0):
        raise RuntimeError("Expected exactly one Intel Arc Pro B60; fallback is disabled")
    GPU_LOCK.parent.mkdir(parents=True, exist_ok=True)
    with GPU_LOCK.open("a") as reservation:
        # The gateway also uses this file. Respect its durable image lease even
        # while it is restarting; never load beside an unobserved image job.
        while True:
            fcntl.flock(reservation, fcntl.LOCK_EX)
            if not IMAGE_LEASE.exists():
                break
            fcntl.flock(reservation, fcntl.LOCK_UN)
            time.sleep(0.5)
        engine = LLM(
            model=str(ROOT),
            dtype="bfloat16",
            # Reserve a fixed cache for one 2048-token session. The idle TTS
            # gateway has its own XPU driver context, so percentage-based
            # profiling over-reserves memory beside the resident image model.
            gpu_memory_utilization=0.24,
            kv_cache_memory_bytes=256 * 1024 * 1024,
            max_model_len=2048,
            max_num_batched_tokens=2048,
            max_num_seqs=1,
            enforce_eager=True,
            enable_sleep_mode=True,
            enable_prefix_caching=False,
            limit_mm_per_prompt={"audio": 1},
        )
        # Pay first-use kernel cost before advertising readiness.
        engine.generate(
            [
                {
                    "prompt": TEMPLATE.format(context=""),
                    "multi_modal_data": {"audio": [np.zeros(16000, dtype=np.float32)]},
                }
            ],
            SamplingParams(temperature=0, max_tokens=64),
            use_tqdm=False,
        )
        fcntl.flock(reservation, fcntl.LOCK_UN)


@asynccontextmanager
async def lifespan(_app):
    await asyncio.to_thread(initialize)
    yield


app = FastAPI(lifespan=lifespan)


async def native_call(function, *args, **kwargs):
    # A cancelled HTTP/WS task must not release admission while its native GPU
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
        # the native worker through every cancellation until its GPU work ends.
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
        "resident": not sleeping,
        "active": operation.locked(),
        "model": "Qwen3-ASR-1.7B",
        "device": "xpu:0",
        "backend": "vllm",
        "chunk_seconds": 1.0,
    }


@app.post("/{action}")
async def residency(action: str):
    if action not in {"sleep", "wake"}:
        raise HTTPException(404)
    if not operation.acquire(blocking=False):
        raise HTTPException(409, "Recognition session is active")
    try:

        def change():
            global sleeping
            if action == "sleep" and not sleeping:
                engine.sleep(level=1)
                sleeping = True
            elif action == "wake" and sleeping:
                engine.wake_up()
                sleeping = False

        await native_call(change)
        return {**health(), "active": False}
    finally:
        operation.release()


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
                "model": "Qwen3-ASR-1.7B",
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
        result = self.model.generate(
            [{"prompt": prompt, "multi_modal_data": {"audio": [self.audio]}}],
            SamplingParams(temperature=0, max_tokens=budget),
            use_tqdm=False,
        )[0].outputs[0]
        if result.finish_reason == "length":
            raise ValueError("Recognition generation/context budget exhausted")
        self.raw = prefix + result.text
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
            "model": "Qwen3-ASR-1.7B",
        }


class Recorded(Options):
    audio: str = Field(min_length=1, max_length=90_000_000)


@app.post("/v1/audio/transcriptions")
async def transcribe(data: Recorded, request: Request):
    data.checked()
    if sleeping or not operation.acquire(blocking=False):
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
            "transcriptionModel": "Qwen3-ASR-1.7B",
            "transcriptionStatus": "complete" if text else "no_speech",
            "segments": segments,
            "device": "xpu:0",
            "seconds": round(time.monotonic() - started, 3),
        }
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(500, "Recognition failed") from None
    finally:
        operation.release()


@app.websocket("/ws/asr")
async def stream(websocket: WebSocket):
    await websocket.accept()
    if sleeping or not operation.acquire(blocking=False):
        await websocket.close(code=1013, reason="Recognition unavailable or busy")
        return
    pending = np.zeros(0, dtype=np.float32)
    total = 0
    state = None
    try:
        options = Options.model_validate_json(
            await asyncio.wait_for(websocket.receive_text(), 5)
        ).checked()
        state = Incremental(options, engine)
        await websocket.send_json(
            {"type": "ready", "model": "Qwen3-ASR-1.7B", "chunkSeconds": options.chunk_seconds}
        )
        size = round(options.chunk_seconds * 16000)
        while True:
            message = await asyncio.wait_for(websocket.receive(), 10)
            if message["type"] == "websocket.disconnect":
                break
            data = message.get("bytes")
            if data is not None:
                if not 0 < len(data) <= 64000 or len(data) % 2:
                    raise ValueError("Expected at most two seconds of int16 mono PCM")
                total += len(data)
                if total > 120 * 32000:
                    raise ValueError("Streaming audio exceeds 120 seconds")
                pending = np.concatenate(
                    (pending, np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768)
                )
                while len(pending) >= size:
                    chunk, pending = pending[:size], pending[size:]
                    event = await native_call(state.decode, chunk)
                    await websocket.send_json(event)
            elif message.get("text") == '{"type":"finish"}':
                if total == 0:
                    raise ValueError("Empty recording")
                event = await native_call(state.decode, pending, True)
                await websocket.send_json(event)
                break
            else:
                raise ValueError("Unsupported recognition stream message")
    except WebSocketDisconnect:
        pass
    except Exception:
        # Model exceptions can contain prompt/audio context. Keep them private.
        with suppress(Exception):
            await websocket.send_json(
                {
                    "type": "error",
                    "message": "Streaming recognition failed; recording may be retried.",
                }
            )
    finally:
        operation.release()
        with suppress(RuntimeError):
            await websocket.close()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app, host="127.0.0.1", port=8894, log_level="warning", ws_max_size=65536, ws_max_queue=16
    )
