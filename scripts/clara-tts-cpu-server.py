#!/usr/bin/env python3
"""CPU-only Qwen3-TTS: serialized native generation, streamed PCM, JSON clone prompts."""

import asyncio
import base64
import json
import os
import re
import secrets
import struct
import tempfile
import time
from contextlib import aclosing, asynccontextmanager, suppress
from pathlib import Path

from anyio import CancelScope
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from qwen_speech.contract import (
    DEFAULT_DESCRIPTION,
    DEFAULT_VOICE,
    LANGUAGES,
    MODEL_NAMES,
    ROOT,
    VOICES,
    ClonePrompt,
    SpeechInput,
    effective_instruction,
    model_manifest,
    validate_input,
)

ENGINE = Path(os.environ.get("QWEN_TTS_ENGINE", str(Path.home() / "qwen3-tts-cpu/engine/qwen_tts")))
THREADS = int(os.environ.get("QWEN_TTS_CPU_THREADS", "6"))
RATE = 24000
MAX_BYTES = 32 * 1024 * 1024
gate = asyncio.Lock()
running = None
resident = None


async def terminate(process):
    # Starlette disconnect cancellation remains active through finally blocks.
    # Shield process reaping so admission cannot reopen on a half-dead worker.
    with CancelScope(shield=True):
        if process.returncode is None:
            with suppress(ProcessLookupError):
                process.terminate()
            try:
                await asyncio.wait_for(process.wait(), 2)
            except TimeoutError:
                process.kill()
                await process.wait()


async def stop_resident():
    global resident
    if resident is not None:
        process = resident
        resident = None
        await terminate(process)


async def ensure_resident():
    global resident
    if resident is None or resident.returncode is not None:
        resident = await asyncio.create_subprocess_exec(
            "setpriv",
            "--pdeathsig",
            "SIGKILL",
            str(ROOT / "qwen-tts-resident"),
            str(ROOT / "models/CustomVoice"),
            str(THREADS),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            env={
                **os.environ,
                "OPENBLAS_NUM_THREADS": "1",
                "OMP_NUM_THREADS": "1",
                "CUDA_VISIBLE_DEVICES": "",
            },
        )
        try:
            if await asyncio.wait_for(resident.stdout.readexactly(4), 90) != b"RDY2":
                raise RuntimeError("Invalid resident engine handshake")
        except BaseException:
            await stop_resident()
            raise
    return resident


def prepared_input(data):
    validate_input(data)
    values = data.model_dump(exclude_none=True)
    values.update(
        seed=data.seed if data.seed is not None else secrets.randbelow(2**31),
        do_sample=data.do_sample is not False,
        temperature=data.temperature if data.temperature is not None else 0.9,
        top_k=data.top_k if data.top_k is not None else 50,
        top_p=data.top_p if data.top_p is not None else 1.0,
        repetition_penalty=data.repetition_penalty if data.repetition_penalty is not None else 1.05,
    )
    # Pydantic defaults are not necessarily valid explicit fields in another mode.
    if data.mode != "custom":
        values.pop("voice", None)
    if data.mode != "clone" or data.voice_clone_prompt is not None:
        values.pop("x_vector_only_mode", None)
    if data.mode == "design" and data.voice_description is None:
        values["voice_description"] = DEFAULT_DESCRIPTION
    return values


