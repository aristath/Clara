"""Incremental decoder tests without loading a GPU/model."""

import ast
import asyncio
import math
import re
import threading
import unittest
from contextlib import nullcontext, suppress
from contextvars import copy_context
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

source = ast.parse((Path(__file__).resolve().parents[1] / "qwen3-asr-stream-server.py").read_text())
selected = [
    node
    for node in source.body
    if (
        isinstance(node, ast.ClassDef)
        and node.name
        in {"Incremental", "Options", "Recorded", "CpuEngine", "LanguageHeaderConstraint"}
    )
    or (isinstance(node, ast.AsyncFunctionDef) and node.name == "native_call")
    or (
        isinstance(node, ast.Assign)
        and any(isinstance(x, ast.Name) and x.id == "TEMPLATE" for x in node.targets)
    )
]
context = {
    "CONFIG": {
        "maxNewTokens": 8192,
        "limits": {
            "maxAudioBytes": 1073741824,
            "maxRequestBytes": 4194304,
            "metadataTimeoutSeconds": 120,
            "streamIdleTimeoutSeconds": 600,
            "maxPendingAudioBytes": 67108864,
        },
    },
    "MODEL_CONTEXT_LENGTH": 65536,
    "torch": SimpleNamespace(inference_mode=nullcontext, bfloat16=None, full_like=np.full_like),
    "np": np,
    "BaseModel": BaseModel,
    "ConfigDict": ConfigDict,
    "Field": Field,
    "math": math,
    "re": re,
    "LANGUAGES": ["English", "Greek"],
    "asyncio": asyncio,
    "suppress": suppress,
    "copy_context": copy_context,
    "partial": partial,
    "MODEL_NAME": "Qwen3-ASR-0.6B",
}
exec(compile(ast.Module(body=selected, type_ignores=[]), "decoder", "exec"), context)
Incremental = context["Incremental"]


class LanguageHeaderTests(unittest.TestCase):
    def setUp(self):
        # Shared prefix and multi-token names exercise the branching header.
        self.tokenizer = SimpleNamespace(encode=lambda text, **kwargs: [ord(x) for x in text])

    def constraint(self, prefix=""):
        return context["LanguageHeaderConstraint"](
            self.tokenizer, ["English", "Greek"], [0, 1], 2, prefix
        )

    def scores(self, constraint, generated=""):
        ids = np.array([[10, 11, *map(ord, generated)]])
        return constraint(ids, np.zeros((1, 512)))[0]

    def test_only_configured_languages_or_no_speech_can_be_selected(self):
        constraint = self.constraint()
        scores = self.scores(constraint, "language ")
        self.assertEqual(set(np.flatnonzero(np.isfinite(scores))), {ord("E"), ord("G"), ord("N")})
        for rejected in ["Korean", "Chinese", "Turkish"]:
            self.assertEqual(scores[ord(rejected[0])], -np.inf)
        for header in ["language English<asr_text>", "language Greek<asr_text>"]:
            constraint = self.constraint()
            for size in range(len(header)):
                self.assertTrue(
                    np.isfinite(self.scores(constraint, header[:size])[ord(header[size])])
                )

    def test_all_vocabulary_is_available_after_either_header_or_explicit_language(self):
        for language in ["English", "Greek"]:
            header = f"language {language}<asr_text>"
            for prefix, generated in [("", header), (header, ""), (header[:10], header[10:])]:
                constraint = self.constraint(prefix)
                self.assertTrue(np.isfinite(self.scores(constraint, generated)).all())
                self.assertTrue(constraint.released)
                self.assertTrue(np.isfinite(self.scores(constraint, generated + " words")).all())

    def test_silence_can_end_immediately_or_use_no_speech_header(self):
        self.assertTrue(np.isfinite(self.scores(self.constraint())[:2]).all())
        scores = self.scores(self.constraint(), "language None<asr_text>")
        self.assertEqual(set(np.flatnonzero(np.isfinite(scores))), {0, 1})

    def test_invalid_header_is_not_silently_allowed(self):
        with self.assertRaisesRegex(ValueError, "language header"):
            self.scores(self.constraint(), "language Korean")


