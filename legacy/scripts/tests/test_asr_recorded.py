"""Recorded ASR exercises the actual handler with local audio and a fake model."""

import ast
import base64
import io
import json
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import soundfile as sf
from pydantic import BaseModel, ConfigDict, Field

from scripts.tests.test_qwen3_asr_stream import Model, context


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        self.status_code, self.detail = status_code, detail
        super().__init__(detail)


class RecordedTests(unittest.IsolatedAsyncioTestCase):
    def handler(self, limits=None, model=None):
        scope = {
            **context,
            "base64": base64,
            "io": io,
            "time": time,
            "sf": sf,
            "HTTPException": HTTPException,
            "Request": object,
            "app": SimpleNamespace(post=lambda path: lambda fn: fn),
            "engine": model or Model(),
            "operation": threading.Lock(),
            "CONFIG": {
                "maxNewTokens": 8192,
                "limits": {**context["CONFIG"]["limits"], **(limits or {})},
            },
            "BaseModel": BaseModel,
            "ConfigDict": ConfigDict,
            "Field": Field,
        }
        source = ast.parse(
            (Path(__file__).resolve().parents[1] / "qwen3-asr-stream-server.py").read_text()
        )
        selected = [
            node
            for node in source.body
            if (isinstance(node, ast.ClassDef) and node.name in {"Options", "Recorded"})
            or (isinstance(node, ast.AsyncFunctionDef) and node.name == "transcribe")
        ]
        exec(compile(ast.Module(body=selected, type_ignores=[]), "recorded", "exec"), scope)
        return scope

    def request(self, payload, admission):
        class Request:
            async def stream(self):
                # The handler must reserve ASR before accepting a large upload.
                assert admission.locked()
                for start in range(0, len(payload), 65536):
                    yield payload[start : start + 65536]

            async def is_disconnected(self):
                return False

        return Request()

    async def test_long_audio_is_read_in_short_windows_under_one_reservation(self):
        audio = io.BytesIO()
        with sf.SoundFile(audio, mode="w", samplerate=16000, channels=1, format="FLAC") as output:
            silence = np.zeros(15 * 16000, dtype=np.float32)
            for _ in range(150):
                output.write(silence)
        payload = json.dumps({"audio": base64.b64encode(audio.getvalue()).decode()}).encode()
        scope = self.handler()
        reads = []

        class WindowedAudio(sf.SoundFile):
            def read(self, frames=-1, **kwargs):
                reads.append(frames)
                self_test.assertLessEqual(frames, 15 * 16000)
                self_test.assertGreater(frames, 0)
                return super().read(frames, **kwargs)

        self_test = self
        scope["sf"] = SimpleNamespace(SoundFile=WindowedAudio)
        result = await scope["transcribe"](self.request(payload, scope["operation"]))
        self.assertEqual(result["durationMs"], 2250000)
        self.assertEqual(result["transcriptionStatus"], "no_speech")
        self.assertEqual(len(reads), 150)
        self.assertFalse(scope["operation"].locked())

    async def test_excess_upload_is_rejected_and_releases_admission(self):
        scope = self.handler({"maxAudioBytes": 100, "maxRequestBytes": 100})
        with self.assertRaises(HTTPException) as caught:
            await scope["transcribe"](self.request(b"x" * 1000, scope["operation"]))
        self.assertEqual(caught.exception.status_code, 413)
        self.assertFalse(scope["operation"].locked())

    async def test_busy_service_does_not_buffer_a_second_upload(self):
        scope = self.handler()
        scope["operation"].acquire()
        with self.assertRaises(HTTPException) as caught:
            await scope["transcribe"](object())
        self.assertEqual(caught.exception.status_code, 409)
        self.assertTrue(scope["operation"].locked())
        scope["operation"].release()


if __name__ == "__main__":
    unittest.main()