async def resident_generate(data):
    global running
    async with gate:
        started = time.monotonic()
        values = prepared_input(data)
        process = await ensure_resident()
        running = process
        size, first_audio = 0, None
        completed = False
        try:
            request = {**values, "voice": values.get("voice", DEFAULT_VOICE).lower()}
            if not values["do_sample"]:
                request["temperature"] = 0
            process.stdin.write((json.dumps(request, separators=(",", ":")) + "\n").encode())
            await process.stdin.drain()
            async with asyncio.timeout(840):
                actual_speaker, actual_language = struct.unpack(
                    "<ii", await process.stdout.readexactly(8)
                )
                config = json.loads((ROOT / "models/CustomVoice/config.json").read_text())[
                    "talker_config"
                ]
                expected_speaker = config["spk_id"][request["voice"]]
                if actual_speaker != expected_speaker:
                    raise RuntimeError("CPU speech selected a different speaker than requested")
                while True:
                    length = struct.unpack("<I", await process.stdout.readexactly(4))[0]
                    if not length:
                        steps, status = struct.unpack("<Ii", await process.stdout.readexactly(8))
                        if status or not size or size % 2:
                            raise RuntimeError("Resident speech failed")
                        break
                    if length > 16384 or size + length > MAX_BYTES:
                        raise RuntimeError("Invalid resident speech frame")
                    chunk = await process.stdout.readexactly(length)
                    size += length
                    if first_audio is None:
                        first_audio = time.monotonic() - started
                    yield event("audio", pcm=base64.b64encode(chunk).decode())
            completed = True
            yield event(
                "done",
                metadata={
                    **speech_identity(data),
                    "device": "cpu",
                    "backend": "qwen3-tts-c",
                    "dtype": "int8",
                    "mode": data.mode,
                    "voice": values.get("voice", DEFAULT_VOICE),
                    "speaker_id": actual_speaker,
                    "language_id": actual_language,
                    "language": data.language,
                    "instructions": effective_instruction(data),
                    "seed": values["seed"],
                    "threads": THREADS,
                    "generation_options": {
                        key: values[key]
                        for key in [
                            "do_sample",
                            "temperature",
                            "top_k",
                            "top_p",
                            "repetition_penalty",
                            "max_new_tokens",
                        ]
                    },
                    "sample_rate": RATE,
                    "duration": size / 2 / RATE,
                    "seconds": time.monotonic() - started,
                    "first_audio_seconds": first_audio,
                    "generated_steps": steps,
                    "finish_reason": "length" if steps >= data.max_new_tokens else "stop",
                },
            )
        except (GeneratorExit, asyncio.CancelledError):
            raise
        except Exception as error:
            yield event("error", error=str(error))
        finally:
            if not completed:
                await stop_resident()
            running = None


def speech_identity(data):
    manifest = model_manifest()[MODEL_NAMES[data.mode]]
    return {
        "model": manifest["repo"],
        "revision": manifest["revision"],
        "engine_revision": "ef339be58a778b062e1c14382347964552eae007",
        "driver_revision": 1,
        "backend": "qwen3-tts-c",
        "device": "cpu",
        "dtype": "int8",
        "threads": THREADS,
    }


async def generate(data):
    if data.mode == "custom":
        async with aclosing(resident_generate(data)) as events:
            async for item in events:
                yield item
    else:
        async with aclosing(disposable_generate(data)) as events:
            async for item in events:
                yield item


@asynccontextmanager
async def lifespan(_app):
    if not ENGINE.is_file() or not 1 <= THREADS <= (os.cpu_count() or 1):
        raise RuntimeError("Provision the CPU TTS engine and configure a valid thread count")
    await ensure_resident()
    yield
    await stop_resident()
    if running is not None:
        await terminate(running)


app = FastAPI(lifespan=lifespan)


def qvoice_bytes(prompt):
    """Native QVCE v2 stores the same vector, frame-major codes and text as Clara JSON."""
    text = (prompt.ref_text or "").encode()
    frames = prompt.ref_code or []
    return b"".join(
        [
            b"QVCE",
            struct.pack("<II", 2, len(prompt.speaker_embedding)),
            struct.pack("<2048f", *prompt.speaker_embedding),
            struct.pack("<I", len(text)),
            text,
            struct.pack("<I", len(frames)),
            b"".join(struct.pack("<16i", *frame) for frame in frames),
        ]
    )