class NativeCancellationTests(unittest.IsolatedAsyncioTestCase):
    async def test_repeated_cancellation_cannot_release_live_native_work(self):
        entered, finished = threading.Event(), threading.Event()
        completed = []

        def work():
            entered.set()
            finished.wait(2)
            completed.append(True)

        task = asyncio.create_task(context["native_call"](work))
        try:
            await asyncio.wait_for(asyncio.to_thread(entered.wait, 1), 2)
            task.cancel()
            await asyncio.sleep(0.01)
            task.cancel()
            await asyncio.sleep(0.01)
            self.assertFalse(task.done(), "Native GPU work is still running")
        finally:
            finished.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual(completed, [True])

    async def test_cancellation_joins_native_work_before_releasing_admission(self):
        entered, finished = threading.Event(), threading.Event()
        completed = []

        def work():
            entered.set()
            finished.wait(2)
            completed.append(True)

        task = asyncio.create_task(context["native_call"](work))
        try:
            await asyncio.wait_for(asyncio.to_thread(entered.wait, 1), 2)
            task.cancel()
            await asyncio.sleep(0.01)
            self.assertFalse(task.done())
        finally:
            finished.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(completed, [True])


class Model:
    def __init__(self):
        self.calls = []
        self.result = "language English<asr_text>Hello Clara."
        self.reason = "stop"

    def get_tokenizer(self):
        return SimpleNamespace(
            encode=lambda value: list(value), decode=lambda tokens: "".join(tokens)
        )

    def decode(self, prompt, samples, budget):
        self.calls.append((prompt, samples, budget))
        if self.reason == "length":
            raise ValueError("Recognition generation/context budget exhausted")
        return self.result


