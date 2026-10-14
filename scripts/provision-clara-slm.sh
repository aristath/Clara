#!/usr/bin/env bash
# Run inside the clara toolbox. Does not restart services or load the model.
set -euo pipefail
slm_root="$HOME/clara-slm-b60"
slm_models="$HOME/models/qwen3.5-2b-mtp"
slm_file="Qwen3.5-2B-UD-Q8_K_XL.gguf"
slm_revision="e05864f8066d874d5f85aaff007ae57a2a7d1efe"
mkdir -p "$slm_root" "$slm_models"
if [[ ! -f "$slm_models/$slm_file" ]]; then
    curl --fail --location --retry 4 --continue-at - \
        --output "$slm_models/$slm_file.part" \
        "https://huggingface.co/unsloth/Qwen3.5-2B-MTP-GGUF/resolve/$slm_revision/$slm_file"
fi
python3 - "$slm_models" "$slm_file" "$slm_revision" <<'PY'
import hashlib
import json
from pathlib import Path
import sys

folder, name, revision = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
final = folder / name
path = final if final.exists() else folder / (name + ".part")
expected = "1eb01bfc3fbb04323e03fe6123d1d396f531474985b5d06e851ddf0522192f52"
assert path.stat().st_size == 2893114784, "Incorrect model size"
with path.open("rb") as stream:
    assert stream.read(4) == b"GGUF", "Invalid GGUF header"
    stream.seek(0)
    digest = hashlib.file_digest(stream, "sha256").hexdigest()
assert digest == expected, "Model SHA-256 does not match the pinned Hugging Face LFS object"
if path != final:
    path.rename(final)
manifest = {"repository": "unsloth/Qwen3.5-2B-MTP-GGUF", "revision": revision,
            "file": name, "bytes": final.stat().st_size, "sha256": digest}
(folder / "download-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(json.dumps(manifest))
PY
uv venv --python 3.12 --allow-existing "$slm_root/.venv"
uv pip install --python "$slm_root/.venv/bin/python" \
    'fastapi==0.115.12' 'uvicorn==0.34.2' 'httpx==0.28.1' 'jsonschema==4.23.0'
test -x "$HOME/llama.cpp-sycl/build-fast-b60/bin/llama-server"
echo 'Verified model and installed SLM service dependencies. No model was loaded.'
