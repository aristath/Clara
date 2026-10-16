"""Explicit live B60 qualification; generates real clips, never run by the unit suite."""

import base64
import fcntl
import hashlib
import io
import json
import os
import time
import wave
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf
import torch
import torchaudio

root = Path.home() / "higgs-tts-b60"
base = os.environ.get("HIGGS_BASE_URL", "http://127.0.0.1:8893")
text = "The meeting starts at three o'clock. I will see you there."
results = []
with httpx.Client(timeout=180, trust_env=False) as client:
    info = client.get(base + "/v1/higgs/info")
    info.raise_for_status()
    info = info.json()
    assert len(info["emotions"]) == 21 and len(info["sound_effects"]) == 9
    cases = [
        ("natural", {}),
        ("affection", {"emotion": "affection", "prosody": ["expressive_high"]}),
        ("anger", {"emotion": "anger", "style": "shouting"}),
        ("whisper", {"style": "whispering"}),
        (
            "custom",
            {
                "reference_audio": base64.b64encode(
                    (root / "female-reference.wav").read_bytes()
                ).decode(),
                "reference_text": info["models"]["default_reference"]["transcript"],
            },
        ),
        ("unconditioned", {"use_default_reference": False}),
        (
            "inline",
            {
                "input": (
                    "Well <|prosody:pause|> that was funny. "
                    "<|sfx:laughter|>Haha, I wasn't expecting that."
                ),
                "emotion": "amusement",
            },
        ),
        ("partial", {"max_new_tokens": 32}),
    ]
    for name, options in cases:
        started = time.monotonic()
        response = client.post(
            base + "/v1/audio/speech",
            json={"input": text, "seed": 42, "max_new_tokens": 512, **options},
        )
        response.raise_for_status()
        meta = json.loads(response.headers["x-tts-metadata"])
        assert meta["device"] == "xpu:0" and "B60" in meta["gpu"]
        (root / f"verified-{name}.wav").write_bytes(response.content)
        with wave.open(io.BytesIO(response.content)) as audio:
            assert (
                audio.getframerate() == 24000
                and audio.getnchannels() == 1
                and audio.getnframes() > 0
            )
        pcm = np.frombuffer(response.content[44:], dtype=np.int16).astype(float)
        record = {
            "case": name,
            **meta,
            "sha256": hashlib.sha256(response.content).hexdigest(),
            "rms": float(np.sqrt(np.mean(pcm**2))),
        }
        if name == "partial":
            assert meta["finish_reason"] == "length"
        else:
            samples, rate = sf.read(io.BytesIO(response.content), dtype="float32")
            samples = torchaudio.functional.resample(torch.from_numpy(samples), rate, 16000).numpy()
            converted = io.BytesIO()
            sf.write(converted, samples, 16000, format="WAV")
            asr = client.post(
                "http://127.0.0.1:8894/v1/audio/transcriptions",
                json={
                    "audio": base64.b64encode(converted.getvalue()).decode(),
                    "language": "English",
                    "max_new_tokens": 256,
                },
            )
            asr.raise_for_status()
            record["transcription"] = asr.json()
            assert record["transcription"]["transcriptionStatus"] == "complete", record
            if name != "inline":
                assert (
                    "meeting" in record["transcription"]["transcript"].lower()
                    and "three" in record["transcription"]["transcript"].lower()
                ), record
        health = client.get(base + "/health").json()
        assert (
            not health["busy"]
            and health["allocated_bytes"] == 0
            and health["speech_worker_pid"] is None
        ), health
        results.append(record)
        print(json.dumps(record), flush=True)
    # HTTP rejection occurs before model loading; the service remains idle.
    for invalid in [{"emotion": "invented"}, {"reference_codes": [[1] * 7]}, {"temperature": -1}]:
        response = client.post(base + "/v1/audio/speech", json={"input": "hello", **invalid})
        assert response.status_code == 422, (invalid, response.text)
    # Disconnect during native work. Stop and free VRAM plus the cross-process lock.
    try:
        client.post(
            base + "/v1/audio/speech",
            json={"input": "This is a cancellation test. " * 30, "max_new_tokens": 2048},
            timeout=0.5,
        )
    except httpx.ReadTimeout:
        pass
    else:
        raise RuntimeError("Cancellation test unexpectedly completed")
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        health = client.get(base + "/health").json()
        if not health["busy"] and health["allocated_bytes"] == 0:
            break
        time.sleep(0.25)
    else:
        raise RuntimeError(f"GPU failed to release after cancellation: {health}")
    with (Path.home() / "qwen3-tts-b60/gpu.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    assert client.get("http://127.0.0.1:8894/health").status_code == 200
    assert client.get("http://127.0.0.1:1234/sdcpp/v1/capabilities").status_code == 200
    (root / "live-qualification.json").write_text(
        json.dumps(
            {
                "results": results,
                "cancelled_and_released": True,
                "asr_and_image_metadata_healthy": True,
            },
            indent=2,
        )
    )
    print("QUALIFIED", flush=True)
