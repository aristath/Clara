#!/usr/bin/env python3
"""Higgs TTS 3 and shared Clara media gateway on Intel B60. No CPU/CUDA fallback."""

import asyncio
import base64
import fcntl
import io
import json
import os
import re
import signal
import subprocess
import threading
import time
from contextlib import asynccontextmanager, contextmanager, suppress
from contextvars import copy_context
from functools import partial
from pathlib import Path
from typing import Annotated

import httpx
import numpy as np
import soundfile as sf
import torch
from clara_gpu_router import ROUTER, run_media
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, model_validator

ROOT = Path(os.environ.get("CLARA_GPU_COORD_ROOT", str(Path.home() / "qwen3-tts-b60")))
HIGGS_ROOT = Path(os.environ.get("HIGGS_TTS_ROOT", str(Path.home() / "higgs-tts-b60")))
EMOTIONS = [
    "elation",
    "amusement",
    "enthusiasm",
    "determination",
    "pride",
    "contentment",
    "relief",
    "contemplation",
    "confusion",
    "surprise",
    "awe",
    "anger",
    "fear",
    "disgust",
    "bitterness",
    "sadness",
    "shame",
    "helplessness",
]
STYLES = ["singing", "shouting", "whispering"]
PROSODY = [
    "speed_very_slow",
    "speed_slow",
    "speed_fast",
    "speed_very_fast",
    "pitch_low",
    "pitch_high",
    "expressive_high",
    "expressive_low",
]
SOUND_EFFECTS = {
    "cough": "Ahem",
    "laughter": "Haha",
    "crying": "Boohoo",
    "screaming": "Ahh",
    "burping": "Burp",
    "humming": "Hmm",
    "sigh": "Uh",
    "sniff": "Sff",
    "sneeze": "Achoo",
}
DEFAULTS = {"temperature": 0.8, "top_p": 0.8, "top_k": 30, "max_new_tokens": 2048}
last_generation = None
speech_worker_pid = None


