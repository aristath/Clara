#!/usr/bin/env python3
"""Local Qwen3-TTS API. Requires the Intel B60; never falls back to CPU/CUDA."""

import asyncio
import base64
import fcntl
import gc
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
from typing import Annotated, Literal

import httpx
import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, model_validator
from qwen_tts import Qwen3TTSModel, VoiceClonePromptItem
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
DEFAULT_VOICE = os.environ.get("QWEN_TTS_VOICE", "Sohee")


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


model = None
model_mode = None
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


class ClonePrompt(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    format: Literal["clara-qwen3-tts-clone-v1"]
    speaker_embedding: list[float] = Field(min_length=2048, max_length=2048)
    ref_code: list[list[Annotated[int, Field(ge=0, le=2047)]]] | None = Field(
        default=None, min_length=1, max_length=512
    )
    x_vector_only_mode: bool
    ref_text: str | None = Field(default=None, max_length=2000)

    @model_validator(mode="after")
    def compatible(self):
        if self.x_vector_only_mode:
            if self.ref_code is not None:
                raise ValueError("Speaker-only prompts must not contain reference codes")
        elif not self.ref_text or not self.ref_text.strip() or not self.ref_code:
            raise ValueError("ICL prompts require reference codes and transcript")
        if self.ref_code and any(len(frame) != 16 for frame in self.ref_code):
            raise ValueError("Each reference code frame must contain 16 codes")
        return self

    def item(self):
        return VoiceClonePromptItem(
            ref_code=torch.tensor(self.ref_code, dtype=torch.long, device="xpu:0")
            if self.ref_code
            else None,
            ref_spk_embedding=torch.tensor(
                self.speaker_embedding, dtype=torch.float32, device="xpu:0"
            ),
            x_vector_only_mode=self.x_vector_only_mode,
            icl_mode=not self.x_vector_only_mode,
            ref_text=self.ref_text,
        )


class SpeechInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    input: str = Field(min_length=1, max_length=2000)
    mode: Literal["custom", "design", "clone"] = "custom"
    language: str = "Auto"
    voice: str = DEFAULT_VOICE
    instructions: str = Field(default="", max_length=1000)
    reference_audio: str | None = Field(default=None, max_length=14_000_000)
    reference_text: str | None = Field(default=None, max_length=2000)
    voice_clone_prompt: ClonePrompt | None = None
    x_vector_only_mode: bool = False
    non_streaming_mode: bool = True
    do_sample: bool | None = None
    top_k: int | None = Field(default=None, ge=0)
    top_p: float | None = Field(default=None, gt=0, le=1)
    temperature: float | None = Field(default=None, gt=0)
    repetition_penalty: float | None = Field(default=None, gt=0)
    subtalker_dosample: bool | None = None
    subtalker_top_k: int | None = Field(default=None, ge=0)
    subtalker_top_p: float | None = Field(default=None, gt=0, le=1)
    subtalker_temperature: float | None = Field(default=None, gt=0)
    max_new_tokens: int = Field(default=2048, ge=2, le=8192)
    eos_token_id: int | None = Field(default=None, ge=0, le=3071)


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
        if data.voice_clone_prompt is not None:
            if (
                data.reference_audio is not None
                or data.reference_text is not None
                or "x_vector_only_mode" in data.model_fields_set
            ):
                raise HTTPException(
                    422, "voice_clone_prompt replaces reference audio, text and x_vector_only_mode"
                )
            if data.instructions:
                raise HTTPException(422, "Clone mode does not support instructions")
            return None
        if not data.reference_audio or (
            not data.x_vector_only_mode
            and (not data.reference_text or not data.reference_text.strip())
        ):
            raise HTTPException(
                422,
                "Voice cloning requires reference_audio; reference_text is required "
                "unless x_vector_only_mode=true",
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
    elif (
        data.reference_audio is not None
        or data.reference_text is not None
        or data.voice_clone_prompt is not None
        or "x_vector_only_mode" in data.model_fields_set
    ):
        raise HTTPException(
            422,
            "Reference audio/text, voice_clone_prompt and x_vector_only_mode require clone mode",
        )
    return reference


class Cancelled(StoppingCriteria):
    def __init__(self, event, deadline):
        self.event, self.deadline = event, deadline

    def __call__(self, input_ids, scores, **kwargs):
        return self.event.is_set() or time.monotonic() >= self.deadline


@contextmanager
def generation_guard(current, stop):
    # qwen-tts 0.1.1 drops arbitrary kwargs in its outer generate method.
    # Enforce cancellation/deadline at the actual Transformers talker loop.
    talker = current.model.talker
    original = talker.generate
    previous = talker.__dict__.get("generate")

    def generate(*args, **kwargs):
        kwargs["stopping_criteria"] = StoppingCriteriaList([stop])
        return original(*args, **kwargs)

    talker.generate = generate
    try:
        yield
    finally:
        if previous is None:
            del talker.generate
        else:
            talker.generate = previous
        original = None


def synthesize(data, reference, cancelled, prompt_only=False):
    started = time.monotonic()
    current = None
    item = None
    try:
        asr_residency("sleep")
        current = load_model(data.mode)
        if cancelled.is_set():
            raise RuntimeError("Speech request cancelled")
        if prompt_only:
            item = current.create_voice_clone_prompt(
                ref_audio=reference,
                ref_text=data.reference_text,
                x_vector_only_mode=data.x_vector_only_mode,
            )[0]
            value = ClonePrompt(
                format="clara-qwen3-tts-clone-v1",
                speaker_embedding=item.ref_spk_embedding.detach().cpu().tolist(),
                ref_code=item.ref_code.detach().cpu().tolist()
                if item.ref_code is not None
                else None,
                x_vector_only_mode=item.x_vector_only_mode,
                ref_text=item.ref_text,
            )
            item = None
            return value.model_dump_json().encode()
        stop = Cancelled(cancelled, started + 540)
        params = {
            "text": data.input,
            "language": data.language,
            "non_streaming_mode": data.non_streaming_mode,
            "max_new_tokens": data.max_new_tokens,
            "stopping_criteria": StoppingCriteriaList([stop]),
        }
        for name in (
            "do_sample",
            "top_k",
            "top_p",
            "temperature",
            "repetition_penalty",
            "subtalker_dosample",
            "subtalker_top_k",
            "subtalker_top_p",
            "subtalker_temperature",
            "eos_token_id",
        ):
            value = getattr(data, name)
            if value is not None:
                params[name] = value
        torch.xpu.reset_peak_memory_stats()
        with generation_guard(current, stop):
            if data.mode == "custom":
                wavs, rate = current.generate_custom_voice(
                    **params, speaker=data.voice, instruct=data.instructions
                )
            elif data.mode == "design":
                wavs, rate = current.generate_voice_design(**params, instruct=data.instructions)
            else:
                if data.voice_clone_prompt is not None:
                    prompt_items = [data.voice_clone_prompt.item()]
                    try:
                        wavs, rate = current.generate_voice_clone(
                            **params, voice_clone_prompt=prompt_items
                        )
                    finally:
                        prompt_items = None
                else:
                    wavs, rate = current.generate_voice_clone(
                        **params,
                        ref_audio=reference,
                        ref_text=data.reference_text,
                        x_vector_only_mode=data.x_vector_only_mode,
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
                    "generation_options": {
                        name: value
                        for name, value in params.items()
                        if name not in {"text", "language", "stopping_criteria"}
                    },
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
        item = None
        unload_model()
        try:
            wake_after_gpu_job()
        finally:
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
        "asr_active": asr_active,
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
        "device": "xpu:0",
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
        "generation_defaults": {
            mode: {
                **json.loads((ROOT / "models" / name / "generation_config.json").read_text()),
                "max_new_tokens": 2048,
                "non_streaming_mode": True,
                "eos_token_id": 2150,
                "x_vector_only_mode": False,
            }
            for mode, name in MODEL_NAMES.items()
            if (ROOT / "models" / name / "generation_config.json").is_file()
        },
    }


@app.post("/v1/audio/speech")
async def speech(data: SpeechInput, request: Request):
    return await speech_request(data, request)


class ClonePromptInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    reference_audio: str = Field(min_length=1, max_length=14_000_000)
    reference_text: str | None = Field(default=None, max_length=2000)
    x_vector_only_mode: bool = False


@app.post("/v1/voice-clone-prompt")
async def create_clone_prompt(data: ClonePromptInput, request: Request):
    speech_data = SpeechInput(input="clone prompt", mode="clone", **data.model_dump())
    return await speech_request(speech_data, request, prompt_only=True)


async def speech_request(data, request, prompt_only=False):
    reference = validate_input(data)
    if not lock.acquire(blocking=False):
        raise HTTPException(
            409, "B60 is busy with image or speech generation; wait for the active request"
        )
    cancelled = threading.Event()
    task = asyncio.create_task(
        asyncio.to_thread(synthesize, data, reference, cancelled, prompt_only)
    )
    try:
        while not task.done():
            if await request.is_disconnected():
                cancelled.set()
            await asyncio.sleep(0.1)
        result = await task
        return Response(
            result,
            media_type="application/json" if prompt_only else "audio/wav",
            headers={"X-TTS-Device": "xpu:0"},
        )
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
