#!/usr/bin/env python3
"""Resident CPU speech recognition with bounded incremental PCM sessions.

The incremental accumulated-audio/prefix-rollback strategy follows Qwen's
Apache-2.0 streaming implementation: https://github.com/QwenLM/Qwen3-ASR
Loopback clients use independent CPU admission; image and speech GPU jobs cannot suspend ASR.
"""

import asyncio
import base64
import io
import json
import re
import sys
import threading
import time
from contextlib import asynccontextmanager, suppress
from contextvars import copy_context
from functools import partial
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field
from qwen_asr import Qwen3ASRModel

engine = None
operation = threading.Lock()
CONFIG = json.loads(Path(sys.argv[1]).read_text())
if len(sys.argv) > 2:
    CONFIG["baseURL"] = CONFIG["streamingBaseURLs"][int(sys.argv[2])]
MODEL_REPO = CONFIG["model"]
ROOT = Path(CONFIG["modelPath"])
MODEL_NAME = MODEL_REPO.rsplit("/", 1)[-1]
MODEL_REVISION = CONFIG["revision"]
MODEL_CONFIG = json.loads((ROOT / "config.json").read_text())
LANGUAGES = CONFIG["languages"]
if (
    not isinstance(LANGUAGES, list)
    or not LANGUAGES
    or any(not isinstance(x, str) or x not in MODEL_CONFIG["support_languages"] for x in LANGUAGES)
    or len(set(LANGUAGES)) != len(LANGUAGES)
):
    raise ValueError("Recognition languages must be distinct supported language names")
MODEL_CONTEXT_LENGTH = MODEL_CONFIG["thinker_config"]["text_config"]["max_position_embeddings"]
TEMPLATE = (
    "<|im_start|>system\n{context}<|im_end|>\n<|im_start|>user\n"
    "<|audio_start|><|audio_pad|><|audio_end|><|im_end|>\n<|im_start|>assistant\n"
)


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    language: str | None = None
    context: str = ""
    max_new_tokens: int = Field(default=CONFIG["maxNewTokens"], ge=1)
    chunk_seconds: float = Field(default=1.0, ge=0.5, le=2.0)

    def checked(self):
        if self.language and self.language.lower() not in {x.lower() for x in LANGUAGES}:
            raise ValueError("Unsupported recognition language")
        return self


class LanguageHeaderConstraint:
    """Constrain only the language header of a single ASR generation.

    Include the model's no-speech header and EOS, so uncertain audio need not
    become words. Once a spoken-language header ends, all transcript tokens
    remain available, including mixed-language speech and foreign names.
    """

    def __init__(self, tokenizer, languages, eos, prompt_length, prefix):
        self.headers = [
            (tokenizer.encode(f"language {name}<asr_text>", add_special_tokens=False), name)
            for name in [*languages, "None"]
        ]
        self.eos = eos if isinstance(eos, list) else [eos]
        self.prompt_length = prompt_length
        self.prefix = tokenizer.encode(prefix, add_special_tokens=False)
        self.released = False

    def __call__(self, input_ids, scores):
        if self.released:
            return scores
        tokens = self.prefix + input_ids[0, self.prompt_length :].tolist()
        allowed = set()
        for header, name in self.headers:
            if tokens[: len(header)] == header:
                if name != "None":
                    self.released = True
                    return scores
                allowed.update(self.eos)
            elif header[: len(tokens)] == tokens:
                allowed.add(header[len(tokens)])
        if not tokens:
            allowed.update(self.eos)
        if not allowed:
            raise ValueError("Invalid recognition language header prefix")
        mask = torch.full_like(scores, -float("inf"))
        indices = sorted(allowed)
        mask[:, indices] = scores[:, indices]
        return mask


class CpuEngine:
    def __init__(self):
        torch.set_num_threads(CONFIG["threads"])
        torch.set_num_interop_threads(1)
        # Explicit placement and a CPU-only wheel make GPU allocation impossible.
        self.asr = Qwen3ASRModel.from_pretrained(
            str(ROOT),
            dtype=torch.bfloat16,
            device_map="cpu",
            attn_implementation="sdpa",
            local_files_only=True,
            max_inference_batch_size=1,
            max_new_tokens=CONFIG["maxNewTokens"],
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
        # The processor expands audio placeholders into their actual token count.
        available = MODEL_CONTEXT_LENGTH - inputs["input_ids"].shape[1]
        if available < 1:
            raise ValueError("Recognition input exceeds the model context")
        budget = min(budget, available)
        header = LanguageHeaderConstraint(
            self.get_tokenizer(),
            LANGUAGES,
            self.asr.model.generation_config.eos_token_id,
            inputs["input_ids"].shape[1],
            prompt.rsplit("<|im_start|>assistant\n", 1)[1],
        )
        with torch.inference_mode():
            output = self.asr.model.generate(
                **inputs, max_new_tokens=budget, do_sample=False, logits_processor=[header]
            )
        tokens = output.sequences[:, inputs["input_ids"].shape[1] :]
        if tokens.shape[1] >= budget:
            raise ValueError("Recognition generation/context budget exhausted")
        return self.asr.processor.batch_decode(
            tokens, skip_special_tokens=True, clean_up_tokenization_spaces=False
        )[0]


def initialize():
    global engine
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
        "languages": LANGUAGES,
        "chunk_seconds": 1.0,
    }


