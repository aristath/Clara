#!/usr/bin/env bash
# Run on clara.local. Separate dependencies from the existing TTS runtime.
set -euo pipefail
asr_root="${QWEN_ASR_ROOT:-$HOME/qwen3-asr-b60}"
mkdir -p "$asr_root"
podman start clara >/dev/null
podman exec --user "$USER" --env "HOME=$HOME" clara uv venv --allow-existing --python 3.12 "$asr_root/.venv"
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$asr_root/.venv/bin/python" \
  torch==2.14.1+xpu torchaudio==2.11.0+xpu --index-url https://download.pytorch.org/whl/xpu
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$asr_root/.venv/bin/python" \
  qwen-asr==0.0.6
podman exec -i --user "$USER" --env "HOME=$HOME" --env "QWEN_ASR_ROOT=$asr_root" clara "$asr_root/.venv/bin/python" - <<'PY'
import json, os
from pathlib import Path
from huggingface_hub import HfApi, snapshot_download
root = Path(os.environ['QWEN_ASR_ROOT'])
manifest_path = root / 'model-manifest.json'
manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
repo = 'Qwen/Qwen3-ASR-1.7B'
revision = manifest.get('revision') or HfApi().model_info(repo).sha
snapshot_download(repo, revision=revision, local_dir=root / 'model')
manifest_path.write_text(json.dumps({'repo': repo, 'revision': revision}, indent=2) + '\n')
PY
printf 'ASR ready in %s. Restart the shared B60 gateway after active jobs finish.\n' "$asr_root"
