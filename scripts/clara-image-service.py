#!/usr/bin/env python3
"""Clara image jobs using the existing Qwen-Image 2.1 UC INT8 pipeline.

CUDA generation runs exclusively through inference-router; the retained B60
mode uses the original gateway lease and labelled Intel container.
"""

import argparse
import base64
import binascii
import fcntl
import hashlib
import json
import math
import re
import secrets
import signal
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from clara_gpu_router import ROUTER, run_media
from clara_krea import DEFAULT_LORAS, KREA_MODELS, krea_workflow
from clara_media_cleanup import remove_render_files, render_input_pattern

MODEL = "qwen-image-2.1-UC-int8_convrot.safetensors"
ENCODER = "qwen3vl_8b_heretic-Q8_0.gguf"
VAE = "qwen_image_2.1_vae_bf16.safetensors"
IMAGE_ID = "29d8f9e66e0a553947b81a2656f8c8c3c673e75ac61463af62838a65cbf93db2"
CONTAINER = "clara-image-int8-worker"
OWNER = "clara.image.pipeline=int8-convrot-v1"
TERMINAL = {"completed", "failed", "cancelled"}
MAX_REQUEST = 512 * 1024 * 1024
SAMPLERS = ["euler", "euler_ancestral", "heun", "dpm_2", "dpmpp_2m", "dpmpp_sde", "lms"]
SCHEDULERS = ["simple", "normal", "karras", "exponential", "sgm_uniform", "ddim_uniform", "beta"]


def atomic_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=2))
    temporary.replace(path)


