#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-serve}" != serve ]]; then
  echo 'The production image launcher serves the qualified INT8 ComfyUI pipeline only.' >&2
  exit 64
fi
exec /usr/bin/python3 "$HOME/clara/scripts/clara-image-service.py" \
  --root "$HOME/qwen-image21-b60/int8-comfy"
