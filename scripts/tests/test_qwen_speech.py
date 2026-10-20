"""Qwen request contracts and cancellation at the actual decoder boundary."""

import base64
import io
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import soundfile as sf
import torch
from fastapi import HTTPException
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from qwen_speech.contract import ClonePrompt, SpeechInput, effective_instruction, validate_input
from qwen_speech.runtime import Cancelled, generation_guard


class QwenSpeechTests(unittest.TestCase):
    def test_default_is_vivian_custom_voice_in_english(self):
        data = SpeechInput(input="Hello")
        validate_input(data)
        self.assertEqual((data.mode, data.voice, data.language), ("custom", "Vivian", "English"))

    def test_design_separates_identity_and_delivery(self):
        data = SpeechInput(input="Hello", mode="design", instructions="Whisper with amusement.")
        validate_input(data)
        self.assertEqual(data.mode, "design")
        self.assertEqual(data.language, "English")
        self.assertIn("native British English accent", effective_instruction(data))
        self.assertTrue(effective_instruction(data).endswith("Whisper with amusement."))

    def test_rejects_invalid_mode_combinations_before_loading(self):
        cases = [
            {"mode": "custom", "voice": "invented"},
            {"mode": "custom", "voice_description": "British"},
            {"mode": "design", "voice": "Sohee"},
            {"mode": "clone", "instructions": "Whisper"},
            {"mode": "clone"},
            {"reference_text": "Unexpected reference"},
            {"x_vector_only_mode": False},
            {"language": "Greek"},
            {"input": "<|sfx:laughter|>Haha"},
            {"input": " "},
        ]
        for case in cases:
            with self.subTest(case=case), self.assertRaises(HTTPException):
                validate_input(SpeechInput(**{"input": "Hello", **case}))
        for case in [
            {"seed": -1},
            {"temperature": 0},
            {"max_new_tokens": 8193},
            {"emotion": "happy"},
            {"input": "x" * 2001},
        ]:
            with self.subTest(case=case), self.assertRaises(ValidationError):
                SpeechInput(**{"input": "Hello", **case})

    def test_reference_and_json_prompt_are_validated_without_executable_payloads(self):
        output = io.BytesIO()
        sf.write(output, np.ones(24000, dtype=np.float32) * 0.01, 24000, format="WAV")
        data = SpeechInput(
            input="New words",
            mode="clone",
            reference_audio=base64.b64encode(output.getvalue()).decode(),
            reference_text="Exact reference",
        )
        samples, rate = validate_input(data)
        self.assertEqual((len(samples), rate), (24000, 24000))
        prompt = ClonePrompt(
            format="clara-qwen3-tts-clone-v1",
            speaker_embedding=[0.1] * 2048,
            ref_code=[[1] * 16],
            x_vector_only_mode=False,
            ref_text="Exact",
        )
        restored = ClonePrompt.model_validate_json(prompt.model_dump_json())
        validate_input(SpeechInput(input="Again", mode="clone", voice_clone_prompt=restored))
        with self.assertRaises(HTTPException):
            validate_input(
                SpeechInput(
                    input="Again",
                    mode="clone",
                    voice_clone_prompt=restored,
                    reference_text="Conflicting",
                )
            )
        with self.assertRaises(ValidationError):
            ClonePrompt.model_validate({**prompt.model_dump(), "ref_code": [[2048] * 16]})

    def test_actual_decoder_receives_cancellation_and_reports_eos_or_length(self):
        calls = []

        def decoder(**kwargs):
            calls.append(kwargs)
            return SimpleNamespace(sequences=torch.tensor([[1, 2, 2150]]))

        talker = SimpleNamespace(generate=decoder)
        model = SimpleNamespace(
            model=SimpleNamespace(
                talker=talker,
                config=SimpleNamespace(talker_config=SimpleNamespace(codec_eos_token_id=2150)),
            )
        )
        event = threading.Event()
        stop = Cancelled(event, time.monotonic() + 20)
        captured = {}
        with generation_guard(model, stop, captured):
            talker.generate(max_new_tokens=3, temperature=0.7, top_k=20)
            self.assertFalse(calls[0]["stopping_criteria"](torch.zeros((1, 1)), None).item())
            event.set()
            self.assertTrue(calls[0]["stopping_criteria"](torch.zeros((1, 1)), None).item())
        self.assertIs(talker.generate, decoder)
        self.assertEqual(captured["finish_reason"], "stop")
        self.assertEqual(captured["generated_steps"], 3)
        self.assertEqual(captured["generation_options"]["temperature"], 0.7)
        talker.generate = lambda **kwargs: SimpleNamespace(sequences=torch.tensor([[1, 2, 3]]))
        with generation_guard(model, stop, captured):
            talker.generate(max_new_tokens=3)
        self.assertEqual(captured["finish_reason"], "length")


if __name__ == "__main__":
    unittest.main()
