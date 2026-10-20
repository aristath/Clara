#!/usr/bin/env python3
"""Configure already-provisioned CUDA media runtimes on clara.local.

Does not start services or allocate GPU memory. Install/build the router first.
"""

import json
import shutil
import time
from pathlib import Path


def main():
    home = Path.home()
    repo = Path(__file__).resolve().parents[1]
    runtime = home / "clara-media-cuda"
    python = runtime / ".venv/bin/python"
    comfy = runtime / "ComfyUI"
    if not (runtime / ".venv/pyvenv.cfg").is_file() or not (comfy / "main.py").is_file():
        raise RuntimeError("Provision the isolated CUDA environment and ComfyUI source first")
    original = home / "qwen-image21-b60/int8-comfy"
    image = runtime / "image"
    for directory in ("input", "output", "temp", "user", "jobs", "custom_nodes"):
        (image / directory).mkdir(parents=True, exist_ok=True)
    links = {
        image / "models": original / "models",
        image / "custom_nodes/ComfyUI-GGUF-Qwen21-XPU": original
        / "custom_nodes/ComfyUI-GGUF-Qwen21-XPU",
    }
    for destination, source in links.items():
        if destination.is_symlink() and destination.resolve() == source.resolve():
            continue
        if destination.exists() or destination.is_symlink():
            raise RuntimeError(f"Refusing to replace existing path: {destination}")
        destination.symlink_to(source, target_is_directory=True)
    manifest = json.loads((original / "runtime.json").read_text())
    manifest.update(
        backend="CUDA ComfyUI",
        device="NVIDIA RTX 3090 CUDA",
        gpu_pci="0000:01:00.0",
        pipeline="int8-convrot-cuda",
    )
    (image / "runtime.json").write_text(json.dumps(manifest, indent=2) + "\n")
    workers = {}
    for kind, root, source, port, timeout in [
        ("image", image, comfy, 8195, 1800),
        (
            "video",
            home / "minimax-h3-b60/comfy-xpu",
            home / "minimax-h3-b60/comfy-xpu/ComfyUI",
            8196,
            7200,
        ),
    ]:
        workers[kind] = {
            "command": [
                str(python),
                str(repo / "scripts/clara-comfy-worker.py"),
                "--root",
                str(root),
                "--comfy",
                str(source),
                "--port",
                str(port),
                "--kind",
                kind,
            ],
            "timeout_secs": timeout,
        }
    speech_python = home / "qwen3-tts-cuda/.venv/bin/python"
    if not speech_python.is_file():
        raise RuntimeError("Run scripts/provision-qwen-tts.py first")
    workers["speech"] = {
        "command": [
            str(speech_python),
            str(repo / "scripts/qwen3-tts-worker.py"),
        ],
        "timeout_secs": 900,
    }
    config = home / ".config/inference-router/media.json"
    content = json.dumps({"resident_model": "default", "workers": workers}, indent=2) + "\n"
    if config.exists() and config.read_text() != content:
        shutil.copy2(config, config.with_suffix(f".before-single-gpu-{time.time_ns()}.json"))
    config.write_text(content)
    units = home / ".config/systemd/user"
    for name in [
        "clara-media.service",
        "clara-image.service",
        "clara-video.service.d/single-gpu.conf",
        "clara.service.d/single-gpu.conf",
    ]:
        destination = units / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        source = repo / "systemd" / name
        if destination.exists() and destination.read_bytes() != source.read_bytes():
            shutil.copy2(destination, destination.with_suffix(f".before-{time.time_ns()}"))
        shutil.copy2(source, destination)
    print("Configured image, video and speech workers; services have not been restarted.")


if __name__ == "__main__":
    main()
