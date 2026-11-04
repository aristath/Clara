#!/usr/bin/env python3
"""One router-supervised ComfyUI job; never creates another process group.

The router kills the entire group before restoring Qwen, including when this
worker crashes or its client disconnects. Stdout contains only the JSON result.
"""

import importlib.util
import json
import os
import shutil
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from krea2 import atomic_json, verify_weights


def main():
    request = json.load(sys.stdin)
    config = request["config"]
    folder = Path(request["folder"])
    root = Path(config["runtime"]).expanduser()
    comfy = Path(config["comfy"]).expanduser()
    settings = request["settings"]
    verify_weights(config, settings)
    spec = importlib.util.spec_from_file_location(
        "workflow", Path(__file__).with_name("krea2-workflow.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    references = []
    if settings.get("input_path"):
        source = Path(settings["input_path"])
        filename = request["id"] + "-1" + source.suffix
        shutil.copyfile(source, root / "input" / filename)
        references.append(filename)
    workflow = settings.get("workflow") or module.krea_workflow(
        settings, request["id"], references, config
    )
    if settings.get("workflow"):
        for node in workflow.values():
            if node["class_type"] == "RandomNoise":
                node["inputs"]["noise_seed"] = settings["seed"]
            elif node["class_type"] == "SaveImage":
                node["inputs"]["filename_prefix"] = request["id"] + "/image"
            elif node["class_type"] == "LoadImage":
                node["inputs"]["image"] = references[0]

    atomic_json(folder / "workflow.json", workflow)
    url = f"http://127.0.0.1:{config['port']}"

    def call(path, body=None):
        req = urllib.request.Request(
            url + path,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=15) as response:
            return json.load(response)

    try:
        call("/system_stats")
    except (OSError, urllib.error.URLError):
        pass
    else:
        raise RuntimeError("Private ComfyUI port is occupied; no job submitted")
    runtime = json.loads((root / "runtime.json").read_text())
    env = {
        **os.environ,
        "CUDA_VISIBLE_DEVICES": runtime["gpu_uuid"],
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "PYTHONUNBUFFERED": "1",
    }
    env.pop("ONEAPI_DEVICE_SELECTOR", None)
    command = [
        sys.executable,
        str(comfy / "main.py"),
        "--base-directory",
        str(root),
        "--listen",
        "127.0.0.1",
        "--port",
        str(config["port"]),
        "--reserve-vram",
        "2",
        "--cache-none",
        "--disable-dynamic-vram",
        "--disable-pinned-memory",
        "--disable-smart-memory",
        "--bf16-text-enc",
        "--use-pytorch-cross-attention",
        "--preview-method",
        "none",
        "--disable-all-custom-nodes",
        "--whitelist-custom-nodes",
        *config["custom_nodes"],
    ]
    # stderr is captured by the router. No detached container/session may own VRAM.
    process = subprocess.Popen(command, stdout=sys.stderr, stderr=sys.stderr, env=env)
    try:
        while True:
            if process.poll() is not None:
                raise RuntimeError("CUDA ComfyUI failed to start")
            try:
                stats = call("/system_stats")
                break
            except (OSError, urllib.error.URLError):
                time.sleep(0.5)
        devices = stats.get("devices", [])
        if (
            len(devices) != 1
            or devices[0].get("type") != "cuda"
            or "3090" not in devices[0].get("name", "")
        ):
            raise RuntimeError("Expected exactly one CUDA RTX 3090")
        submitted = call("/prompt", {"prompt": workflow, "client_id": request["id"]})
        prompt_id = submitted["prompt_id"]
        while True:
            if process.poll() is not None:
                raise RuntimeError("CUDA ComfyUI exited before completion")
            history = call("/history/" + prompt_id)
            if prompt_id in history:
                item = history[prompt_id]
                if item["status"]["status_str"] != "success":
                    raise RuntimeError(
                        "ComfyUI generation failed: " + json.dumps(item["status"])[:4000]
                    )
                atomic_json(folder / "history.json", item)
                images = item["outputs"]["9"]["images"]
                if len(images) != 1:
                    raise RuntimeError("Expected one output image")
                image = images[0]
                output = (root / "output" / image["subfolder"] / image["filename"]).resolve()
                if not output.is_relative_to((root / "output" / request["id"]).resolve()):
                    raise RuntimeError("Invalid generated image path")
                raw = output.read_bytes()
                if raw[:8] != b"\x89PNG\r\n\x1a\n" or struct.unpack(">II", raw[16:24]) != (
                    settings["width"],
                    settings["height"],
                ):
                    raise RuntimeError("Unexpected output format or dimensions")
                temporary = folder / "image.tmp"
                with temporary.open("wb") as stream:
                    stream.write(raw)
                    stream.flush()
                    os.fsync(stream.fileno())
                temporary.replace(folder / "image.png")
                atomic_json(
                    folder / "result.json",
                    {
                        "path": str(folder / "image.png"),
                        "mimeType": "image/png",
                        "parameters": {
                            "seed": settings["seed"],
                            "model": settings["model"],
                            "backend": "CUDA ComfyUI",
                            "weights": settings["weights"],
                        },
                        "job_id": request["id"],
                    },
                )
                print(json.dumps({"ok": True}), flush=True)
                return
            time.sleep(0.5)
    except Exception as error:
        atomic_json(folder / "failure.json", {"error": str(error)})
        raise
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

        for filename in references:
            (root / "input" / filename).unlink(missing_ok=True)
        if (folder / "result.json").exists():
            shutil.rmtree(root / "output" / request["id"], ignore_errors=True)


if __name__ == "__main__":
    main()
