#!/usr/bin/env bash
# Run inside Clara's container (or another Linux environment with uv).
# Installs a separate CPU-only runtime. Does not start playback or alter TTS/ASR.
set -euo pipefail
breathing_root="${CLARA_BREATHING_ROOT:-$HOME/clara-breathing}"
mkdir -p "$breathing_root"
uv venv --allow-existing --python 3.12 "$breathing_root/.venv"
uv pip install --python "$breathing_root/.venv/bin/python" \
  torch==2.9.1+cpu torchaudio==2.9.1+cpu --index-url https://download.pytorch.org/whl/cpu
uv pip install --python "$breathing_root/.venv/bin/python" \
  transformers==5.19.0 bitsandbytes==0.50.2 peft==0.21.2 accelerate==1.15.0 \
  soundfile==0.14.0 numpy==2.5.3 librosa==0.11.0
"$breathing_root/.venv/bin/python" - "$breathing_root" <<'PY'
import json
import sys
from pathlib import Path
from huggingface_hub import snapshot_download

root = Path(sys.argv[1])
models = {
    "model": ("laion/moss-tts-local-transformer-4.55b-voice-acting-v2", "1aff170de525ea80ad916f89ce19b61fb2c1d25e"),
    "codec": ("OpenMOSS-Team/MOSS-Audio-Tokenizer-v2", "f6e20e543b33d2c252a7ef71bdf8aa71e5ff9169"),
    "adapters": ("laion/vocal-burst-lora-adapters", "6740202119aee3a748a5e0a83e475715ad6d144b"),
}
classes = ["slow_breathing", "normal_breathing", "deep_breathing", "fast_breathing",
           "heavy_breathing", "panting", "contented_sigh", "pleasure_moan"]
manifest = {"version": 1, "device": "cpu", "quantization": "nf4", "classes": classes}
for name, (repo, revision) in models.items():
    patterns = ["*.json", "*.py", "*.txt", "*.jinja", "*.safetensors"]
    if name == "adapters":
        patterns = [f"{cls}/*" for cls in classes] + ["classes.json", "README.md"]
    snapshot_download(repo, revision=revision, local_dir=root / name, allow_patterns=patterns)
    manifest[name] = {"repo": repo, "revision": revision}
(root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(f"CPU breathing runtime ready in {root}. No model is resident.")
PY