def normalize(data):
    if not isinstance(data, dict):
        raise ValueError("Image request must be an object")
    if not isinstance(data.get("prompt"), str) or not data["prompt"].strip():
        raise ValueError("prompt is required")
    if data.get("batch_count", 1) != 1 or data.get("output_format", "png") != "png":
        raise ValueError("Only single-image PNG jobs are supported")
    if data.get("strength", 1) != 1:
        raise ValueError("Reference conditioning does not support img2img strength")
    for key in ("init_image", "control_image", "mask_image", "lora", "hires"):
        if data.get(key):
            raise ValueError(f"Unsupported image setting: {key}")
    params = data.get("sample_params", {})
    model = data.get("model", next(iter(KREA_MODELS)) if ROUTER else MODEL)
    model = {"qwen-image-2.1": MODEL, **{value: key for key, value in KREA_MODELS.items()}}.get(
        model, model
    )
    if model not in (KREA_MODELS if ROUTER else (MODEL, *KREA_MODELS)):
        raise ValueError("Unsupported image model")
    explicit = data.get("explicit", False)
    if type(explicit) is not bool:
        raise ValueError("explicit must be a boolean")
    if explicit and model not in KREA_MODELS:
        raise ValueError("Explicit anatomy adapters require a Krea model")
    guidance = params.get("guidance", {}).get(
        "txt_cfg", 3.5 if model == "lusty_krea2_q8_0.gguf" else 1
    )
    sampler = params.get("sample_method", "euler")
    scheduler = params.get("scheduler", "simple")
    if sampler not in SAMPLERS or scheduler not in SCHEDULERS:
        raise ValueError("Unsupported image sampler or scheduler")
    result = {
        "model": model,
        "explicit": explicit,
        "prompt": data["prompt"],
        "negative_prompt": data.get("negative_prompt", ""),
        "width": data.get("width", 1344),
        "height": data.get("height", 768),
        "steps": params.get(
            "sample_steps",
            52 if model == "lusty_krea2_q8_0.gguf" else 8 if model in KREA_MODELS else 25,
        ),
        "guidance": guidance,
        "seed": data.get("seed", -1),
        "sampler": sampler,
        "scheduler": scheduler,
    }
    if not isinstance(result["negative_prompt"], str):
        raise ValueError("negative_prompt must be a string")
    for key in ("width", "height"):
        value = result[key]
        if type(value) is not int or not 64 <= value <= 4096 or value % 32:
            raise ValueError(f"{key} must be a multiple of 32 from 64 to 4096")
    if type(result["steps"]) is not int or not 1 <= result["steps"] <= 2147483647:
        raise ValueError("steps must be a positive 32-bit integer")
    if type(guidance) not in (int, float) or not math.isfinite(guidance) or guidance < 0:
        raise ValueError("guidance must be finite and nonnegative")
    if type(result["seed"]) is not int or not -1 <= result["seed"] <= 9007199254740991:
        raise ValueError("Invalid seed")
    if result["seed"] == -1:
        result["seed"] = secrets.randbelow(9007199254740992)
    references = data.get("ref_images", [])
    limit = 1 if model in KREA_MODELS else 10
    if not isinstance(references, list) or len(references) > limit:
        raise ValueError(f"This image model supports at most {limit} reference images")
    adapters = data.get(
        "adapters",
        [{"filename": filename, "strength": strength} for filename, strength in DEFAULT_LORAS]
        if model in KREA_MODELS
        else [],
    )
    if not isinstance(adapters, list):
        raise ValueError("adapters must be an array")
    if adapters and model not in KREA_MODELS:
        raise ValueError("Content adapters require a Krea model")
    selected = []
    filenames = set()
    for adapter in adapters:
        if (
            not isinstance(adapter, dict)
            or not isinstance(adapter.get("filename"), str)
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*\.safetensors", adapter["filename"])
        ):
            raise ValueError("Invalid Krea adapter filename")
        value = adapter.get("strength", 1)
        if isinstance(value, bool):
            raise ValueError("Invalid Krea adapter strength")
        try:
            strength = float(value)
        except (TypeError, ValueError) as error:
            raise ValueError("Invalid Krea adapter strength") from error
        if not math.isfinite(strength) or not 0 <= strength <= 2:
            raise ValueError("Invalid Krea adapter strength")
        if strength > 0 and adapter["filename"] not in filenames:
            selected.append({**adapter, "strength": strength})
            filenames.add(adapter["filename"])
    result["adapters"] = selected
    style = data.get("style")
    if style:
        if model not in KREA_MODELS or not isinstance(style, dict):
            raise ValueError("Style LoRAs require a Krea model")
        if style.get("filename") in tuple(filename for filename, _ in DEFAULT_LORAS):
            raise ValueError(
                "Select content adapters with adapters; choose a separate style adapter"
            )
        if (
            not isinstance(style.get("filename"), str)
            or not re.fullmatch(r"krea2_[a-z0-9_]+\.safetensors", style["filename"])
            or type(style.get("strength")) not in (float, int)
            or not math.isfinite(style["strength"])
            or not 0 <= style["strength"] <= 2
        ):
            raise ValueError("Invalid Krea style adapter")
        result["style"] = style if style["strength"] > 0 else None
    reid = data.get("reid_strength", 1)
    if type(reid) not in (float, int) or not math.isfinite(reid) or not 0 <= reid <= 2:
        raise ValueError("Invalid ReID strength")
    result["reid_strength"] = reid
    decoded = []
    for reference in references:
        try:
            if not isinstance(reference, str) or len(reference) > 44739244:
                raise ValueError("Reference exceeds 32 MiB")
            raw = base64.b64decode(reference, validate=True)
        except (ValueError, binascii.Error) as error:
            raise ValueError("Invalid base64 reference image") from error
        if not 0 < len(raw) <= 32 * 1024 * 1024:
            raise ValueError("Reference exceeds 32 MiB")
        if raw.startswith(b"\x89PNG\r\n\x1a\n"):
            extension = "png"
        elif raw.startswith(b"\xff\xd8\xff"):
            extension = "jpg"
        elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
            extension = "webp"
        else:
            raise ValueError("References must be PNG, JPEG, or WebP")
        decoded.append((raw, extension))
    return result, decoded


