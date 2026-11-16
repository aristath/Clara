#!/usr/bin/env python3
"""One private ASR request. Process exit releases all ASR weights before GPU unlock."""

import base64
import ctypes
import io
import json
import os
import signal
import sys
import time
from pathlib import Path

from clara_config import CONFIG

# Arm this before importing Torch: a crashed/restarted gateway must never leave
# an orphaned decoder occupying the shared GPU. Linux kills us with the parent.
if __name__ == "__main__":
    expected_parent = int(os.environ.get("CLARA_ASR_PARENT_PID", os.getppid()))
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        raise SystemExit("Cannot arm parent-death signal")
    if os.getppid() != expected_parent:
        raise SystemExit("ASR gateway parent already exited")

import numpy as np
import soundfile as sf
import torch
from qwen_asr import Qwen3ASRModel


def transcribe(data):
    started = time.monotonic()
    torch.set_num_threads(4)
    if not torch.xpu.is_available() or torch.xpu.device_count() != 1:
        raise RuntimeError("Expected exactly one Intel XPU; CPU fallback is disabled")
    gpu = torch.xpu.get_device_name(0)
    if "Pro B60" not in gpu:
        raise RuntimeError(f"Expected Intel Arc Pro B60, found {gpu}")
    samples, rate = sf.read(
        io.BytesIO(base64.b64decode(data["audio"], validate=True)), dtype="float32"
    )
    if rate != 16000 or samples.ndim != 1 or not np.isfinite(samples).all():
        raise ValueError("ASR requires finite, mono 16 kHz WAV samples")
    duration = len(samples) / rate
    if not 0 < duration <= 1800:
        raise ValueError("ASR audio must be at most 30 minutes")
    root = Path(CONFIG["recognition"]["root"]).expanduser()
    current = Qwen3ASRModel.from_pretrained(
        str(root / "model"),
        device_map="xpu:0",
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
        local_files_only=True,
        max_inference_batch_size=1,
        max_new_tokens=data["max_new_tokens"],
    )
    if any(p.device.type != "xpu" for p in current.model.parameters()):
        raise RuntimeError("Qwen3-ASR did not load entirely on the B60")
    original = current.model.generate

    def generate(*args, **kwargs):
        result = original(*args, **kwargs)
        if result.sequences.shape[1] - kwargs["input_ids"].shape[1] >= data["max_new_tokens"]:
            raise RuntimeError("ASR token budget exhausted; increase max_new_tokens")
        return result

    current.model.generate = generate
    segments, languages = [], []
    # Bound encoder memory independently of recording length. These are chunk
    # boundaries, not word-level forced-alignment timestamps.
    for start in range(0, len(samples), 30 * rate):
        chunk = samples[start : start + 30 * rate]
        if np.max(np.abs(chunk)) < 0.00001:
            continue
        result = current.transcribe(
            audio=(chunk, rate),
            language=data.get("language"),
            context=data.get("context", ""),
        )[0]
        text = result.text.strip()
        if text:
            languages.append(result.language)
            segments.append(
                {
                    "startMs": round(start / rate * 1000),
                    "endMs": round((start + len(chunk)) / rate * 1000),
                    "text": text,
                }
            )
    torch.xpu.synchronize()
    text = " ".join(segment["text"] for segment in segments)
    if len(text) > 250_000:
        raise RuntimeError("ASR transcript exceeds the output limit")
    return {
        "transcript": text,
        "language": max(set(languages), key=languages.count) if languages else None,
        "durationMs": round(duration * 1000),
        "transcriptionModel": "Qwen3-ASR-1.7B",
        "transcriptionStatus": "complete" if text else "no_speech",
        "segments": segments,
        "device": "xpu:0",
        "seconds": round(time.monotonic() - started, 3),
        "peak_bytes": torch.xpu.max_memory_allocated(),
    }


if __name__ == "__main__":
    print(json.dumps(transcribe(json.load(sys.stdin))), flush=True)
