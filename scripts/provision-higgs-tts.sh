#!/usr/bin/env bash
# On clara.local: isolated XPU runtime and pinned official model artifacts.
set -euo pipefail
higgs_root="${HIGGS_TTS_ROOT:-$HOME/higgs-tts-b60}"
mkdir -p "$higgs_root" "${CLARA_GPU_COORD_ROOT:-$HOME/qwen3-tts-b60}"
podman start clara >/dev/null
podman exec --user "$USER" --env "HOME=$HOME" clara uv venv --allow-existing --python 3.12 "$higgs_root/.venv"
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$higgs_root/.venv/bin/python" \
  torch==2.14.1+xpu torchaudio==2.11.0+xpu --index-url https://download.pytorch.org/whl/xpu
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$higgs_root/.venv/bin/python" \
  transformers==5.5.0 accelerate==1.12.0 soundfile==0.13.1 fastapi==0.142.2 uvicorn==0.54.0 httpx==0.28.1 websockets==15.0.1
podman exec -i --user "$USER" --env "HOME=$HOME" --env "HIGGS_TTS_ROOT=$higgs_root" clara "$higgs_root/.venv/bin/python" - <<'PY'
import hashlib, json, os, urllib.request
from pathlib import Path
from huggingface_hub import HfApi, snapshot_download
root = Path(os.environ['HIGGS_TTS_ROOT'])
manifest = {}
for name, repo, revision in [
    ('model', 'bosonai/higgs-tts-3-4b', '239f63fb7b02b1aa085f98d9efae5e35cc5523e8'),
    ('codec', 'bosonai/higgs-audio-v2-tokenizer', '815a03f1b57dcb5ae918db415f22cd0c8a6f0f54'),
]:
    folder = root / name
    snapshot_download(repo, revision=revision, local_dir=folder)
    hashes = {}
    for item in HfApi().model_info(repo, revision=revision, files_metadata=True).siblings:
        if item.lfs:
            path = folder / item.rfilename
            with path.open('rb') as stream:
                actual = hashlib.file_digest(stream, 'sha256').hexdigest()
            if actual != item.lfs.sha256:
                raise RuntimeError(f'Hash mismatch: {path}')
            hashes[item.rfilename] = actual
    manifest[name] = dict(repo=repo, revision=revision, sha256=hashes)
# Published English female example from the official Higgs cookbook, pinned to
# the source revision instead of downloading a changing branch at service start.
source = 'sgl-project/sglang-omni'
revision = '2c23b68f4f763c14cfb845eadb4883a5e791b701'
url = f'https://raw.githubusercontent.com/{source}/{revision}/docs/_static/audio/female-voice.wav'
reference = root / 'female-reference.wav'
if not reference.exists():
    reference.write_bytes(urllib.request.urlopen(url).read())
if hashlib.sha256(reference.read_bytes()).hexdigest() != '9e77f49d327ed20d1467f6af334b18cfc249f37c24d65ac74c01416d273f6930':
    raise RuntimeError('Default reference hash mismatch')
transcript = 'By repeating what students say, teachers can demonstrate that they are listening. By extending what students say.'
manifest['default_reference'] = dict(path=reference.name, transcript=transcript, source=url,
    sha256=hashlib.sha256(reference.read_bytes()).hexdigest())
(root / 'model-manifest.json').write_text(json.dumps(manifest, indent=2)+'\n')
print(json.dumps(manifest, indent=2))
PY