class IncrementalTests(unittest.TestCase):
    def state(self):
        model = Model()
        opts = SimpleNamespace(context="", language=None, max_new_tokens=1024)
        return Incremental(opts, model), model

    def test_recorded_audio_keeps_documented_budget_when_routed_directly(self):
        options, recorded = context["Options"](), context["Recorded"](audio="YQ==")
        self.assertEqual(options.max_new_tokens, 8192)
        self.assertEqual(recorded.max_new_tokens, 8192)
        self.assertIsNone(recorded.language, "Both paths must auto-detect English and Greek")

    def test_partial_is_revisable_and_final_flushes_short_tail(self):
        state, model = self.state()
        first = state.decode(np.ones(16000, dtype=np.float32))
        model.result = "language English<asr_text>Hello Clara, tell me the time."
        final = state.decode(np.ones(8000, dtype=np.float32), True)
        self.assertEqual(first["type"], "partial")
        self.assertEqual(final["text"], "Hello Clara, tell me the time.")
        self.assertEqual(final["durationMs"], 1500)
        self.assertEqual(len(model.calls[-1][1]), 24000)

    def test_final_reconsiders_an_english_preview_instead_of_prefilling_its_header(self):
        state, model = self.state()
        model.result = "language English<asr_text>A long mistaken opening guess in English."
        for _ in range(3):
            state.decode(np.ones(16000, dtype=np.float32))
        self.assertIn("language English<asr_text>", model.calls[-1][0])
        model.result = "language Greek<asr_text>Καλημέρα Κλάρα, πώς είσαι σήμερα;"
        final = state.decode(np.zeros(0, dtype=np.float32), True)
        self.assertEqual(model.calls[-1][0], context["TEMPLATE"].format(context=""))
        self.assertEqual(len(model.calls[-1][1]), 48000)
        self.assertEqual(final["language"], "Greek")
        self.assertEqual(final["text"], "Καλημέρα Κλάρα, πώς είσαι σήμερα;")

    def test_completed_window_reconsiders_language_before_committing_text(self):
        state, model = self.state()
        model.result = "language English<asr_text>A long mistaken opening guess in English."
        for _ in range(3):
            state.decode(np.ones(16000, dtype=np.float32))
        model.result = "language Greek<asr_text>Αυτή είναι η σωστή αρχή."
        state.decode(np.ones(12 * 16000, dtype=np.float32))
        self.assertEqual(model.calls[-1][0], context["TEMPLATE"].format(context=""))
        self.assertEqual(state.completed, ["Αυτή είναι η σωστή αρχή."])
        model.result = "language Greek<asr_text>Έπειτα η συνέχεια."
        final = state.decode(np.ones(16000, dtype=np.float32), True)
        self.assertEqual(final["text"], "Αυτή είναι η σωστή αρχή. Έπειτα η συνέχεια.")

    def test_final_reassessment_keeps_an_explicit_language_choice(self):
        state, model = self.state()
        state.options.language = "greek"
        model.result = "Πρόχειρη αρχική υπόθεση."
        for _ in range(3):
            state.decode(np.ones(16000, dtype=np.float32))
        model.result = "Καλημέρα Κλάρα."
        final = state.decode(np.zeros(0, dtype=np.float32), True)
        self.assertEqual(
            model.calls[-1][0], context["TEMPLATE"].format(context="") + "language Greek<asr_text>"
        )
        self.assertEqual(final["text"], "Καλημέρα Κλάρα.")

    def test_exact_segment_boundary_finishes_without_decoding_empty_audio(self):
        state, model = self.state()
        state.decode(np.ones(15 * 16000, dtype=np.float32))
        result = state.decode(np.zeros(0, dtype=np.float32), True)
        self.assertEqual(result["text"], "Hello Clara.")
        self.assertEqual(result["durationMs"], 15000)
        self.assertEqual(len(model.calls), 1)

    def test_generation_budget_exhaustion_is_explicit_failure(self):
        state, model = self.state()
        model.reason = "length"
        with self.assertRaisesRegex(ValueError, "budget exhausted"):
            state.decode(np.ones(16000, dtype=np.float32))

    def test_digital_silence_returns_no_speech_without_hallucinating(self):
        state, model = self.state()
        event = state.decode(np.zeros(15 * 16000, dtype=np.float32))
        final = state.decode(np.zeros(16000, dtype=np.float32), True)
        self.assertEqual(event["text"], "")
        self.assertEqual(final["durationMs"], 16000)
        self.assertEqual(model.calls, [])

    def test_model_no_speech_header_returns_empty_transcript_and_unknown_language(self):
        state, model = self.state()
        model.result = "language None<asr_text>"
        event = state.decode(np.ones(16000, dtype=np.float32), True)
        self.assertEqual(event["text"], "")
        self.assertIsNone(event["language"])

    def test_both_language_headers_preserve_mixed_language_words(self):
        for language in ["English", "Greek"]:
            state, model = self.state()
            model.result = f"language {language}<asr_text>Clara, καλημέρα. Let's go."
            event = state.decode(np.ones(16000, dtype=np.float32), True)
            self.assertEqual(event["text"], "Clara, καλημέρα. Let's go.")
            self.assertEqual(event["language"], language)

    def test_explicit_languages_outside_configured_list_are_rejected(self):
        for language in ["English", "greek"]:
            self.assertEqual(context["Options"](language=language).checked().language, language)
        for language in ["Korean", "Chinese", "Turkish"]:
            with self.assertRaisesRegex(ValueError, "Unsupported recognition language"):
                context["Options"](language=language).checked()

    def test_context_and_token_requests_above_old_caps_reach_the_engine(self):
        state, model = self.state()
        state.options.context = "x" * 10000
        state.options.max_new_tokens = 16000
        state.decode(np.ones(16000, dtype=np.float32))
        self.assertIn(state.options.context, model.calls[0][0])
        self.assertEqual(model.calls[0][2], 16000)

    def test_segment_reset_preserves_all_completed_text_and_duration(self):
        state, model = self.state()
        state.decode(np.ones(15 * 16000, dtype=np.float32))
        model.result = "language English<asr_text>What happens next?"
        final = state.decode(np.ones(16000, dtype=np.float32), True)
        self.assertEqual(final["text"], "Hello Clara. What happens next?")
        self.assertEqual(final["durationMs"], 16000)
        self.assertEqual(len(model.calls[-1][1]), 16000)


