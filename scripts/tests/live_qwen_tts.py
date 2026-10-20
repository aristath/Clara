#!/usr/bin/env python3
"""Explicit live qualification through Clara's router-backed speech gateway."""

import base64
import json
import os
from pathlib import Path

import httpx


def main():
    base = os.environ.get("TTS_BASE_URL", "http://127.0.0.1:8893")
    output = Path(os.environ.get("QWEN_TTS_CHECK_OUTPUT", "qwen-tts-qualification"))
    output.mkdir(parents=True, exist_ok=True)
    with httpx.Client(base_url=base, timeout=900) as client:
        info = client.get("/v1/voices").raise_for_status().json()
        assert (
            info["device"] == "cuda:0"
            and info["default_mode"] == "custom"
            and info["default_voice"] == "Vivian"
        )

        def generate(name, **data):
            response = client.post("/v1/audio/speech", json={"seed": 42, **data})
            response.raise_for_status()
            metadata = json.loads(response.headers["x-tts-metadata"])
            assert metadata["device"] == "cuda:0" and "3090" in metadata["gpu"]
            assert response.content[:4] == b"RIFF"
            (output / f"{name}.wav").write_bytes(response.content)
            (output / f"{name}.json").write_text(json.dumps(metadata, indent=2) + "\n")
            print(name, json.dumps(metadata), flush=True)
            return response.content, metadata

        reference, _ = generate(
            "natural", input="Hello. I am Clara. It is lovely to hear from you again."
        )
        generate("design", input="A voice designed for this line.", mode="design")
        generate(
            "directed",
            input="Oh, you found it. I had almost given up looking.",
            instructions="Whisper softly, with restrained amusement and relief.",
        )
        generate(
            "custom", input="Welcome back.", mode="custom", voice="Ryan", instructions="Warmly."
        )
        fields = {
            "reference_audio": base64.b64encode(reference).decode(),
            "reference_text": "Hello. I am Clara. It is lovely to hear from you again.",
        }
        generate("clone", input="A new sentence in this voice.", mode="clone", **fields)
        response = client.post("/v1/voice-clone-prompt", json=fields).raise_for_status()
        prompt = response.json()
        assert prompt["format"] == "clara-qwen3-tts-clone-v1"
        generate(
            "reused",
            input="Another sentence with the saved voice.",
            mode="clone",
            voice_clone_prompt=prompt,
        )
        _, details = generate(
            "budget",
            input="This deliberately long sentence should hit its tiny budget.",
            max_new_tokens=8,
        )
        assert details["finish_reason"] == "length"
        print(
            "Passed modes, prompt reuse and truncation. "
            "Listen to the saved WAVs to assess voice and delivery."
        )


if __name__ == "__main__":
    main()
