#!/usr/bin/env bash
# Run on clara.local. Installs an isolated Python runtime; does not change drivers.
set -euo pipefail
tts_root="${QWEN_TTS_ROOT:-$HOME/qwen3-tts-b60}"
mkdir -p "$tts_root"
podman start clara >/dev/null
podman exec --user root clara bash -c 'command -v sox >/dev/null || dnf5 install -y sox'
podman exec --user "$USER" --env "HOME=$HOME" clara uv venv --allow-existing --python 3.12 "$tts_root/.venv"
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$tts_root/.venv/bin/python" \
  torch==2.14.1+xpu torchaudio==2.11.0+xpu --index-url https://download.pytorch.org/whl/xpu
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$tts_root/.venv/bin/python" \
  qwen-tts==0.1.1 fastapi==0.142.2 uvicorn==0.54.0 httpx==0.28.1
podman exec -i --user "$USER" --env "HOME=$HOME" --env "QWEN_TTS_ROOT=$tts_root" clara "$tts_root/.venv/bin/python" - <<'PY'
import json, os
from pathlib import Path
from huggingface_hub import HfApi, snapshot_download
root = Path(os.environ['QWEN_TTS_ROOT'])
manifest_path = root / 'model-manifest.json'
manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
for variant in ['CustomVoice', 'VoiceDesign', 'Base']:
    repo = f'Qwen/Qwen3-TTS-12Hz-1.7B-{variant}'
    revision = manifest.get(variant, {}).get('revision') or HfApi().model_info(repo).sha
    snapshot_download(repo, revision=revision, local_dir=root / 'models' / variant)
    manifest[variant] = {'repo': repo, 'revision': revision}
    manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
PY
printf 'Models ready in %s. Install systemd/qwen3-tts-b60.service to start the API.\n' "$tts_root"
