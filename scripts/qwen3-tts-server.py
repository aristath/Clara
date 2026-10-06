#!/usr/bin/env python3
"""Local Qwen3-TTS API. Requires the Intel B60; never falls back to CPU/CUDA."""

import asyncio
import base64
import gc
import io
import json
import os
import re
import signal
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Literal

import httpx
import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field
from qwen_tts import Qwen3TTSModel
from transformers import StoppingCriteria, StoppingCriteriaList

ROOT = Path(os.environ.get("QWEN_TTS_ROOT", str(Path.home() / "qwen3-tts-b60")))
MODEL_NAMES = {"custom": "CustomVoice", "design": "VoiceDesign", "clone": "Base"}
LANGUAGES = [
    "Auto",
    "Chinese",
    "English",
    "Japanese",
    "Korean",
    "German",
    "French",
    "Russian",
    "Portuguese",
    "Spanish",
    "Italian",
]
VOICES = ["Vivian", "Serena", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee"]
DEFAULT_VOICE = os.environ.get("QWEN_TTS_VOICE", "Serena")
lock = threading.Lock()
model = None
model_mode = None
gpu_name = ""
IMAGE_BACKEND = "http://127.0.0.1:1235"
IMAGE_LEASE = ROOT / "image-active.json"
image_task = None
gpu_error = None


def unload_model():
    global model, model_mode
    model = None
    model_mode = None
    gc.collect()
    torch.xpu.empty_cache()


def load_model(mode):
    global model, model_mode
    if model_mode == mode and model is not None:
        return model
    unload_model()
    folder = ROOT / "models" / MODEL_NAMES[mode]
    if not (folder / "config.json").is_file():
        raise RuntimeError(f"Model {MODEL_NAMES[mode]} is not provisioned")
    candidate = Qwen3TTSModel.from_pretrained(
        str(folder),
        device_map="xpu:0",
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
        local_files_only=True,
    )
    if (
        any(p.device.type != "xpu" for p in candidate.model.parameters())
        or candidate.model.speech_tokenizer.device.type != "xpu"
    ):
        raise RuntimeError("Qwen3-TTS did not load entirely on the B60")
    model, model_mode = candidate, mode
    return model


@asynccontextmanager
async def lifespan(_app):
    global gpu_name, image_task, gpu_error
    torch.set_num_threads(4)
    if not torch.xpu.is_available() or torch.xpu.device_count() != 1:
        raise RuntimeError("Expected exactly one Intel XPU; CPU fallback is disabled")
    gpu_name = torch.xpu.get_device_name(0)
    if "Pro B60" not in gpu_name:
        raise RuntimeError(f"Expected Intel Arc Pro B60, found {gpu_name}")
    if DEFAULT_VOICE.lower() not in {v.lower() for v in VOICES}:
        raise RuntimeError("Invalid QWEN_TTS_VOICE")
    for name in MODEL_NAMES.values():
        if not (ROOT / "models" / name / "config.json").is_file():
            raise RuntimeError(f"Model {name} is not provisioned")
    # An interrupted gateway must retain ownership of a still-running image job.
    if IMAGE_LEASE.exists():
        lease = json.loads(IMAGE_LEASE.read_text())
        lock.acquire()
        if lease.get("job_id"):
            image_task = asyncio.create_task(watch_image(lease["job_id"]))
        else:
            gpu_error = (
                "Image submission status is unknown; "
                "reconcile the image backend before clearing its lease"
            )
    yield
    if image_task:
        image_task.cancel()


app = FastAPI(lifespan=lifespan)
image_app = FastAPI()


class SpeechInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    input: str = Field(min_length=1, max_length=2000)
    mode: Literal["custom", "design", "clone"] = "custom"
    language: str = "Auto"
    voice: str = DEFAULT_VOICE
    instructions: str = Field(default="", max_length=1000)
    reference_audio: str | None = Field(default=None, max_length=14_000_000)
    reference_text: str | None = Field(default=None, max_length=2000)


def validate_input(data):
    if not data.input.strip():
        raise HTTPException(422, "input must contain text")
    if data.language.lower() not in {v.lower() for v in LANGUAGES}:
        raise HTTPException(422, f"Supported languages: {', '.join(LANGUAGES)}")
    if data.mode == "custom" and data.voice.lower() not in {v.lower() for v in VOICES}:
        raise HTTPException(422, f"Supported voices: {', '.join(VOICES)}")
    if data.mode == "design" and not data.instructions.strip():
        raise HTTPException(422, "Voice design requires instructions describing the voice")
    reference = None
    if data.mode == "clone":
        if not data.reference_audio or not data.reference_text or not data.reference_text.strip():
            raise HTTPException(
                422, "Voice cloning requires reference_audio and its reference_text"
            )
        if data.instructions:
            raise HTTPException(422, "Clone mode does not support instructions")
        try:
            raw = base64.b64decode(data.reference_audio, validate=True)
            if len(raw) > 10 * 1024 * 1024:
                raise ValueError("Reference audio must be at most 10 MiB")
            with sf.SoundFile(io.BytesIO(raw)) as source:
                duration = len(source) / source.samplerate
                if not 1 <= duration <= 30 or source.channels > 2 or source.samplerate > 192000:
                    raise ValueError("Reference must be 1-30 seconds of mono/stereo audio")
                samples = source.read(dtype="float32", always_2d=True).mean(axis=1)
                if not np.isfinite(samples).all():
                    raise ValueError("Reference audio contains non-finite samples")
                reference = (samples, source.samplerate)
        except Exception as error:
            raise HTTPException(422, f"Invalid reference audio: {error}") from error
    elif data.reference_audio is not None or data.reference_text is not None:
        raise HTTPException(422, "Reference audio/text requires clone mode")
    return reference


class Cancelled(StoppingCriteria):
    def __init__(self, event, deadline):
        self.event, self.deadline = event, deadline

    def __call__(self, input_ids, scores, **kwargs):
        return self.event.is_set() or time.monotonic() >= self.deadline


def synthesize(data, reference, cancelled):
    started = time.monotonic()
    current = None
    try:
        current = load_model(data.mode)
        if cancelled.is_set():
            raise RuntimeError("Speech request cancelled")
        stop = Cancelled(cancelled, started + 540)
        params = {
            "text": data.input,
            "language": data.language,
            "non_streaming_mode": True,
            "max_new_tokens": 2048,
            "stopping_criteria": StoppingCriteriaList([stop]),
        }
        torch.xpu.reset_peak_memory_stats()
        if data.mode == "custom":
            wavs, rate = current.generate_custom_voice(
                **params, speaker=data.voice, instruct=data.instructions
            )
        elif data.mode == "design":
            wavs, rate = current.generate_voice_design(**params, instruct=data.instructions)
        else:
            wavs, rate = current.generate_voice_clone(
                **params, ref_audio=reference, ref_text=data.reference_text
            )
        torch.xpu.synchronize()
        if cancelled.is_set() or time.monotonic() >= stop.deadline:
            raise RuntimeError("Speech request cancelled or timed out")
        samples = wavs[0]
        # A full token budget may mean the spoken text was cut off. Report failure
        # instead of attaching an apparently successful truncated utterance.
        if len(samples) / rate >= 160:
            raise RuntimeError("Speech exceeded the output limit; use shorter passages")
        if not len(samples) or not np.isfinite(samples).all():
            raise RuntimeError("Model returned invalid audio")
        output = io.BytesIO()
        sf.write(output, samples, rate, format="WAV", subtype="PCM_16")
        print(
            json.dumps(
                {
                    "event": "speech.completed",
                    "mode": data.mode,
                    "device": "xpu:0",
                    "seconds": round(time.monotonic() - started, 3),
                    "duration": len(samples) / rate,
                    "peak_bytes": torch.xpu.max_memory_allocated(),
                }
            ),
            flush=True,
        )
        return output.getvalue()
    except Exception as error:
        # Failed decoder frames can retain model tensors through their traceback.
        # Clear those references before releasing VRAM and the shared reservation.
        error.__traceback__ = None
        raise RuntimeError(str(error)) from None
    finally:
        # Image inference needs the VRAM occupied by even idle speech weights.
        # Drop all local references before clearing the XPU allocator.
        current = None
        unload_model()
        lock.release()


@app.get("/health")
def health():
    return {
        "ok": gpu_error is None,
        "device": "xpu:0",
        "gpu": gpu_name,
        "model_mode": model_mode,
        "busy": lock.locked(),
        "allocated_bytes": torch.xpu.memory_allocated(),
        "gpu_error": gpu_error,
    }


@app.get("/v1/voices")
def voices():
    manifest = ROOT / "model-manifest.json"
    return {
        "voices": VOICES,
        "default_voice": DEFAULT_VOICE,
        "languages": LANGUAGES,
        "modes": list(MODEL_NAMES),
        "gpu": gpu_name,
        "models": json.loads(manifest.read_text()) if manifest.is_file() else {},
    }


@app.post("/v1/audio/speech")
async def speech(data: SpeechInput, request: Request):
    reference = validate_input(data)
    if not lock.acquire(blocking=False):
        raise HTTPException(
            409, "B60 is busy with image or speech generation; wait for the active request"
        )
    cancelled = threading.Event()
    task = asyncio.create_task(asyncio.to_thread(synthesize, data, reference, cancelled))
    try:
        while not task.done():
            if await request.is_disconnected():
                cancelled.set()
            await asyncio.sleep(0.1)
        result = await task
        return Response(result, media_type="audio/wav", headers={"X-TTS-Device": "xpu:0"})
    except asyncio.CancelledError:
        cancelled.set()
        raise
    except Exception as error:
        raise HTTPException(500, str(error)) from error


def save_image_lease(value):
    temporary = IMAGE_LEASE.with_suffix(".tmp")
    temporary.write_text(json.dumps(value))
    temporary.replace(IMAGE_LEASE)


async def watch_image(job_id):
    global gpu_error
    async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
        while True:
            try:
                response = await client.get(f"{IMAGE_BACKEND}/sdcpp/v1/jobs/{job_id}")
                if response.status_code == 404 or (
                    response.is_success
                    and response.json().get("status") in {"completed", "failed", "cancelled"}
                ):
                    IMAGE_LEASE.unlink(missing_ok=True)
                    gpu_error = None
                    lock.release()
                    return
            except (httpx.HTTPError, ValueError):
                pass  # Keep the GPU reserved while a running image's state is unknown.
            await asyncio.sleep(0.5)


@image_app.api_route("/{path:path}", methods=["GET", "POST", "DELETE", "OPTIONS"])
async def image_gateway(path: str, request: Request):
    """Preserve the image API/UI at port 1234 while reserving its GPU until completion."""
    global image_task, gpu_error
    cancel = re.fullmatch(r"sdcpp/v1/jobs/[A-Za-z0-9_-]+/cancel", path)
    owns_gpu = request.method in {"POST", "DELETE"} and not cancel
    asynchronous = path in {"sdcpp/v1/img_gen", "sdcpp/v1/vid_gen"}
    if owns_gpu:
        if not lock.acquire(blocking=False):
            raise HTTPException(
                409, "B60 is busy with image or speech generation; no job was submitted"
            )
        try:
            save_image_lease({"status": "submitting"})
        except OSError:
            lock.release()
            raise
    try:
        body = await request.body()
        if len(body) > 32 * 1024 * 1024:
            if owns_gpu:
                IMAGE_LEASE.unlink(missing_ok=True)
                lock.release()
                owns_gpu = False
            raise HTTPException(413, "Image request exceeds 32 MiB")
        headers = {
            key: value
            for key, value in request.headers.items()
            if key.lower() not in {"host", "content-length", "connection", "accept-encoding"}
        }
        url = f"{IMAGE_BACKEND}/{path}"
        if request.url.query:
            url += "?" + request.url.query
        async with httpx.AsyncClient(timeout=1800, trust_env=False) as client:
            upstream = await client.request(request.method, url, content=body, headers=headers)
        if owns_gpu and asynchronous and upstream.is_success:
            job_id = upstream.json().get("id")
            if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", job_id):
                raise ValueError("Image backend returned no valid job ID")
            save_image_lease({"job_id": job_id})
            image_task = asyncio.create_task(watch_image(job_id))
            owns_gpu = False  # The monitor now owns the reservation.
        elif owns_gpu:
            IMAGE_LEASE.unlink(missing_ok=True)
            lock.release()
            owns_gpu = False
        response_headers = {
            key: value
            for key, value in upstream.headers.items()
            if key.lower()
            not in {"content-length", "content-encoding", "transfer-encoding", "connection"}
        }
        return Response(
            upstream.content, status_code=upstream.status_code, headers=response_headers
        )
    except (httpx.HTTPError, ValueError) as error:
        if owns_gpu:
            # A lost submission response may conceal an accepted job. Fail closed;
            # a gateway restart must not let TTS overlap that unknown generation.
            gpu_error = (
                "Image submission status is unknown; "
                "reconcile the image backend before clearing its lease"
            )
        raise HTTPException(
            502, "Image backend request failed; do not resubmit automatically"
        ) from error


if __name__ == "__main__":
    import uvicorn

    class Server(uvicorn.Server):
        @contextmanager
        def capture_signals(self):
            yield

    async def serve():
        servers = [
            Server(
                uvicorn.Config(
                    app, host="127.0.0.1", port=int(os.environ.get("QWEN_TTS_PORT", "8893"))
                )
            ),
            Server(uvicorn.Config(image_app, host="0.0.0.0", port=1234)),
        ]

        def stop():
            for server in servers:
                server.should_exit = True

        loop = asyncio.get_running_loop()
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(signum, stop)
        await asyncio.gather(*(server.serve() for server in servers))

    asyncio.run(serve())
