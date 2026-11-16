#!/usr/bin/env python3
"""Configure already-provisioned CUDA media runtimes on clara.local.

Does not start services or allocate GPU memory. Install/build the router first.
"""

import json
import shutil
from pathlib import Path


def main():
    home = Path.home()
    repo = Path(__file__).resolve().parents[1]
    runtime = home / "clara-media-cuda"
    python = runtime / ".venv/bin/python"
    comfy = runtime / "ComfyUI"
    if not (runtime / ".venv/pyvenv.cfg").is_file() or not (comfy / "main.py").is_file():
        raise RuntimeError("Provision the isolated CUDA environment and ComfyUI source first")
    workers = {}
    for kind, root, source, port, timeout in [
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
    config = home / ".config/inference-router/media.json"
    existing = json.loads(config.read_text()) if config.exists() else {}
    # Image workers are owned and registered by the independent image app.
    # Preserve all operator-registered workers while configuring video.
    workers = {**workers, **existing.get("workers", {})}
    content = (
        json.dumps(
            {
                **existing,
                "resident_model": existing.get("resident_model", "default"),
                "workers": workers,
            },
            indent=2,
        )
        + "\n"
    )
    config.write_text(content)
    config_path = repo / "data/runtime.json"
    application = json.loads(config_path.read_text())
    application["services"]["inferenceGpuReleaseUrl"] = ""
    config_path.write_text(json.dumps(application, indent=2) + "\n")
    units = home / ".config/systemd/user"
    for name in [
        "clara-video.service.d/single-gpu.conf",
    ]:
        destination = units / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        source = repo / "systemd" / name
        shutil.copy2(source, destination)
    print(
        "Configured the video worker; existing app workers were preserved. "
        "Services have not been restarted."
    )


if __name__ == "__main__":
    main()
