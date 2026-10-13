#!/usr/bin/env bash
set -euo pipefail
root=/var/home/aristath/qwen-image21-b60/int8-comfy
device=/dev/dri/by-path/pci-0000:0e:00.0-render
test "$(cat /sys/bus/pci/devices/0000:0e:00.0/vendor)" = 0x8086
test "$(cat /sys/bus/pci/devices/0000:0e:00.0/device)" = 0xe211
# The API adapter owns the PCI lock; the public gateway owns the speech GPU lock.
exec podman run --rm --name clara-image-int8-worker \
  --label clara.image.pipeline=int8-convrot-v1 \
  --security-opt label=disable --userns keep-id --group-add keep-groups \
  --device "$(readlink -f "$device")" --network host \
  -v /var/home/aristath/qwen-image21-b60/models:/var/home/aristath/qwen-image21-b60/models:ro \
  -v "$root:$root:rw" --env HOME=/tmp --env ONEAPI_DEVICE_SELECTOR=level_zero:gpu \
  --env CUDA_VISIBLE_DEVICES=-1 --env HIP_VISIBLE_DEVICES=-1 --env ROCR_VISIBLE_DEVICES=-1 \
  --env HF_HUB_OFFLINE=1 --env TRANSFORMERS_OFFLINE=1 --env PYTHONUNBUFFERED=1 \
  --entrypoint python 29d8f9e66e0a553947b81a2656f8c8c3c673e75ac61463af62838a65cbf93db2 \
  /llm/ComfyUI/main.py --extra-model-paths-config "$root/model-paths.yaml" \
  --input-directory "$root/input" --output-directory "$root/output" \
  --user-directory "$root/user" --temp-directory "$root/temp" \
  --listen 127.0.0.1 --port 8195 --reserve-vram 2 --cache-none \
  --disable-dynamic-vram --disable-pinned-memory --disable-smart-memory \
  --bf16-text-enc --use-pytorch-cross-attention --preview-method none \
  --disable-all-custom-nodes --whitelist-custom-nodes ComfyUI-GGUF-Qwen21-XPU ComfyUI-OmniXPU