def workflow(settings, job_id, references=()):
    if settings.get("model", MODEL) in KREA_MODELS:
        return krea_workflow(settings, job_id, references)
    graph = {
        "1": {
            "class_type": "UNETLoader",
            "inputs": {"unet_name": MODEL, "weight_dtype": "default"},
        },
        "2": {
            "class_type": "CLIPLoaderGGUF",
            "inputs": {"clip_name": ENCODER, "type": "qwen_image"},
        },
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": VAE}},
        "4": {
            "class_type": "TextEncodeQwenImage21",
            "inputs": {
                "clip": ["2", 0],
                "prompt": settings["prompt"],
                "negative_prompt": settings["negative_prompt"],
                "resolution": 0,
                "vae": ["3", 0],
            },
        },
        "5": {
            "class_type": "EmptyLatentImage",
            "inputs": {
                "width": settings["width"],
                "height": settings["height"],
                "batch_size": 1,
            },
        },
        "6": {
            "class_type": "QwenImage21Cache",
            "inputs": {
                "model": ["1", 0],
                "device": "auto",
                "dtype": "default",
            },
        },
        "7": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["6", 0],
                "seed": settings["seed"],
                "steps": settings["steps"],
                "cfg": settings["guidance"],
                "sampler_name": settings["sampler"],
                "scheduler": settings["scheduler"],
                "positive": ["4", 0],
                "negative": ["4", 1],
                "latent_image": ["5", 0],
                "denoise": 1,
            },
        },
        "8": {
            "class_type": "VAEDecodeTiled",
            "inputs": {
                "samples": ["7", 0],
                "vae": ["3", 0],
                "tile_size": 512,
                "overlap": 64,
                "temporal_size": 64,
                "temporal_overlap": 8,
            },
        },
        "9": {
            "class_type": "SaveImage",
            "inputs": {
                "images": ["8", 0],
                "filename_prefix": job_id + "/image",
            },
        },
    }
    for index, filename in enumerate(references, 1):
        node = str(9 + index)
        graph[node] = {"class_type": "LoadImage", "inputs": {"image": filename}}
        graph["4"]["inputs"][f"images.image_{index}"] = [node, 0]
    return graph