def command(data, directory, seed):
    args = [
        "setpriv",
        "--pdeathsig",
        "SIGKILL",
        str(ENGINE),
        "--backend",
        "cpu",
        "--int8",
        "-j",
        str(THREADS),
        "-d",
        str(ROOT / "models" / MODEL_NAMES[data.mode]),
        "--text",
        data.input,
        "--language",
        data.language,
        "--seed",
        str(seed),
        "--max-tokens",
        str(data.max_new_tokens),
        "--no-compose",
        "--stdout",
        "--stream-chunk",
        "4",
    ]
    for key, flag, default in [
        ("temperature", "--temperature", 0.9),
        ("top_k", "--top-k", 50),
        ("top_p", "--top-p", 1.0),
        ("repetition_penalty", "--rep-penalty", 1.05),
    ]:
        value = getattr(data, key)
        value = default if value is None else value
        if key == "temperature" and data.do_sample is False:
            value = 0
        args += [flag, str(value)]
    if data.mode == "custom":
        args += ["--speaker", data.voice.lower(), "--instruct", effective_instruction(data)]
    elif data.mode == "design":
        args += ["--voice-design", "--instruct", effective_instruction(data)]
    elif data.voice_clone_prompt is not None:
        path = directory / "voice.qvoice"
        path.write_bytes(qvoice_bytes(data.voice_clone_prompt))
        args += ["--load-voice", str(path)]
        if data.voice_clone_prompt.x_vector_only_mode:
            args += ["--xvector-only"]
    else:
        from math import gcd

        import numpy as np
        import soundfile as sf
        from scipy.signal import resample_poly

        samples, rate = validate_input(data)
        if rate != RATE:
            divisor = gcd(rate, RATE)
            samples = resample_poly(samples, RATE // divisor, rate // divisor)
        path = directory / "reference.wav"
        sf.write(path, np.asarray(samples), RATE, subtype="PCM_16")
        args += ["--ref-audio", str(path)]
        if data.x_vector_only_mode:
            args += ["--xvector-only"]
        else:
            args += ["--ref-text", data.reference_text]
    return args


def event(kind, **values):
    return (json.dumps({"type": kind, **values}) + "\n").encode()


async def disposable_generate(data):
    global running
    async with gate:
        # Rare checkpoints do not occupy RAM beside the resident ordinary voice.
        await stop_resident()
        started = time.monotonic()
        seed = data.seed if data.seed is not None else secrets.randbelow(2**31)
        with tempfile.TemporaryDirectory(prefix="clara-tts-") as temporary:
            directory = Path(temporary)
            args = command(data, directory, seed)
            env = {
                **os.environ,
                "OPENBLAS_NUM_THREADS": "1",
                "OMP_NUM_THREADS": "1",
                "CUDA_VISIBLE_DEVICES": "",
            }
            with (directory / "engine.log").open("wb") as log:
                process = await asyncio.create_subprocess_exec(
                    *args, env=env, stdout=asyncio.subprocess.PIPE, stderr=log
                )
                running = process
                size = 0
                first_audio = None
                try:
                    async with asyncio.timeout(840):
                        while chunk := await process.stdout.read(16384):
                            size += len(chunk)
                            if size > MAX_BYTES:
                                raise RuntimeError("Speech exceeds 32 MiB; split the passage")
                            if first_audio is None:
                                first_audio = time.monotonic() - started
                            yield event("audio", pcm=base64.b64encode(chunk).decode())
                        await process.wait()
                    details = (directory / "engine.log").read_text(errors="replace")
                    if process.returncode or not size or size % 2:
                        raise RuntimeError("CPU speech failed: " + details[-800:])
                    frames = re.search(r"Generated\s+(\d+)\s+frames", details)
                    steps = int(frames[1]) if frames else round(size / 2 / RATE * 12.5)
                    metadata = {
                        "model": model_manifest()[MODEL_NAMES[data.mode]]["repo"],
                        "revision": model_manifest()[MODEL_NAMES[data.mode]]["revision"],
                        "device": "cpu",
                        "backend": "qwen3-tts-c",
                        "dtype": "int8",
                        "mode": data.mode,
                        "voice": data.voice if data.mode == "custom" else None,
                        "language": data.language,
                        "instructions": effective_instruction(data),
                        "seed": seed,
                        "threads": THREADS,
                        "generation_options": {
                            "do_sample": data.do_sample is not False,
                            "temperature": data.temperature
                            if data.temperature is not None
                            else 0.9,
                            "top_k": data.top_k if data.top_k is not None else 50,
                            "top_p": data.top_p if data.top_p is not None else 1.0,
                            "repetition_penalty": data.repetition_penalty
                            if data.repetition_penalty is not None
                            else 1.05,
                            "max_new_tokens": data.max_new_tokens,
                        },
                        "sample_rate": RATE,
                        "duration": size / 2 / RATE,
                        "seconds": time.monotonic() - started,
                        "first_audio_seconds": first_audio,
                        "generated_steps": steps,
                        "finish_reason": "length" if steps >= data.max_new_tokens else "stop",
                    }
                    yield event("done", metadata=metadata)
                except (GeneratorExit, asyncio.CancelledError):
                    raise
                except Exception as error:
                    yield event("error", error=str(error))
                finally:
                    await terminate(process)
                    running = None
                    await ensure_resident()


@app.get("/health")
def health():
    return {
        "ok": ENGINE.is_file(),
        "device": "cpu",
        "backend": "qwen3-tts-c",
        "streaming": True,
        "busy": gate.locked(),
        "resident_pid": resident.pid
        if resident is not None and resident.returncode is None
        else None,
    }


@app.get("/v1/voices")
def voices():
    return {
        **health(),
        "default_mode": "custom",
        "default_voice": DEFAULT_VOICE,
        "default_language": "English",
        "default_voice_description": DEFAULT_DESCRIPTION,
        "sample_rate": RATE,
        "speakers": VOICES,
        "languages": LANGUAGES,
        "models": model_manifest(),
        "modes": ["custom", "design", "clone"],
        "generation_controls": [
            "seed",
            "do_sample",
            "top_k",
            "top_p",
            "temperature",
            "repetition_penalty",
            "max_new_tokens",
        ],
        "secondary_decoder": "deterministic",
    }


@app.post("/v1/audio/speech/stream")
async def stream(data: SpeechInput):
    validate_input(data)
    return StreamingResponse(
        generate(data),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-store", "X-TTS-Device": "cpu"},
    )


@app.post("/v1/audio/speech/prepare")
def prepare(data: SpeechInput):
    return {"input": prepared_input(data), "identity": speech_identity(data)}


class CloneReference(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    reference_audio: str = Field(min_length=1, max_length=14_000_000)
    reference_text: str | None = Field(default=None, max_length=2000)
    x_vector_only_mode: bool = False


@app.post("/v1/voice-clone-prompt")
async def clone_prompt(values: CloneReference, request: Request):
    global running
    data = SpeechInput(input="clone prompt", mode="clone", **values.model_dump(exclude_unset=True))
    validate_input(data)
    if data.voice_clone_prompt is not None:
        raise HTTPException(422, "Supply reference audio to create a clone prompt")
    # Extract reference codes once using the official SDK, exclusively on CPU.
    # A subprocess releases its model and memory before returning the prompt.
    async with gate:
        await stop_resident()
        process = await asyncio.create_subprocess_exec(
            os.environ.get("QWEN_TTS_PYTHON", str(ROOT / ".venv/bin/python")),
            str(Path(__file__).with_name("qwen3-tts-worker.py")),
            "--parent",
            str(os.getpid()),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={**os.environ, "CUDA_VISIBLE_DEVICES": ""},
        )
        running = process
        task = asyncio.create_task(
            process.communicate(
                json.dumps(
                    {**data.model_dump(exclude_unset=True), "_operation": "clone_prompt"}
                ).encode()
            )
        )
        try:
            async with asyncio.timeout(600):
                while not task.done():
                    if await request.is_disconnected():
                        raise HTTPException(499, "Clone prompt extraction cancelled")
                    await asyncio.sleep(0.1)
                stdout, _ = await task
            result = json.loads(stdout)
            if process.returncode or "prompt" not in result:
                raise HTTPException(502, result.get("error", "Clone prompt extraction failed"))
            return ClonePrompt.model_validate(result["prompt"]).model_dump()
        finally:
            await terminate(process)
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            running = None
            await ensure_resident()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("QWEN_TTS_PORT", "8898")))
