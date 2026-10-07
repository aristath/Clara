#!/usr/bin/env bash
# Run on clara.local. Does not restart services or change GPU drivers.
set -euo pipefail
voice_root="$HOME/clara-wakeword"
image='docker.io/vllm/vllm-openai-xpu@sha256:0229393589110073085ffb558d3da4ce1114b93e985019a8811433b5fc793bac'
test -f "$HOME/qwen3-asr-b60/model/config.json"
mkdir -p "$voice_root" "$HOME/qwen3-asr-stream/cache"
podman pull "$image"
podman start clara >/dev/null
podman exec --user "$USER" --env "HOME=$HOME" clara uv venv --allow-existing --python 3.12 "$voice_root/.venv"
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$voice_root/.venv/bin/python" \
  numpy==2.5.3 sentencepiece==0.2.2 sherpa-onnx==1.13.8 sherpa-onnx-core==1.13.8
podman exec --user "$USER" --env "HOME=$HOME" clara uv pip install --python "$HOME/qwen3-tts-b60/.venv/bin/python" websockets==15.0.1
if [[ ! -f "$voice_root/kws.tar.bz2" ]]; then
  curl --fail --location --output "$voice_root/kws.tar.bz2" \
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2'
fi
if [[ ! -f "$voice_root/silero_vad.onnx" ]]; then
  curl --fail --location --output "$voice_root/silero_vad.onnx" \
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx'
fi
printf '%s  %s\n' \
  f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a "$voice_root/kws.tar.bz2" \
  9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6 "$voice_root/silero_vad.onnx" | sha256sum --check
tar -xjf "$voice_root/kws.tar.bz2" -C "$voice_root"
printf 'Streaming ASR and CPU detector dependencies ready. Install the service units, then activate while B60 is idle.\n'
