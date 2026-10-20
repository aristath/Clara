#!/usr/bin/env python3
"""One router-supervised ComfyUI job; never creates another process group.

The router kills the entire group before restoring Qwen, including when this
worker crashes or its client disconnects. Stdout contains only the JSON result.
"""

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--comfy", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--kind", choices=["image", "video"], required=True)
    args = parser.parse_args()
    request = json.load(sys.stdin)
    is_krea = args.kind == "image" and request.get("runtime") == "krea"
    is_wan = args.kind == "video" and request.get("runtime") == "wan"
    if is_wan:
        args.root = Path.home() / "clara-media-cuda/wan"
        args.comfy = args.root.parent / "ComfyUI"
    if is_krea:
        args.root = args.root.parent / "krea"
    url = f"http://127.0.0.1:{args.port}"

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
    env = {
        **os.environ,
        "CUDA_VISIBLE_DEVICES": "0",
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "PYTHONUNBUFFERED": "1",
    }
    env.pop("ONEAPI_DEVICE_SELECTOR", None)
    if is_krea or is_wan:
        runtime = json.loads((args.root / "runtime.json").read_text())
        env["CUDA_VISIBLE_DEVICES"] = runtime["gpu_uuid"]
        if is_wan:
            for relative, record in runtime["weights"].items():
                info = (args.root / "models" / relative).stat()
                if info.st_size != record["size"] or info.st_mtime_ns != record["mtime_ns"]:
                    raise RuntimeError(f"WAN weight changed since verification: {relative}")
    command = [
        sys.executable,
        str(args.comfy / "main.py"),
        "--base-directory",
        str(args.root),
        "--listen",
        "127.0.0.1",
        "--port",
        str(args.port),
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
    ]
    if is_wan:
        command += ["ComfyUI-ClipProj"]
    elif is_krea:
        command += ["ComfyUI-GGUF", "ComfyUI-ClipProj", "ComfyUI-Krea2-Ostris-Edit"]
    else:
        command += ["ComfyUI-GGUF-Qwen21-XPU"] if args.kind == "image" else ["MiniMaxH3GGUF"]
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
        submitted = call("/prompt", {"prompt": request["workflow"], "client_id": request["id"]})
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
                print(
                    json.dumps({"history": item, "system_stats": stats, "prompt_id": prompt_id}),
                    flush=True,
                )
                return
            time.sleep(0.5)
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    main()