class ImageService:
    def __init__(self, root):
        self.root = root.resolve()
        self.legacy_root = Path.home() / "qwen-image21-b60/int8-comfy"
        self.jobs = self.root / "jobs"
        self.jobs.mkdir(parents=True, exist_ok=True)
        self.singleton = (self.root / "service.lock").open("a")
        fcntl.flock(self.singleton, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.lock = threading.RLock()
        self.active = None
        self.worker = None
        self.cancel = threading.Event()
        self.stopping = False
        self.url = "http://127.0.0.1:8195"
        self.verify_runtime()
        # Remove only this adapter's labelled worker after a previous crash.
        if not ROUTER:
            self.remove_worker()
        for path in self.jobs.glob("*/job.json"):
            job = json.loads(path.read_text())
            if job["status"] not in TERMINAL:
                job.update(
                    status="failed",
                    error={
                        "message": "Image service restarted during execution; job was not replayed."
                    },
                )
                atomic_json(path, job)

    def verify_runtime(self):
        manifest = json.loads((self.root / "runtime.json").read_text())
        if manifest.get("model") != MODEL:
            raise RuntimeError("Image runtime uses an unexpected model")
        if not ROUTER:
            if manifest["container_image_id"] != IMAGE_ID:
                raise RuntimeError("Image runtime does not match the qualified INT8 pipeline")
            for filename, expected in manifest["runtime_files_sha256"].items():
                if hashlib.sha256((self.root / filename).read_bytes()).hexdigest() != expected:
                    raise RuntimeError(f"Image runtime file changed: {filename}")
        for key, name in (
            ("diffusion_models", MODEL),
            ("text_encoders", ENCODER),
            ("text_encoders", "mmproj-qwen3vl_8b_heretic-f16.gguf"),
            ("vae", VAE),
        ):
            if not (self.root / "models" / key / name).is_file():
                raise RuntimeError(f"Required image model is missing: {name}")
            info = (self.root / "models" / key / name).stat()
            expected = manifest["models"][name]
            if info.st_size != expected["size"] or info.st_mtime_ns != expected["mtime_ns"]:
                raise RuntimeError(f"Image weights changed since qualification: {name}")
        if ROUTER:
            self.krea_root = self.root.parent / "krea"
            self.krea_runtime = None
            if (self.krea_root / "runtime.json").is_file():
                self.krea_runtime = json.loads((self.krea_root / "runtime.json").read_text())
                for relative, expected in self.krea_runtime["weights"].items():
                    info = (self.krea_root / "models" / relative).stat()
                    if info.st_size != expected["size"] or info.st_mtime_ns != expected["mtime_ns"]:
                        raise RuntimeError(f"Krea weights changed since provisioning: {relative}")
            return
        image = subprocess.check_output(
            ["podman", "image", "inspect", IMAGE_ID, "--format", "{{.Id}}"], text=True
        ).strip()
        if image.removeprefix("sha256:") != IMAGE_ID:
            raise RuntimeError("Qualified Intel ComfyUI container is missing")

    def remove_worker(self):
        result = subprocess.run(
            [
                "podman",
                "inspect",
                CONTAINER,
                "--format",
                '{{index .Config.Labels "clara.image.pipeline"}}',
            ],
            capture_output=True,
            text=True,
        )
        if result.returncode:
            # A missing container is safe; an unavailable runtime is not.
            if "no such" in result.stderr.lower():
                return
            raise RuntimeError("Cannot reconcile image worker: " + result.stderr.strip())
        if result.stdout.strip() != "int8-convrot-v1":
            raise RuntimeError(
                "Image worker name belongs to another container; refusing to stop it"
            )
        subprocess.run(
            ["podman", "rm", "--force", "--time", "10", CONTAINER],
            check=True,
            capture_output=True,
            timeout=30,
        )

    def delete_job(self, job_id):
        if not isinstance(job_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", job_id):
            raise ValueError("Invalid image job ID")
        with self.lock:
            job = self.get(job_id)
            if self.active == job_id or (job is not None and job["status"] not in TERMINAL):
                raise BlockingIOError("Image job is still active")
            runtimes = [self.root]
            if hasattr(self, "krea_root"):
                runtimes.append(self.krea_root)
            directories = [*(root / "output" / job_id for root in runtimes), self.jobs / job_id]
            legacy = getattr(self, "legacy_root", None)
            if legacy is not None and legacy.resolve() != self.root:
                legacy_job = legacy / "jobs" / job_id / "job.json"
                if (
                    legacy_job.is_file()
                    and json.loads(legacy_job.read_text())["status"] not in TERMINAL
                ):
                    raise BlockingIOError("Legacy image job is still active")
                runtimes.append(legacy)
                directories.extend([legacy / "output" / job_id, legacy / "jobs" / job_id])
            inputs = [(root / "input", render_input_pattern("image", job_id)) for root in runtimes]
            found = job is not None or any(path.exists() for path in directories)
            found = found or any(
                pattern.fullmatch(path.name) for root, pattern in inputs for path in root.glob("*")
            )
            remove_render_files(directories, inputs)
            return found

    def get(self, job_id):
        if len(job_id) != 32 or any(c not in "0123456789abcdef" for c in job_id):
            return None
        with self.lock:
            path = self.jobs / job_id / "job.json"
            return json.loads(path.read_text()) if path.exists() else None

    def update(self, job_id, **values):
        with self.lock:
            job = self.get(job_id)
            job.update(values, updated_at=time.time())
            atomic_json(self.jobs / job_id / "job.json", job)
            return job

    def capabilities(self):
        capabilities = {
            "model": {"name": MODEL},
            "backend": "CUDA ComfyUI" if ROUTER else "Intel OmniXPU ComfyUI",
            "runtime": json.loads((self.root / "runtime.json").read_text()),
            "defaults": {
                "width": 1344,
                "height": 768,
                "seed": -1,
                "sample_params": {
                    "sample_method": "euler",
                    "scheduler": "simple",
                    "sample_steps": 25,
                    "guidance": {"txt_cfg": 1},
                },
            },
            "features": {"ref_images": True, "vae_tiling": True, "cancel_generating": True},
            "limits": {
                "min_width": 64,
                "max_width": 4096,
                "min_height": 64,
                "max_height": 4096,
                "max_batch_count": 1,
                "max_reference_images": 10,
            },
            "samplers": SAMPLERS,
            "schedulers": SCHEDULERS,
            "output_formats": ["png"],
        }
        models = (
            [] if ROUTER else [{**capabilities, "model": {"id": "qwen-image-2.1", "name": MODEL}}]
        )
        if getattr(self, "krea_runtime", None):
            for name, alias in KREA_MODELS.items():
                models.append(
                    {
                        **capabilities,
                        "model": {"id": alias, "name": name},
                        "runtime": self.krea_runtime,
                        "defaults": {
                            **capabilities["defaults"],
                            "sample_params": {
                                **capabilities["defaults"]["sample_params"],
                                "sample_steps": 52 if alias == "krea-lusty" else 8,
                                "guidance": {"txt_cfg": 3.5 if alias == "krea-lusty" else 1},
                            },
                        },
                        "limits": {**capabilities["limits"], "max_reference_images": 1},
                        "features": {
                            **capabilities["features"],
                            "transparency": False,
                            "styles": True,
                            "reid": True,
                            "explicit_anatomy": True,
                            "adapters": True,
                        },
                    }
                )
        return {**(models[0] if ROUTER and models else capabilities), "models": models}

    def submit(self, data):
        settings, references = normalize(data)
        is_krea = settings["model"] in KREA_MODELS
        runtime = self.krea_root if is_krea and getattr(self, "krea_runtime", None) else self.root
        if is_krea and not getattr(self, "krea_runtime", None):
            raise ValueError("Krea CUDA runtime is not provisioned; no job submitted")
        if is_krea and any(
            not (runtime / "models/loras" / filename).is_file()
            for filename in (adapter["filename"] for adapter in settings["adapters"])
        ):
            raise ValueError("Krea selected adapters are not installed; no job submitted")
        if (
            settings.get("style")
            and not (runtime / "models/loras" / settings["style"]["filename"]).is_file()
        ):
            raise ValueError("Krea style adapter is not installed; no job submitted")
        with self.lock:
            if self.active or self.stopping:
                raise BlockingIOError("Image backend is busy; no job was submitted")
            # In router mode this handle is only a local job lifecycle resource;
            # GPU ownership belongs exclusively to the router's process group.
            gpu = (
                (self.root / "gpu-client.lock").open("a")
                if ROUTER
                else (
                    self.root.parent.parent / "minimax-h3-b60/runtime/locks/0000:0e:00.0.lock"
                ).open("a")
            )
            try:
                if not ROUTER:
                    fcntl.flock(gpu, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BaseException:
                gpu.close()
                raise BlockingIOError("GPU is busy; no job was submitted") from None
            job_id = secrets.token_hex(16)
            folder = self.jobs / job_id
            try:
                folder.mkdir()
                paths = []
                hashes = []
                for index, (raw, extension) in enumerate(references, 1):
                    filename = f"{job_id}-{index}.{extension}"
                    (runtime / "input" / filename).write_bytes(raw)
                    paths.append(filename)
                    hashes.append(hashlib.sha256(raw).hexdigest())
                atomic_json(folder / "settings.json", {**settings, "reference_sha256": hashes})
                atomic_json(folder / "workflow.json", workflow(settings, job_id, paths))
                job = {
                    "id": job_id,
                    "status": "queued",
                    "created_at": time.time(),
                    "model": settings["model"],
                    "backend": "CUDA ComfyUI" if ROUTER else "Intel OmniXPU ComfyUI",
                    "seed": settings["seed"],
                }
                atomic_json(folder / "job.json", job)
                self.active = job_id
                self.cancel.clear()
                self.worker = threading.Thread(
                    target=self.generate, args=(job_id, settings, gpu, paths), daemon=False
                )
                self.worker.start()
                return job
            except BaseException:
                self.active = None
                gpu.close()
                raise

    def request(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(
            self.url + path, data=data, headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.load(response)

    def check(self, started, process):
        if self.cancel.is_set():
            raise InterruptedError("Image generation cancelled")
        if time.monotonic() - started > 1800:
            raise TimeoutError("Image generation exceeded 30 minutes")
        if process.poll() is not None:
            raise RuntimeError("Intel ComfyUI worker exited; see runtime.log")

    def generate(self, job_id, settings, gpu, references):
        folder = self.jobs / job_id
        is_krea = settings["model"] in KREA_MODELS
        runtime = self.krea_root if is_krea else self.root
        process = None
        result = None
        error = None
        started = time.monotonic()
        try:
            self.update(job_id, status="generating")
            execution_started = time.monotonic()
            if ROUTER:
                value = run_media(
                    "image",
                    {
                        "id": job_id,
                        "runtime": "krea" if is_krea else "qwen",
                        "workflow": json.loads((folder / "workflow.json").read_text()),
                    },
                    self.cancel,
                )
                item = value["history"]
                atomic_json(folder / "history.json", item)
                atomic_json(folder / "system-stats.json", value["system_stats"])
                self.update(job_id, comfy_prompt_id=value["prompt_id"])
            else:
                try:
                    self.request("/system_stats")
                except (OSError, urllib.error.URLError):
                    pass
                else:
                    raise RuntimeError("Private ComfyUI port is occupied; no prompt submitted")
                with (folder / "runtime.log").open("w") as log:
                    process = subprocess.Popen(
                        ["bash", str(self.root / "run-comfy.sh")],
                        stdout=log,
                        stderr=subprocess.STDOUT,
                    )
                    while True:
                        self.check(started, process)
                        try:
                            stats = self.request("/system_stats")
                            break
                        except (OSError, urllib.error.URLError):
                            self.cancel.wait(0.5)
                    devices = stats.get("devices", [])
                    if (
                        len(devices) != 1
                        or devices[0].get("type") != "xpu"
                        or "Pro B60" not in devices[0].get("name", "")
                    ):
                        raise RuntimeError("ComfyUI did not report exclusively Intel XPU B60")
                    atomic_json(folder / "system-stats.json", stats)
                    atomic_json(
                        folder / "container-inspect.json",
                        json.loads(
                            subprocess.check_output(["podman", "inspect", CONTAINER], text=True)
                        ),
                    )
                    graph = json.loads((folder / "workflow.json").read_text())
                    execution_started = time.monotonic()
                    submitted = self.request("/prompt", {"prompt": graph, "client_id": job_id})
                    comfy_id = submitted["prompt_id"]
                    self.update(job_id, comfy_prompt_id=comfy_id)
                    while True:
                        self.check(started, process)
                        history = self.request("/history/" + comfy_id)
                        if comfy_id in history:
                            item = history[comfy_id]
                            atomic_json(folder / "history.json", item)
                            if item["status"]["status_str"] != "success":
                                raise RuntimeError("ComfyUI generation failed; see history.json")
                            break
                        self.cancel.wait(0.5)
            images = item["outputs"]["9"]["images"]
            if len(images) != 1:
                raise RuntimeError("Expected exactly one output image")
            image = images[0]
            output = (runtime / "output" / image["subfolder"] / image["filename"]).resolve()
            if not output.is_relative_to((runtime / "output" / job_id).resolve()):
                raise RuntimeError("Invalid generated image path")
            raw = output.read_bytes()
            if raw[:8] != b"\x89PNG\r\n\x1a\n" or struct.unpack(">II", raw[16:24]) != (
                settings["width"],
                settings["height"],
            ):
                raise RuntimeError("Unexpected output image format or dimensions")
            result = {
                "output_format": "png",
                "images": [{"b64_json": base64.b64encode(raw).decode()}],
                "model": settings["model"],
                "backend": "CUDA ComfyUI" if ROUTER else "Intel OmniXPU ComfyUI",
                "seed": settings["seed"],
                "execution_seconds": time.monotonic() - execution_started,
            }
        except Exception as exception:
            error = exception
        finally:
            # Fail closed: if cleanup cannot be confirmed, remain nonterminal
            # and retain both locks rather than let another GPU job overlap.
            try:
                if process is not None:
                    self.remove_worker()
                    process.wait(timeout=30)
            except Exception as exception:
                self.update(job_id, error={"message": f"Worker cleanup unconfirmed: {exception}"})
                self.stopping = True
                self.retained_gpu_lock = gpu
            else:
                with self.lock:
                    gpu.close()
                    for filename in references:
                        (runtime / "input" / filename).unlink(missing_ok=True)
                    if error:
                        self.update(
                            job_id,
                            status="cancelled" if isinstance(error, InterruptedError) else "failed",
                            error={"message": str(error)},
                        )
                    else:
                        result["total_seconds"] = time.monotonic() - started
                        self.update(job_id, status="completed", result=result)
                    self.active = None


def handler_for(service):
    class Handler(BaseHTTPRequestHandler):
        def respond(self, status, body):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path == "/health":
                self.respond(
                    200,
                    {
                        "ok": not service.stopping,
                        "active_job": service.active,
                        "model": next(iter(KREA_MODELS)) if ROUTER else MODEL,
                    },
                )
            elif path == "/sdcpp/v1/capabilities":
                self.respond(200, service.capabilities())
            elif path.startswith("/sdcpp/v1/jobs/"):
                job = service.get(path.removeprefix("/sdcpp/v1/jobs/"))
                self.respond(200 if job else 404, job or {"error": "Job not found"})
            else:
                self.respond(404, {"error": "Not found"})

        def do_DELETE(self):
            try:
                prefix = "/sdcpp/v1/jobs/"
                if not self.path.startswith(prefix):
                    self.respond(404, {"error": "Not found"})
                    return
                removed = service.delete_job(self.path[len(prefix) :])
                self.respond(200 if removed else 404, {"deleted": removed})
            except BlockingIOError as exception:
                self.respond(409, {"error": str(exception)})
            except ValueError as exception:
                self.respond(400, {"error": str(exception)})
            except Exception as exception:
                self.respond(500, {"error": str(exception)})

        def do_POST(self):
            try:
                if self.path.startswith("/sdcpp/v1/jobs/") and self.path.endswith("/cancel"):
                    job_id = self.path[len("/sdcpp/v1/jobs/") : -len("/cancel")]
                    with service.lock:
                        job = service.get(job_id)
                        if job and job_id == service.active:
                            service.cancel.set()
                    self.respond(200 if job else 404, job or {"error": "Job not found"})
                    return
                if self.path != "/sdcpp/v1/img_gen":
                    self.respond(404, {"error": "Not found"})
                    return
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_REQUEST:
                    self.respond(413, {"error": "Image request exceeds 512 MiB or has no body"})
                    return
                self.connection.settimeout(30)
                job = service.submit(json.loads(self.rfile.read(length)))
                self.respond(202, job)
            except BlockingIOError as exception:
                self.respond(409, {"error": str(exception)})
            except (ValueError, TypeError, AttributeError) as exception:
                self.respond(400, {"error": str(exception)})
            except Exception as exception:
                self.respond(500, {"error": str(exception)})

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.home() / "qwen-image21-b60/int8-comfy")
    parser.add_argument("--port", type=int, default=1235)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()
    service = ImageService(args.root)
    server = ThreadingHTTPServer((args.host, args.port), handler_for(service))

    def stop(_signal, _frame):
        service.stopping = True
        service.cancel.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    server.serve_forever()
    if service.worker:
        service.worker.join()
    server.server_close()


if __name__ == "__main__":
    main()
