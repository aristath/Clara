#!/usr/bin/env python3
"""Explicit live qualification through Clara's CPU speech gateway."""

import base64
import io
import json
import sys
import wave
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from clara_config import CONFIG


def main():
    base = CONFIG["services"]["ttsBaseUrl"]
    output = Path(sys.argv[1] if len(sys.argv) > 1 else "qwen-tts-qualification")
    output.mkdir(parents=True, exist_ok=True)
    with httpx.Client(base_url=base, timeout=900) as client:
        info = client.get("/v1/voices").raise_for_status().json()
        assert (
            info["device"] == "cpu"
            and info["default_mode"] == "custom"
            and info["default_voice"] == "Vivian"
        )

        def generate(name, **data):
            pcm = bytearray()
            metadata = None
            with client.stream(
                "POST", "/v1/audio/speech/stream", json={"seed": 42, **data}
            ) as response:
                response.raise_for_status()
                for line in response.iter_lines():
                    event = json.loads(line)
                    if event["type"] == "audio":
                        pcm.extend(base64.b64decode(event["pcm"]))
                    elif event["type"] == "done":
                        metadata = event["metadata"]
                    else:
                        raise RuntimeError(event.get("error", "Speech failed"))
            assert metadata and metadata["device"] == "cpu" and pcm
            # Explicit listening qualification only; production never writes these files.
            output_audio = io.BytesIO()
            with wave.open(output_audio, "wb") as wav:
                wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
                wav.writeframes(pcm)
            audio = output_audio.getvalue()
            (output / f"{name}.wav").write_bytes(audio)
            (output / f"{name}.json").write_text(json.dumps(metadata, indent=2) + "\n")
            print(name, json.dumps(metadata), flush=True)
            return audio, metadata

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
