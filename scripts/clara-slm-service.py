"""Local text-only judge with a warm burst cache and exclusive B60 admission."""

import asyncio
import ctypes
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError as SchemaValidationError
from pydantic import BaseModel, ConfigDict, Field, model_validator

MODEL_ID = "qwen3.5-2b-mtp"
ROOT = Path(os.environ.get("SLM_ROOT", str(Path.home() / "clara-slm-b60")))
MODEL = Path.home() / "models/qwen3.5-2b-mtp/Qwen3.5-2B-UD-Q8_K_XL.gguf"
BINARY = Path(
    os.environ.get(
        "SLM_LLAMA_SERVER", str(Path.home() / "llama.cpp-sycl/build-fast-b60/bin/llama-server")
    )
)
BACKEND = "http://127.0.0.1:8898"
GPU_LOCKS = (
    Path.home() / "qwen3-tts-b60/gpu.lock",
    Path.home() / "minimax-h3-b60/runtime/locks/0000:0e:00.0.lock",
)
IDLE_SECONDS = 60.0
DEADLINE_SECONDS = 110


class Generate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    prompt: str = Field(min_length=1, max_length=48000)
    system_prompt: str = Field(
        default=(
            "You are a concise decision assistant. "
            "Follow the supplied task using only its evidence."
        ),
        min_length=1,
        max_length=8000,
    )
    output_type: str = "json"
    json_schema: dict | None = None
    max_tokens: int = Field(default=256, ge=1, le=4096)
    temperature: float = Field(default=0, ge=0, le=2)

    @model_validator(mode="after")
    def validate_output(self):
        if not self.prompt.strip() or not self.system_prompt.strip():
            raise ValueError("Prompts must not be blank")
        if self.output_type not in ("json", "text"):
            raise ValueError("output_type must be json or text")
        if self.json_schema is not None:
            if self.output_type != "json":
                raise ValueError("json_schema requires output_type=json")
            if len(json.dumps(self.json_schema)) > 16000:
                raise ValueError("json_schema exceeds 16000 characters")

            # Local inference schemas must be self-contained; never retrieve references.
            def check(value):
                if isinstance(value, dict):
                    for key, item in value.items():
                        if key in ("$ref", "$dynamicRef") and not str(item).startswith("#"):
                            raise ValueError("Only local JSON schema references are supported")
                        check(item)
                elif isinstance(value, list):
                    for item in value:
                        check(item)

            check(self.json_schema)
            try:
                Draft202012Validator.check_schema(self.json_schema)
            except Exception as error:
                raise ValueError("Invalid JSON schema") from error
        return self


async def settle(awaitable):
    """Finish resource cleanup even if cancellation arrives more than once."""
    task = asyncio.ensure_future(awaitable)
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            continue
    return task.result()


class Backend:
    def __init__(self):
        self.mutex = asyncio.Lock()
        self.process = None
        self.locks = []
        self.last_used = 0
        self.log = None
        self.sweeper = None

    def acquire_gpu(self):
        try:
            for path in GPU_LOCKS:
                path.parent.mkdir(parents=True, exist_ok=True)
                handle = path.open("a")
                self.locks.append(handle)
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.release_gpu()
            raise HTTPException(409, "B60 is busy; no inference was submitted") from None
        except BaseException:
            self.release_gpu()
            raise

    def release_gpu(self):
        for handle in self.locks:
            handle.close()
        self.locks = []

    async def stop(self):
        process = self.process
        if process is not None:
            if process.poll() is None:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGTERM)
                try:
                    await asyncio.to_thread(process.wait, 5)
                except subprocess.TimeoutExpired:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    await asyncio.to_thread(process.wait)
            self.process = None
        if self.log:
            self.log.close()
            self.log = None
        # Never release admission until the native process is dead.
        self.release_gpu()

    async def start(self, client):
        if self.process is not None and self.process.poll() is None:
            return
        await self.stop()
        self.acquire_gpu()
        ROOT.mkdir(parents=True, exist_ok=True)
        self.log = (ROOT / "llama-server.log").open("w")
        command = [
            str(BINARY),
            "--model",
            str(MODEL),
            "--alias",
            MODEL_ID,
            "--host",
            "127.0.0.1",
            "--port",
            "8898",
            "--device",
            "SYCL0",
            "--gpu-layers",
            "999",
            "--split-mode",
            "none",
            "--ctx-size",
            "16384",
            "--parallel",
            "1",
            "--threads",
            "4",
            "--batch-size",
            "512",
            "--ubatch-size",
            "256",
            "--flash-attn",
            "on",
            "--spec-type",
            "draft-mtp",
            "--spec-draft-n-max",
            "3",
            "--jinja",
            "--reasoning",
            "off",
            "--no-webui",
            "--chat-template-kwargs",
            '{"enable_thinking":false}',
            "--no-warmup",
            "--no-context-shift",
        ]
        self.process = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--exec", str(os.getpid()), *command],
            stdout=self.log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            pass_fds=tuple(handle.fileno() for handle in self.locks),
        )
        for _ in range(600):
            if self.process.poll() is not None:
                raise RuntimeError("SLM native server exited; inspect llama-server.log")
            try:
                response = await client.get(f"{BACKEND}/health", timeout=1)
                if response.status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            await asyncio.sleep(0.1)
        raise RuntimeError("SLM model did not become ready")

    async def generate(self, data):
        if self.mutex.locked():
            raise HTTPException(409, "SLM is busy; no inference was submitted")
        async with self.mutex:
            started = time.monotonic()
            try:
                async with (
                    asyncio.timeout(DEADLINE_SECONDS),
                    httpx.AsyncClient(trust_env=False, timeout=90) as client,
                ):
                    await self.start(client)
                    messages = [{"role": "system", "content": data.system_prompt}]
                    if data.output_type == "json":
                        messages[0]["content"] += " Return only a JSON object."
                    messages.append({"role": "user", "content": data.prompt})
                    payload = {
                        "model": MODEL_ID,
                        "messages": messages,
                        "stream": False,
                        "max_tokens": data.max_tokens,
                        "temperature": data.temperature,
                        "seed": 0,
                        "cache_prompt": False,
                        "chat_template_kwargs": {"enable_thinking": False},
                    }
                    if data.output_type == "json":
                        payload["response_format"] = (
                            {
                                "type": "json_schema",
                                "json_schema": {
                                    "name": "decision",
                                    "strict": True,
                                    "schema": data.json_schema,
                                },
                            }
                            if data.json_schema is not None
                            else {"type": "json_object"}
                        )
                    response = await client.post(f"{BACKEND}/v1/chat/completions", json=payload)
                    response.raise_for_status()
                    result = response.json()
                    choice = result["choices"][0]
                    if choice["finish_reason"] != "stop":
                        raise ValueError("SLM output was truncated or did not finish normally")
                    content = choice["message"].get("content")
                    if not isinstance(content, str) or not content.strip():
                        raise ValueError("SLM returned no final answer")
                    output = json.loads(content) if data.output_type == "json" else content.strip()
                    if data.output_type == "json":
                        if not isinstance(output, dict):
                            raise ValueError("SLM did not return a JSON object")
                        if data.json_schema is not None:
                            Draft202012Validator(data.json_schema).validate(output)
                    self.last_used = time.monotonic()
                    return {
                        "model": MODEL_ID,
                        "output": output,
                        "usage": {
                            key: result["usage"][key]
                            for key in ("prompt_tokens", "completion_tokens")
                        },
                        "elapsed_ms": round((time.monotonic() - started) * 1000, 2),
                    }
            except BaseException:
                await settle(self.stop())
                raise

    async def sweep(self):
        while True:
            await asyncio.sleep(0.2)
            if (
                not self.mutex.locked()
                and self.process
                and time.monotonic() - self.last_used >= IDLE_SECONDS
            ):
                async with self.mutex:
                    await settle(self.stop())