class GpuLock:
    def __init__(self):
        self.thread = threading.Lock()
        self.file = None

    def acquire(self, blocking=True):
        if not self.thread.acquire(blocking=blocking):
            return False
        try:
            self.file = (ROOT / "gpu.lock").open("a")
            fcntl.flock(self.file, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
            return True
        except BlockingIOError:
            self.file.close()
            self.file = None
            self.thread.release()
            return False
        except Exception:
            if self.file:
                self.file.close()
            self.file = None
            self.thread.release()
            raise

    def release(self):
        fcntl.flock(self.file, fcntl.LOCK_UN)
        self.file.close()
        self.file = None
        self.thread.release()

    def locked(self):
        return self.thread.locked()


lock = GpuLock()
ASR_PERSISTENT = os.environ.get("QWEN_ASR_PERSISTENT_URL", "http://127.0.0.1:8894").rstrip("/")
ASR_CPU = os.environ.get("QWEN_ASR_DEVICE", "cpu") == "cpu"


def asr_residency(action):
    if ASR_CPU:
        return  # The independent resident CPU service is never slept or woken.
    if ASR_PERSISTENT:
        with httpx.Client(timeout=30, trust_env=False) as client:
            response = client.post(f"{ASR_PERSISTENT}/{action}")
            response.raise_for_status()
            state = response.json()
            if (
                not isinstance(state, dict)
                or state.get("ok") is not True
                or state.get("active") is not False
                or state.get("resident") is not (action == "wake")
            ):
                raise RuntimeError(f"Recognition did not confirm {action} completion")


async def native_call(function, *args):
    # An HTTP disconnect must not abandon a sleep/wake thread while its GPU
    # operation is still running, including a second cancellation at shutdown.
    task = asyncio.get_running_loop().run_in_executor(
        None, copy_context().run, partial(function, *args)
    )
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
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


def wake_after_gpu_job():
    # A completed image/speech remains valid. Release the file lock so a
    # restarting ASR can initialize. Every next GPU job must still confirm
    # sleep before allocating; an unavailable/active ASR fails closed.
    with suppress(httpx.HTTPError, RuntimeError, ValueError):
        asr_residency("wake")


gpu_name = ""
IMAGE_BACKEND = "http://127.0.0.1:1235"
IMAGE_LEASE = ROOT / "image-active.json"
image_task = None
gpu_error = None
ASR_ROOT = Path(os.environ.get("QWEN_ASR_ROOT", str(Path.home() / "qwen3-asr-b60")))
ASR_LANGUAGES = [
    "Chinese",
    "English",
    "Cantonese",
    "Arabic",
    "German",
    "French",
    "Spanish",
    "Portuguese",
    "Indonesian",
    "Italian",
    "Korean",
    "Russian",
    "Thai",
    "Vietnamese",
    "Japanese",
    "Turkish",
    "Hindi",
    "Malay",
    "Dutch",
    "Swedish",
    "Danish",
    "Finnish",
    "Polish",
    "Czech",
    "Filipino",
    "Persian",
    "Greek",
    "Hungarian",
    "Macedonian",
    "Romanian",
]
asr_active = False


@asynccontextmanager
async def lifespan(_app):
    global gpu_name, image_task, gpu_error
    if ROUTER:
        # This gateway never initializes CUDA or allocates model tensors.
        gpu_name = "NVIDIA RTX 3090 (router managed)"
    else:
        torch.set_num_threads(4)
        if not torch.xpu.is_available() or torch.xpu.device_count() != 1:
            raise RuntimeError("Expected exactly one Intel XPU; CPU fallback is disabled")
        gpu_name = torch.xpu.get_device_name(0)
        if "Pro B60" not in gpu_name:
            raise RuntimeError(f"Expected Intel Arc Pro B60, found {gpu_name}")
    for name in ("model", "codec"):
        if not (HIGGS_ROOT / name / "config.json").is_file():
            raise RuntimeError(f"Higgs {name} is not provisioned")
    # An interrupted gateway must retain ownership of a still-running image job.
    if not ROUTER and IMAGE_LEASE.exists():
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
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    input: str = Field(min_length=1)
    emotion: str | None = None
    style: str | None = None
    prosody: list[str] = Field(default_factory=list)
    reference_audio: str | None = Field(default=None, max_length=14_000_000)
    reference_text: str | None = None
    reference_codes: list[list[Annotated[int, Field(ge=0, le=1023)]]] | None = Field(
        default=None, min_length=1, max_length=750
    )
    use_default_reference: bool = True
    temperature: float = Field(default=0.8, ge=0)
    top_p: float = Field(default=0.8, gt=0, le=1)
    top_k: int = Field(default=30, ge=0)
    max_new_tokens: int = Field(default=2048, ge=8, le=8192)
    seed: int | None = Field(default=None, ge=0, le=4294967295)

    @model_validator(mode="after")
    def controls(self):
        for value, allowed, name in [
            (self.emotion, EMOTIONS, "emotion"),
            (self.style, STYLES, "style"),
        ]:
            if value is not None and value not in allowed:
                raise ValueError(f"Unsupported {name}: {value}")
        for match in re.finditer(r"<\|emotion:([^|]+)\|>", self.input, re.IGNORECASE):
            if match.group(1).strip().lower() not in EMOTIONS:
                raise ValueError("Unsupported inline emotion")
        if any(v not in PROSODY for v in self.prosody):
            raise ValueError("Unsupported prosody; pauses belong inline in input")
        if self.reference_audio is not None and self.reference_codes is not None:
            raise ValueError("reference_audio and reference_codes are alternatives")
        if self.reference_codes and any(len(row) != 8 for row in self.reference_codes):
            raise ValueError("reference_codes must have shape [T,8]")
        if not self.input.strip():
            raise ValueError("input must contain text")
        return self


def manifest():
    return json.loads((HIGGS_ROOT / "model-manifest.json").read_text())


def validate_input(data):
    raw = None
    transcript = data.reference_text
    if data.reference_audio is not None:
        try:
            raw = base64.b64decode(data.reference_audio, validate=True)
        except ValueError as error:
            raise HTTPException(422, "Invalid reference base64") from error
    elif data.reference_codes is None and data.use_default_reference:
        default = manifest()["default_reference"]
        raw = (HIGGS_ROOT / default["path"]).read_bytes()
        if transcript is None:
            transcript = default["transcript"]
    if raw is None:
        if transcript and data.reference_codes is None:
            raise HTTPException(422, "reference_text requires reference audio or codes")
        return None, transcript
    try:
        if len(raw) > 10 * 1024 * 1024:
            raise ValueError("Reference audio exceeds 10 MiB")
        with sf.SoundFile(io.BytesIO(raw)) as source:
            duration = len(source) / source.samplerate
            if not 1 <= duration <= 30 or source.channels > 2 or source.samplerate > 192000:
                raise ValueError(
                    "Reference must be 1-30 seconds of mono/stereo audio, at most 192 kHz"
                )
            samples = source.read(dtype="float32", always_2d=True).mean(axis=1)
            if not np.isfinite(samples).all():
                raise ValueError("Non-finite reference samples")
            return (samples, source.samplerate), transcript
    except Exception as error:
        raise HTTPException(422, f"Invalid reference audio: {error}") from error


def guard_speech_parent(parent_pid):
    """Do not leave native GPU workers alive after an abrupt gateway exit."""
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        raise RuntimeError("Cannot bind speech worker lifetime to its gateway")
    if os.getppid() != parent_pid:
        raise RuntimeError("Speech gateway exited before its worker initialized")


def run_speech_worker(data, cancelled):
    """The parent owns the GPU lock until the native process has actually exited."""
    global speech_worker_pid
    import sys
    import tempfile

    started = time.monotonic()
    with (
        tempfile.TemporaryFile() as incoming,
        tempfile.TemporaryFile() as outgoing,
        tempfile.TemporaryFile() as errors,
    ):
        incoming.write(data.model_dump_json().encode())
        incoming.seek(0)
        worker = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--speech-worker", str(os.getpid())],
            stdin=incoming,
            stdout=outgoing,
            stderr=errors,
            # Inherit the same open file description: abrupt parent death must
            # not release GPU ownership before the child has exited.
            pass_fds=(lock.file.fileno(),) if getattr(lock, "file", None) else (),
        )
        speech_worker_pid = worker.pid
        try:
            while worker.poll() is None:
                if cancelled.is_set() or time.monotonic() - started >= 840:
                    raise RuntimeError("Speech cancelled or timed out")
                if os.fstat(outgoing.fileno()).st_size > 48 * 1024 * 1024:
                    raise RuntimeError("Speech worker response exceeds limit")
                time.sleep(0.05)
            outgoing.seek(0)
            value = json.loads(outgoing.read(48 * 1024 * 1024))
            if worker.returncode != 0 or "error" in value:
                raise RuntimeError(value.get("error", "Speech worker failed"))
            audio = base64.b64decode(value["audio"], validate=True)
            details = value["metadata"]
            details["wall_seconds"] = round(time.monotonic() - started, 3)
            return audio, details
        finally:
            if worker.poll() is None:
                worker.terminate()
                try:
                    worker.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    worker.kill()
            worker.wait()
            speech_worker_pid = None


