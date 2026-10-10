#!/usr/bin/env bash
# Provision independently; does not stop or restart production services.
set -euo pipefail
asr_root="$HOME/qwen3-asr-cpu"
script_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$asr_root"
podman build --tag localhost/clara-asr-cpu:20261007 --file "$script_root/qwen3-asr-cpu.Containerfile" "$script_root"
# Model download runs only during provisioning, at a fixed upstream revision.
podman run --rm --security-opt label=disable --env HF_HUB_OFFLINE=0 --env TRANSFORMERS_OFFLINE=0 \
  -v "$asr_root:/provision:rw" --entrypoint python localhost/clara-asr-cpu:20261007 -c '
import json
from pathlib import Path
from huggingface_hub import snapshot_download
revision = "7278e1e70fe206f11671096ffdd38061171dd6e5"
snapshot_download("Qwen/Qwen3-ASR-1.7B", revision=revision, local_dir="/provision/asr-model")
path = Path("/provision/model-manifest.json")
manifest = json.loads(path.read_text()) if path.exists() else {}
manifest["asr-model"] = {"repo": "Qwen/Qwen3-ASR-1.7B", "revision": revision}
path.write_text(json.dumps(manifest, indent=2) + "\n")
'
printf 'Resident CPU ASR provisioned; install the unit, then activate after ongoing recognition finishes.\n'