backend = Backend()


@asynccontextmanager
async def lifespan(_app):
    if not MODEL.is_file() or not BINARY.is_file():
        raise RuntimeError("Run provision-clara-slm.sh before starting the service")
    devices = subprocess.run(
        [str(BINARY), "--list-devices"], capture_output=True, text=True, check=True
    )
    if not re.search(r"SYCL0: Intel.*Arc.*Pro B60", devices.stdout + devices.stderr):
        raise RuntimeError("SYCL0 must be the Intel Arc Pro B60; CPU fallback is disabled")
    backend.sweeper = asyncio.create_task(backend.sweep())
    try:
        yield
    finally:
        backend.sweeper.cancel()
        with suppress(asyncio.CancelledError):
            await backend.sweeper
        async with backend.mutex:
            await settle(backend.stop())


app = FastAPI(lifespan=lifespan)


@app.get("/health")
def health():
    return {
        "ok": True,
        "model": MODEL_ID,
        "device": "SYCL0",
        "gpu": "Intel Arc Pro B60",
        "resident": backend.process is not None,
        "busy": backend.mutex.locked(),
    }


@app.post("/generate")
async def generate(request: Request, data: Generate):
    task = asyncio.create_task(backend.generate(data))
    try:
        while not task.done():
            if await request.is_disconnected():
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await settle(task)
                raise HTTPException(499, "SLM request disconnected")
            await asyncio.wait({task}, timeout=0.05)
        return task.result()
    except HTTPException:
        raise
    except asyncio.CancelledError:
        task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await settle(task)
        raise
    except TimeoutError as error:
        raise HTTPException(504, "SLM inference exceeded its deadline") from error
    except httpx.HTTPStatusError as error:
        raise HTTPException(
            502,
            f"SLM native backend rejected the request (HTTP {error.response.status_code}); "
            "check the context budget and JSON schema",
        ) from error
    except (json.JSONDecodeError, SchemaValidationError) as error:
        raise HTTPException(
            502, "SLM output was invalid JSON or did not match json_schema"
        ) from error
    except ValueError as error:
        raise HTTPException(502, str(error)) from error
    except Exception as error:
        # Input/prompt contents are never written to the service journal.
        raise HTTPException(502, "SLM inference failed or output was invalid") from error


@app.post("/release")
async def release():
    if backend.mutex.locked():
        raise HTTPException(409, "SLM inference is active; it was not interrupted")
    async with backend.mutex:
        await settle(backend.stop())
    return {"ok": True, "resident": False}


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--exec":
        # Kill the native worker if its supervisor disappears. Inherited lock FDs
        # keep media excluded until the worker exits, even after a parent crash.
        parent = int(sys.argv[2])
        if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent:
            raise SystemExit("Could not establish worker parent-death protection")
        os.execv(sys.argv[3], sys.argv[3:])
    uvicorn.run(app, host="127.0.0.1", port=8897, access_log=False, timeout_graceful_shutdown=15)
