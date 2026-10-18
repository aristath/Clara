#!/usr/bin/env bash
# Install the isolated CPU runtime and pinned model; does not restart Clara.
set -euo pipefail
compaction_root="${CLARA_COMPACTION_ROOT:-$HOME/.local/share/clara-compaction}"
python3 -m venv "$compaction_root/.venv"
"$compaction_root/.venv/bin/pip" install --index-url https://download.pytorch.org/whl/cpu 'torch==2.9.1+cpu'
"$compaction_root/.venv/bin/pip" install 'llmlingua==0.2.2' 'transformers==4.57.6' 'accelerate==1.12.0' 'sentencepiece==0.2.1'
"$compaction_root/.venv/bin/python" - "$compaction_root" <<'PY'
import json
from pathlib import Path
import sys
import os
from huggingface_hub import snapshot_download
root = Path(sys.argv[1])
repo = "microsoft/llmlingua-2-xlm-roberta-large-meetingbank"
revision = "ebaba9b0e874dadd3003ffcff828e4397e568089"
snapshot_download(repo, revision=revision, local_dir=root / "model",
                  allow_patterns=["*.json", "*.safetensors", "*.model", "*.txt", "*.bpe"])
# LLMLingua checks the model path for its tokenizer family.
# Preserve the upstream model name in a local link used by the worker.
named = root / repo.split("/")[1]
if not named.exists():
    named.symlink_to("model", target_is_directory=True)
(root / "manifest.json").write_text(json.dumps({"repo": repo, "revision": revision}) + "\n")
# LLMLingua uses this encoding for accounting even though inference is fully local.
os.environ["TIKTOKEN_CACHE_DIR"] = str(root / "tiktoken")
import tiktoken
tiktoken.get_encoding("cl100k_base")
PY
