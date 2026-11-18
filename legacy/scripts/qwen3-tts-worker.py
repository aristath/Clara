#!/usr/bin/env python3
"""Short-lived CPU reference encoder for reusable, non-executable clone prompts."""

import json
import os
import signal
import sys
import threading

protocol = os.fdopen(os.dup(sys.stdout.fileno()), "w", buffering=1)
os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
sys.stdout = sys.stderr


def main():
    if "--parent" in sys.argv:
        from ctypes import CDLL

        parent = int(sys.argv[sys.argv.index("--parent") + 1])
        if CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent:
            raise RuntimeError("Speech gateway exited before its worker initialized")
    from qwen_speech.contract import SpeechInput
    from qwen_speech.runtime import generate

    cancelled = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: cancelled.set())
    payload = json.loads(sys.stdin.buffer.read(20 * 1024 * 1024))
    if payload.pop("_operation", None) != "clone_prompt":
        raise ValueError("This worker only extracts CPU clone prompts")
    result = generate(SpeechInput.model_validate(payload), cancelled, True)
    protocol.write(json.dumps(result) + "\n")
    protocol.flush()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        protocol.write(json.dumps({"error": str(error)}) + "\n")
        protocol.flush()
        sys.exit(1)