def synthesize(data, cancelled):
    global last_generation
    if ROUTER:
        value = run_media("speech", data.model_dump(), cancelled)
        result = base64.b64decode(value["audio"], validate=True)
        last_generation = value["metadata"]
        return result, last_generation
    try:
        asr_residency("sleep")
        result, details = run_speech_worker(data, cancelled)
        last_generation = details
        print(json.dumps(details), flush=True)
        return result, details
    finally:
        try:
            wake_after_gpu_job()
        finally:
            lock.release()


@app.get("/health")
def health():
    return {
        "ok": gpu_error is None,
        "device": "cuda:0" if ROUTER else "xpu:0",
        "gpu": gpu_name,
        "model_mode": "higgs-tts-3" if speech_worker_pid else None,
        "speech_worker_pid": speech_worker_pid,
        "busy": lock.locked(),
        "allocated_bytes": 0 if ROUTER else torch.xpu.memory_allocated(),
        "gpu_error": gpu_error,
        "asr_active": asr_active,
        "model": "bosonai/higgs-tts-3-4b",
        "last_generation": last_generation,
    }


@app.get("/v1/asr")
def asr_info():
    if ASR_CPU:
        try:
            with httpx.Client(timeout=2, trust_env=False) as client:
                response = client.get(f"{ASR_PERSISTENT}/v1/asr")
                response.raise_for_status()
                return response.json()
        except (httpx.HTTPError, ValueError):
            return {
                "ok": False,
                "model": "Qwen3-ASR-1.7B",
                "device": "cpu",
                "gpu": "",
                "languages": ASR_LANGUAGES,
                "models": {},
                "defaults": {},
            }
    manifest = ASR_ROOT / "model-manifest.json"
    ready = (
        manifest.is_file()
        and (ASR_ROOT / "model" / "config.json").is_file()
        and (ASR_ROOT / ".venv/bin/python").is_file()
    )
    resident = None
    if ASR_PERSISTENT:
        try:
            with httpx.Client(timeout=2, trust_env=False) as client:
                response = client.get(f"{ASR_PERSISTENT}/health")
                response.raise_for_status()
                status = response.json()
                ready = status.get("ok") is True
                resident = status.get("resident") is True
        except (httpx.HTTPError, ValueError):
            ready = False
    return {
        "ok": ready and gpu_error is None,
        "model": "Qwen3-ASR-1.7B",
        "device": "cuda:0" if ROUTER else "xpu:0",
        "gpu": gpu_name,
        "languages": ASR_LANGUAGES,
        "models": json.loads(manifest.read_text()) if manifest.is_file() else {},
        "max_duration_seconds": 1800,
        "backend": "vllm" if ASR_PERSISTENT else "transformers",
        "streaming": bool(ASR_PERSISTENT),
        "resident": resident,
        "stream_chunk_seconds": 1.0 if ASR_PERSISTENT else None,
        "chunk_seconds": 15 if ASR_PERSISTENT else 30,
        "defaults": {"language": None, "context": "", "max_new_tokens": 1024},
    }


class AsrInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    audio: str = Field(min_length=1, max_length=90_000_000)
    language: str | None = None
    context: str = Field(default="", max_length=2000)
    max_new_tokens: int = Field(default=1024, ge=64, le=4096)


def run_asr(data, cancelled):
    global asr_active
    worker = None
    asr_active = True
    try:
        worker = subprocess.Popen(
            [
                str(ASR_ROOT / ".venv/bin/python"),
                str(Path(__file__).with_name("qwen3-asr-worker.py")),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={
                **os.environ,
                "HF_HUB_OFFLINE": "1",
                "TRANSFORMERS_OFFLINE": "1",
                "CLARA_ASR_PARENT_PID": str(os.getpid()),
            },
        )
        finished = threading.Event()

        def watch_cancel():
            while not finished.wait(0.1):
                if cancelled.is_set():
                    worker.terminate()
                    return

        watcher = threading.Thread(target=watch_cancel, daemon=True)
        watcher.start()
        try:
            # One communicate call must finish writing and closing stdin. Retrying
            # timed-out communicate(input=None) can strand partially written input.
            output, _stderr = worker.communicate(input=data.model_dump_json().encode(), timeout=840)
        except subprocess.TimeoutExpired:
            raise RuntimeError("Speech recognition timed out") from None
        finally:
            finished.set()
            watcher.join()
        if cancelled.is_set():
            raise RuntimeError("Speech recognition cancelled")
        if worker.returncode:
            # Decoder tracebacks can include transcription input: retain private
            # stderr only in memory and never log it or return it to callers.
            raise RuntimeError("Qwen3-ASR inference failed")
        if len(output) > 2 * 1024 * 1024:
            raise RuntimeError("ASR transcript exceeds the output limit")
        result = json.loads(output)
        print(
            json.dumps(
                {
                    "event": "asr.completed",
                    **{
                        key: result[key]
                        for key in ["device", "seconds", "durationMs", "peak_bytes"]
                    },
                }
            ),
            flush=True,
        )
        return result
    finally:
        if worker and worker.poll() is None:
            worker.terminate()
            try:
                worker.wait(timeout=5)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()
        asr_active = False
        # The isolated process must be gone before image/TTS can acquire the B60.
        lock.release()


@app.post("/v1/audio/transcriptions")
async def asr(data: AsrInput, request: Request):
    if data.language is not None:
        match = next(
            (value for value in ASR_LANGUAGES if value.lower() == data.language.lower()), None
        )
        if not match:
            raise HTTPException(422, "Unsupported ASR language")
        data.language = match
    if ASR_CPU:
        if not ASR_PERSISTENT:
            raise HTTPException(503, "CPU recognition service is not configured")
        return await persistent_asr(data, request)
    if not asr_info()["ok"]:
        raise HTTPException(503, "Qwen3-ASR is not provisioned or the GPU is unavailable")
    if not lock.acquire(blocking=False):
        raise HTTPException(
            409, "B60 is busy with image, speech or transcription; wait for the active request"
        )
    cancelled = threading.Event()
    if ASR_PERSISTENT:
        return await persistent_asr(data, request)
    task = asyncio.create_task(asyncio.to_thread(run_asr, data, cancelled))
    try:
        while not task.done():
            if await request.is_disconnected():
                cancelled.set()
            await asyncio.sleep(0.1)
        return await task
    except asyncio.CancelledError:
        cancelled.set()
        await asyncio.shield(task)
        raise
    except Exception as error:
        raise HTTPException(500, str(error)) from None


async def persistent_asr(data, request):
    global asr_active
    asr_active = True
    try:
        await native_call(asr_residency, "wake")
        async with httpx.AsyncClient(timeout=840, trust_env=False) as client:
            task = asyncio.create_task(
                client.post(f"{ASR_PERSISTENT}/v1/audio/transcriptions", json=data.model_dump())
            )
            try:
                while not task.done():
                    if await request.is_disconnected():
                        task.cancel()
                        raise HTTPException(499, "Recognition cancelled")
                    await asyncio.sleep(0.1)
                response = await task
                if not response.is_success:
                    raise HTTPException(response.status_code, "Recognition failed")
                if len(response.content) > 2 * 1024 * 1024:
                    raise HTTPException(502, "Recognition response too large")
                return response.json()
            finally:
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
    finally:
        if not ASR_CPU:
            await wait_asr_idle()
            lock.release()
        asr_active = False


async def wait_asr_idle():
    # Closing an upstream connection can precede completion of its current
    # native decode. Never release admission until that decode has stopped.
    async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
        for _ in range(120):
            try:
                response = await client.get(f"{ASR_PERSISTENT}/health")
                status = response.json() if response.is_success else {}
                if status.get("ok") is True and status.get("active") is False:
                    return
            except httpx.HTTPError:
                # Subsequent GPU jobs must pass the residency check; an
                # unreachable engine cannot be used or slept and fails closed.
                return
            await asyncio.sleep(0.25)
    raise RuntimeError("Recognition did not finish cancellation; GPU remains reserved")


@app.websocket("/v1/asr/stream")
async def asr_stream(client: WebSocket):
    global asr_active
    await client.accept()
    if not ASR_PERSISTENT or (not ASR_CPU and not lock.acquire(blocking=False)):
        await client.close(code=1013, reason="Recognition unavailable or busy")
        return
    asr_active = True
    try:
        from websockets.asyncio.client import connect

        await native_call(asr_residency, "wake")
        async with connect(
            ASR_PERSISTENT.replace("http://", "ws://") + "/ws/asr",
            max_size=2 * 1024 * 1024,
            proxy=None,
        ) as upstream:

            async def forward_input():
                while True:
                    event = await client.receive()
                    if event["type"] == "websocket.disconnect":
                        return
                    await upstream.send(
                        event.get("bytes") if event.get("bytes") is not None else event["text"]
                    )

            async def forward_output():
                async for event in upstream:
                    await client.send_text(event)

            jobs = [asyncio.create_task(forward_input()), asyncio.create_task(forward_output())]
            try:
                await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for job in jobs:
                    job.cancel()
                await asyncio.gather(*jobs, return_exceptions=True)
    except (WebSocketDisconnect, Exception):
        pass
    finally:
        try:
            if not ASR_CPU:
                await wait_asr_idle()
                lock.release()
            asr_active = False
        finally:
            with suppress(RuntimeError):
                await client.close()


@app.get("/v1/higgs/info")
def voices():
    return {
        "model": "bosonai/higgs-tts-3-4b",
        "device": "cuda:0" if ROUTER else "xpu:0",
        "gpu": gpu_name,
        "models": manifest(),
        "generation_defaults": DEFAULTS,
        "emotions": EMOTIONS,
        "styles": STYLES,
        "prosody": PROSODY,
        "inline_prosody": ["pause", "long_pause"],
        "sound_effects": SOUND_EFFECTS,
        "sample_rate": 24000,
        "trained_context_tokens": 8192,
        "default_voice": (
            "Published English female reference; override with reference audio/codes "
            "or disable use_default_reference"
        ),
        "guidance": (
            "Delivery tags lead the turn. Pauses/SFX go inline. Every SFX needs matching "
            "onomatopoeia immediately after its tag. Language follows text, not a language "
            "selector. No freeform voice-design instructions."
        ),
    }


@app.post("/v1/audio/speech")
async def speech(data: SpeechInput, request: Request):
    validate_input(data)
    if not ROUTER and not lock.acquire(blocking=False):
        raise HTTPException(
            409, "B60 is busy with image or speech generation; wait for the active request"
        )
    cancelled = threading.Event()
    task = asyncio.create_task(asyncio.to_thread(synthesize, data, cancelled))
    try:
        while not task.done():
            if await request.is_disconnected():
                cancelled.set()
            await asyncio.sleep(0.1)
        result, details = await task
        return Response(
            result,
            media_type="audio/wav",
            headers={
                "X-TTS-Device": "cuda:0" if ROUTER else "xpu:0",
                "X-TTS-Metadata": json.dumps(details),
            },
        )
    except asyncio.CancelledError:
        cancelled.set()
        # Keep the shared GPU reservation until the actual decoder has stopped.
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
                    gpu_error = None
                    await release_image_reservation()
                    return
            except (httpx.HTTPError, ValueError):
                pass  # Keep the GPU reserved while a running image's state is unknown.
            await asyncio.sleep(0.5)


async def release_image_reservation():
    IMAGE_LEASE.unlink(missing_ok=True)
    try:
        await native_call(wake_after_gpu_job)
    finally:
        lock.release()


@image_app.api_route("/{path:path}", methods=["GET", "POST", "DELETE", "OPTIONS"])
async def image_gateway(path: str, request: Request):
    """Preserve the image API/UI at port 1234 while reserving its GPU until completion."""
    global image_task, gpu_error
    if ROUTER:
        # The durable image API submits its workflow to the central router.
        # Polls and cancellation remain available while inference is queued.
        async with httpx.AsyncClient(timeout=None, trust_env=False) as client:
            upstream = await client.request(
                request.method,
                f"{IMAGE_BACKEND}/{path}",
                params=request.query_params,
                content=await request.body(),
                headers={
                    key: value
                    for key, value in request.headers.items()
                    if key.lower()
                    not in {"host", "content-length", "connection", "accept-encoding"}
                },
            )
        return Response(
            upstream.content,
            status_code=upstream.status_code,
            headers={
                key: value
                for key, value in upstream.headers.items()
                if key.lower()
                not in {"content-length", "content-encoding", "transfer-encoding", "connection"}
            },
        )
    cancel = re.fullmatch(r"sdcpp/v1/jobs/[A-Za-z0-9_-]+/cancel", path)
    owns_gpu = request.method in {"POST", "DELETE"} and not cancel
    asynchronous = path in {"sdcpp/v1/img_gen", "sdcpp/v1/vid_gen"}
    submitted = False
    if owns_gpu and not lock.acquire(blocking=False):
        raise HTTPException(
            409, "B60 is busy with image or speech generation; no job was submitted"
        )
    try:
        if owns_gpu:
            await native_call(asr_residency, "sleep")
            save_image_lease({"status": "submitting"})
        body = await request.body()
        if len(body) > 512 * 1024 * 1024:
            raise HTTPException(413, "Image request exceeds 512 MiB")
        headers = {
            key: value
            for key, value in request.headers.items()
            if key.lower() not in {"host", "content-length", "connection", "accept-encoding"}
        }
        url = f"{IMAGE_BACKEND}/{path}"
        if request.url.query:
            url += "?" + request.url.query
        async with httpx.AsyncClient(timeout=1800, trust_env=False) as client:
            submitted = owns_gpu
            upstream = await client.request(request.method, url, content=body, headers=headers)
        if owns_gpu and asynchronous and upstream.is_success:
            job_id = upstream.json().get("id")
            if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", job_id):
                raise ValueError("Image backend returned no valid job ID")
            save_image_lease({"job_id": job_id})
            image_task = asyncio.create_task(watch_image(job_id))
            owns_gpu = False  # The monitor now owns the reservation.
        elif owns_gpu:
            owns_gpu = False
            await release_image_reservation()
        response_headers = {
            key: value
            for key, value in upstream.headers.items()
            if key.lower()
            not in {"content-length", "content-encoding", "transfer-encoding", "connection"}
        }
        return Response(
            upstream.content, status_code=upstream.status_code, headers=response_headers
        )
    except BaseException as error:
        if owns_gpu:
            if submitted:
                # A lost/cancelled submission may conceal an accepted job.
                # Keep its durable reservation across gateway restarts.
                gpu_error = (
                    "Image submission status is unknown; "
                    "reconcile the image backend before clearing its lease"
                )
            else:
                # Nothing reached the backend: restore ASR even if reading the
                # body or its sleep request was cancelled/disconnected.
                await release_image_reservation()
        if isinstance(error, (httpx.HTTPError, ValueError)):
            raise HTTPException(
                502, "Image backend request failed; do not resubmit automatically"
            ) from error
        raise


if __name__ == "__main__":
    import sys

    if "--speech-worker" in sys.argv or "--router-speech-worker" in sys.argv:
        if "--speech-worker" in sys.argv:
            guard_speech_parent(int(sys.argv[sys.argv.index("--speech-worker") + 1]))
        torch.set_num_threads(4)
        cancelled = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: cancelled.set())
        try:
            if "--router-speech-worker" in sys.argv:
                if (
                    not torch.cuda.is_available()
                    or torch.cuda.device_count() != 1
                    or "3090" not in torch.cuda.get_device_name(0)
                ):
                    raise RuntimeError("Expected exactly one CUDA RTX 3090")
                os.environ["HIGGS_DEVICE"] = "cuda:0"
            elif (
                not torch.xpu.is_available()
                or torch.xpu.device_count() != 1
                or "Pro B60" not in torch.xpu.get_device_name(0)
            ):
                raise RuntimeError("Expected exactly one Intel Arc Pro B60; no device fallback")
            data = SpeechInput.model_validate_json(sys.stdin.buffer.read(20 * 1024 * 1024))
            from higgs.runtime import generate

            audio, details = generate(data, validate_input(data), cancelled)
            print(
                json.dumps({"audio": base64.b64encode(audio).decode(), "metadata": details}),
                flush=True,
            )
        except Exception as error:
            print(json.dumps({"error": str(error)}), flush=True)
            sys.exit(1)
        sys.exit(0)
    import uvicorn

    class Server(uvicorn.Server):
        @contextmanager
        def capture_signals(self):
            yield

    async def serve():
        servers = [
            Server(
                uvicorn.Config(
                    app, host="127.0.0.1", port=int(os.environ.get("CLARA_MEDIA_PORT", "8893"))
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
