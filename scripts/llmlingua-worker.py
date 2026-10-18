"""Private JSON-lines CPU worker, owned and stopped by Clara Core. No network at runtime."""

import contextlib
import json
import os
import socket
import sys
from pathlib import Path


def main():
    # Only provisioning may fetch artifacts. Fail rather than attempting network access.
    def offline_socket(*args, **kwargs):
        raise RuntimeError("LLMLingua runtime is offline")

    socket.create_connection = offline_socket
    # Third-party progress output must never corrupt the response protocol.
    with contextlib.redirect_stdout(sys.stderr):
        import torch
        from llmlingua import PromptCompressor

        torch.set_num_threads(2)
        model = os.environ.get(
            "LLMLINGUA_MODEL",
            str(
                Path.home()
                / ".local/share/clara-compaction/llmlingua-2-xlm-roberta-large-meetingbank"
            ),
        )
        compressor = PromptCompressor(
            model_name=model,
            device_map="cpu",
            use_llmlingua2=True,
            model_config={"local_files_only": True, "trust_remote_code": False},
            llmlingua2_config={"max_batch_size": 1},
        )
    for line in sys.stdin:
        request = json.loads(line)
        try:
            with contextlib.redirect_stdout(sys.stderr):
                result = compressor.compress_prompt(
                    request["text"],
                    rate=0.5,
                    force_tokens=[
                        "\n",
                        ".",
                        "!",
                        "?",
                        "not",
                        "no",
                        "never",
                        "unless",
                        "don't",
                        "cannot",
                        "can't",
                        "δεν",
                        "μην",
                    ],
                    force_reserve_digit=True,
                    drop_consecutive=True,
                )
            response = {"id": request["id"], "text": result["compressed_prompt"]}
        except Exception:
            response = {"id": request["id"], "error": "compression failed"}
        print(json.dumps(response, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