class StreamingCpuTests(unittest.IsolatedAsyncioTestCase):
    async def test_cpu_decode_coalesces_frames_without_blocking_capture_or_losing_audio(self):
        entered, release = threading.Event(), threading.Event()
        model = Model()
        original = model.decode

        def slow_decode(*args):
            entered.set()
            release.wait(2)
            return original(*args)

        model.decode = slow_decode
        messages = asyncio.Queue()
        received, sent = [], []
        admission = threading.Lock()

        class Socket:
            async def accept(self):
                pass

            async def close(self, **kwargs):
                pass

            async def receive_text(self):
                return "{}"

            async def receive(self):
                value = {"type": "websocket.receive", **await messages.get()}
                received.append(value)
                return value

            async def send_json(self, value):
                sent.append(value)

        class Options:
            @staticmethod
            def model_validate_json(value):
                options = SimpleNamespace(
                    context="", language=None, max_new_tokens=128, chunk_seconds=1.0
                )
                options.checked = lambda: options
                return options

        scope = {
            **context,
            "engine": model,
            "operation": admission,
            "Options": Options,
            "WebSocket": Socket,
            "WebSocketDisconnect": RuntimeError,
            "app": SimpleNamespace(websocket=lambda path: lambda fn: fn),
        }
        function = next(
            node
            for node in source.body
            if isinstance(node, ast.AsyncFunctionDef) and node.name == "stream"
        )
        exec(compile(ast.Module(body=[function], type_ignores=[]), "stream", "exec"), scope)
        task = asyncio.create_task(scope["stream"](Socket()))
        try:
            await messages.put({"bytes": np.ones(16000, dtype="<i2").tobytes()})
            await asyncio.wait_for(asyncio.to_thread(entered.wait, 1), 2)
            # Capture must continue accepting frames while inference is blocked.
            for _ in range(3):
                await messages.put({"bytes": np.ones(16000, dtype="<i2").tobytes()})
            await messages.put({"text": '{"type":"finish"}'})
            for _ in range(100):
                if len(received) == 5:
                    break
                await asyncio.sleep(0.001)
            self.assertEqual(len(received), 5)
            self.assertTrue(admission.locked())
        finally:
            release.set()
            await asyncio.wait_for(task, 2)
        self.assertFalse(admission.locked())
        self.assertEqual(len(model.calls), 2)
        self.assertEqual(len(model.calls[-1][1]), 4 * 16000)
        self.assertEqual(sent[-1]["type"], "final")
        self.assertEqual(sent[-1]["durationMs"], 4000)
        self.assertEqual(sent[-1]["model"], "Qwen3-ASR-0.6B")


class ContextBudgetTests(unittest.TestCase):
    def test_actual_processor_tokens_and_model_capacity_determine_budget(self):
        calls = []

        class Inputs(dict):
            def to(self, *args):
                return self

        class Processor:
            input_tokens = 60000
            tokenizer = SimpleNamespace(encode=lambda text, **kwargs: list(text))

            def __call__(self, **kwargs):
                return Inputs(input_ids=np.zeros((1, self.input_tokens), dtype=np.int64))

            def batch_decode(self, tokens, **kwargs):
                return ["recognized"]

        processor = Processor()

        def generate(**kwargs):
            calls.append(kwargs["max_new_tokens"])
            return SimpleNamespace(sequences=np.zeros((1, processor.input_tokens + 1)))

        engine = context["CpuEngine"].__new__(context["CpuEngine"])
        engine.asr = SimpleNamespace(
            processor=processor,
            model=SimpleNamespace(
                generate=generate, generation_config=SimpleNamespace(eos_token_id=0)
            ),
        )
        self.assertEqual(
            engine.decode(context["TEMPLATE"].format(context=""), np.ones(16000), 16000),
            "recognized",
        )
        self.assertEqual(calls, [5536])
        processor.input_tokens = 65536
        with self.assertRaisesRegex(ValueError, "exceeds the model context"):
            engine.decode("prompt", np.ones(16000), 16000)
        self.assertEqual(calls, [5536])


if __name__ == "__main__":
    unittest.main()
