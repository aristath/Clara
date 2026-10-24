#!/usr/bin/env python3
"""Build the pinned native CPU TTS engine; reuse Clara's existing checkpoints."""

import json
import subprocess
from pathlib import Path

REVISION = "ef339be58a778b062e1c14382347964552eae007"


def main():
    root = Path.home() / "qwen3-tts-cpu"
    engine = root / "engine"
    root.mkdir(exist_ok=True)
    if not engine.exists():
        subprocess.run(
            ["git", "clone", "https://github.com/gabriele-mastrapasqua/qwen3-tts.git", str(engine)],
            check=True,
        )
        subprocess.run(["git", "-C", str(engine), "checkout", REVISION], check=True)
    if (
        subprocess.check_output(["git", "-C", str(engine), "rev-parse", "HEAD"], text=True).strip()
        != REVISION
    ):
        raise RuntimeError("CPU engine revision differs from the qualified source")
    subprocess.run(["make", "blas", "SIMD=avx512bf16", "-j3"], cwd=engine, check=True)
    subprocess.run([str(engine / "qwen_tts"), "--self-test"], check=True)
    subprocess.run([str(engine / "qwen_tts"), "--caps"], check=True)
    source = Path.home() / "qwen3-tts-cuda"
    for name in ["models", "model-manifest.json", ".venv"]:
        target = root / name
        if not target.exists():
            target.symlink_to(source / name, target_is_directory=name != "model-manifest.json")
    for name in json.loads((root / "model-manifest.json").read_text()):
        if not (root / "models" / name / "model.safetensors").is_file():
            raise RuntimeError(f"Missing retained model: {name}")
    print(
        "CPU TTS provisioned. Install scripts/qwen3-tts-cpu.service. "
        "No GPU or chat service was changed."
    )


if __name__ == "__main__":
    main()
