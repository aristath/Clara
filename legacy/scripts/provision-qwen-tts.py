#!/usr/bin/env python3
"""Provision an isolated Qwen3-TTS CUDA runtime, reusing retained checkpoints."""

import json
import subprocess
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


def main():
    home = Path.home()
    root = home / "qwen3-tts-cuda"
    inherited_site = home / "clara-media-cuda/.venv/lib/python3.12/site-packages"
    source = home / "qwen3-tts-b60"
    root.mkdir(exist_ok=True)
    if not inherited_site.is_dir():
        raise RuntimeError("The qualified CUDA media runtime is required")
    if not (root / ".venv/pyvenv.cfg").is_file():
        subprocess.run(["uv", "venv", "--python", "3.12", str(root / ".venv")], check=True)
    site = root / ".venv/lib/python3.12/site-packages"
    (site / "clara-cuda-runtime.pth").write_text(str(inherited_site) + "\n")
    requirements = [
        "qwen-tts==0.1.1",
        "transformers==4.57.3",
        "tokenizers==0.22.2",
        "huggingface-hub==0.36.2",
        "accelerate==1.12.0",
        "numpy<2.4",
        "scipy<1.17",
        "numba==0.63.1",
        "librosa==0.11.0",
        "soundfile==0.13.1",
        "sox",
        "einops",
    ]
    python = str(root / ".venv/bin/python")
    metadata = subprocess.check_output(
        [
            python,
            "-c",
            (
                "import json,importlib.metadata as "
                "m;print(json.dumps({d.metadata['Name']:d.version for d in "
                "reversed(list(m.distributions())) if d.metadata['Name']}))"
            ),
        ],
        text=True,
    )
    inherited = {canonicalize_name(k): v for k, v in json.loads(metadata).items()}
    for declaration in requirements:
        parsed = Requirement(declaration)
        key = canonicalize_name(parsed.name)
        if key in inherited and not parsed.specifier.contains(inherited[key], prereleases=True):
            del inherited[key]
    protected = {"torch", "torchvision", "torchaudio", "triton"}
    (root / "inherited-excludes.txt").write_text(
        "\n".join(sorted(set(inherited) | protected)) + "\n"
    )
    (root / "requirements.txt").write_text("\n".join(requirements) + "\n")
    subprocess.run(
        [
            "uv",
            "pip",
            "install",
            "--python",
            python,
            "--excludes",
            str(root / "inherited-excludes.txt"),
            "-r",
            str(root / "requirements.txt"),
        ],
        check=True,
    )
    target = root / "models"
    if not target.exists():
        target.symlink_to(source / "models", target_is_directory=True)
    elif target.resolve() != (source / "models").resolve():
        raise RuntimeError("Unexpected existing model directory")
    manifest = json.loads((source / "model-manifest.json").read_text())
    for name in ("CustomVoice", "VoiceDesign", "Base"):
        if not (target / name / "config.json").is_file():
            raise RuntimeError(f"Missing retained checkpoint {name}")
    (root / "model-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    with (root / "requirements.lock.txt").open("w") as stream:
        subprocess.run(["uv", "pip", "freeze", "--python", python], stdout=stream, check=True)
    subprocess.run(
        [
            python,
            "-c",
            (
                "import torch,qwen_tts,transformers;assert "
                "torch.__version__=='2.13.0+cu130';print('Qwen3-TTS "
                "runtime:',transformers.__version__,torch.__version__)"
            ),
        ],
        check=True,
    )


if __name__ == "__main__":
    main()
