#!/usr/bin/env bash
set -eo pipefail
source /opt/intel/oneapi/setvars.sh >/dev/null 2>&1
export ONEAPI_DEVICE_SELECTOR=level_zero:gpu
export CUDA_VISIBLE_DEVICES=-1 HIP_VISIBLE_DEVICES=-1 ROCR_VISIBLE_DEVICES=-1
export PYTHONUNBUFFERED=1
exec "$HOME/clara-slm-b60/.venv/bin/python" "$HOME/clara/scripts/clara-slm-service.py"
