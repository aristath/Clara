#!/usr/bin/env python3
"""Build the pinned native CPU TTS engine; reuse Clara's existing checkpoints."""

import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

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
    # Link our small resident protocol driver against the qualified native engine.
    # Keep the upstream source untouched, including its quantization and dispatch.
    object_output = subprocess.check_output(
        [
            "make",
            "--no-print-directory",
            "-s",
            "--eval=clara-objects:;@echo CLARA_OBJECTS=$(OBJS)",
            "SIMD=avx512bf16",
            "clara-objects",
        ],
        cwd=engine,
        text=True,
    )
    object_names = next(
        line.removeprefix("CLARA_OBJECTS=")
        for line in object_output.splitlines()
        if line.startswith("CLARA_OBJECTS=")
    ).split()
    objects = [str(engine / name) for name in object_names if name != "main.o"]
    # Atomic installation also works while the previous resident executable is
    # mapped. The build directory is removed immediately; no backup is retained.
    with TemporaryDirectory(prefix=".resident-build-", dir=root) as building:
        binary = Path(building) / "qwen-tts-resident"
        subprocess.run(
            [
                "cc",
                "-O3",
                "-I",
                str(engine),
                str(Path(__file__).with_name("qwen-tts-resident.c")),
                *objects,
                str(engine / "third_party/ingot/libingot.a"),
                "-lm",
                "-lpthread",
                "-lopenblas",
                "-o",
                str(binary),
            ],
            check=True,
        )
        binary.replace(root / "qwen-tts-resident")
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
