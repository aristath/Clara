#!/usr/bin/env bash
# Build the ASR image. The service reads its model from data/audio.json.
set -euo pipefail
script_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
podman build --tag localhost/clara-asr-cpu:20261007 --file "$script_root/qwen3-asr-cpu.Containerfile" "$script_root"
printf 'ASR image built. Model paths are read from data/audio.json.\n'