@app.get("/v1/asr")
def metadata():
    return {
        **health(),
        "gpu": "",
        "languages": LANGUAGES,
        "models": {"repo": MODEL_REPO, "revision": MODEL_REVISION},
        "max_audio_bytes": CONFIG["limits"]["maxAudioBytes"],
        "streaming": True,
        "stream_chunk_seconds": 1.0,
        "chunk_seconds": 15,
        "defaults": {"language": None, "context": "", "max_new_tokens": CONFIG["maxNewTokens"]},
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
        # Prefix reuse makes previews cheaper, but also freezes an early language
        # guess and any mistaken opening words. Reassess the complete window
        # before its text becomes final or is committed to a completed segment.
        if self.chunks >= 2 and not final and len(self.audio) < 15 * 16000:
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
        self.raw = prefix + self.model.decode(prompt, self.audio, self.options.max_new_tokens)
        if self.options.language:
            text, language = self.raw, self.options.language
        else:
            match = re.fullmatch(r"language\s+(.+?)<asr_text>(.*)", self.raw, re.S)
            language, text = (match.group(1), match.group(2)) if match else (None, "")
            if language == "None":
                language, text = None, ""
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
    audio: str = Field(min_length=1, max_length=4 * ((CONFIG["limits"]["maxAudioBytes"] + 46) // 3))


@app.post("/v1/audio/transcriptions")
async def transcribe(request: Request):
    if engine is None or not operation.acquire(blocking=False):
        raise HTTPException(409, "Recognition unavailable or busy")
    started = time.monotonic()
    try:
        # Admit before buffering: concurrent uploads must not multiply memory use.
        body = bytearray()
        max_body = (
            4 * ((CONFIG["limits"]["maxAudioBytes"] + 46) // 3)
            + CONFIG["limits"]["maxRequestBytes"]
        )
        async for part in request.stream():
            if len(body) + len(part) > max_body:
                raise HTTPException(413, "Audio exceeds configured byte limit")
            body.extend(part)
        data = Recorded.model_validate_json(body).checked()
        del body
        binary = base64.b64decode(data.audio, validate=True)
        data.audio = ""
        if len(binary) > CONFIG["limits"]["maxAudioBytes"] + 44:
            raise ValueError("Audio exceeds configured byte limit")
        recording = sf.SoundFile(io.BytesIO(binary))
        del binary
        with recording:
            rate = recording.samplerate
            frames = len(recording)
            if (
                rate != 16000
                or recording.channels != 1
                or not 0 < frames * 2 <= CONFIG["limits"]["maxAudioBytes"]
            ):
                raise ValueError("Expected mono 16k WAV within the configured byte limit")
            state = Incremental(data, engine)
            segments = []
            for start in range(0, frames, 15 * rate):
                if await request.is_disconnected():
                    raise HTTPException(499, "Recognition cancelled")
                chunk = recording.read(15 * rate, dtype="float32")
                if not np.isfinite(chunk).all():
                    raise ValueError("Invalid audio samples")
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
        return {
            "transcript": text,
            "language": state.language,
            "durationMs": round(frames / rate * 1000),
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
            await asyncio.wait_for(
                websocket.receive_text(), CONFIG["limits"]["metadataTimeoutSeconds"]
            )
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
                    message = await asyncio.wait_for(
                        websocket.receive(), CONFIG["limits"]["streamIdleTimeoutSeconds"]
                    )
                    if message["type"] == "websocket.disconnect":
                        raise WebSocketDisconnect()
                    data = message.get("bytes")
                    if data is not None:
                        if (
                            not 0 < len(data) <= CONFIG["limits"]["maxPendingAudioBytes"]
                            or len(data) % 2
                        ):
                            raise ValueError("Expected bounded int16 mono PCM")
                        total += len(data)
                        if total > CONFIG["limits"]["maxAudioBytes"]:
                            raise ValueError("Streaming audio exceeds configured byte limit")
                        if len(pending) * 2 + len(data) > CONFIG["limits"]["maxPendingAudioBytes"]:
                            raise ValueError(
                                "Streaming recognition exceeds configured audio buffer"
                            )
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

    endpoint = urlsplit(CONFIG["baseURL"])
    uvicorn.run(
        app,
        host=endpoint.hostname,
        port=endpoint.port,
        log_level="warning",
        ws_max_size=CONFIG["limits"]["maxPendingAudioBytes"],
        ws_max_queue=16,
    )
