"""Incremental decoder tests without loading a GPU/model."""

import ast
import asyncio
import math
import re
import threading
import unittest
from contextlib import suppress
from contextvars import copy_context
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import numpy as np

source = ast.parse((Path(__file__).resolve().parents[1] / "qwen3-asr-stream-server.py").read_text())
selected = [
    node
    for node in source.body
    if (isinstance(node, ast.ClassDef) and node.name == "Incremental")
    or (isinstance(node, ast.AsyncFunctionDef) and node.name == "native_call")
    or (
        isinstance(node, ast.Assign)
        and any(isinstance(x, ast.Name) and x.id == "TEMPLATE" for x in node.targets)
    )
]
context = {
    "np": np,
    "math": math,
    "re": re,
    "LANGUAGES": ["English", "Greek"],
    "asyncio": asyncio,
    "suppress": suppress,
    "copy_context": copy_context,
    "partial": partial,
    "SamplingParams": lambda **values: values,
}
exec(compile(ast.Module(body=selected, type_ignores=[]), "decoder", "exec"), context)
Incremental = context["Incremental"]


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
            await asyncio.wait_for(asyncio.to_thread(entered.wait), 1)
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
            await asyncio.wait_for(asyncio.to_thread(entered.wait), 1)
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

    def generate(self, inputs, params, **kwargs):
        self.calls.append((inputs, params))
        return [
            SimpleNamespace(outputs=[SimpleNamespace(text=self.result, finish_reason=self.reason)])
        ]


class IncrementalTests(unittest.TestCase):
    def state(self):
        model = Model()
        opts = SimpleNamespace(context="", language=None, max_new_tokens=1024)
        return Incremental(opts, model), model

    def test_partial_is_revisable_and_final_flushes_short_tail(self):
        state, model = self.state()
        first = state.decode(np.ones(16000, dtype=np.float32))
        model.result = "language English<asr_text>Hello Clara, tell me the time."
        final = state.decode(np.ones(8000, dtype=np.float32), True)
        self.assertEqual(first["type"], "partial")
        self.assertEqual(final["text"], "Hello Clara, tell me the time.")
        self.assertEqual(final["durationMs"], 1500)
        self.assertEqual(len(model.calls[-1][0][0]["multi_modal_data"]["audio"][0]), 24000)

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

    def test_long_context_fails_before_inference(self):
        state, model = self.state()
        state.options.context = "x" * 2000
        with self.assertRaisesRegex(ValueError, "context is too long"):
            state.decode(np.ones(16000, dtype=np.float32))
        self.assertEqual(model.calls, [])

    def test_segment_reset_preserves_all_completed_text_and_duration(self):
        state, model = self.state()
        state.decode(np.ones(15 * 16000, dtype=np.float32))
        model.result = "language English<asr_text>What happens next?"
        final = state.decode(np.ones(16000, dtype=np.float32), True)
        self.assertEqual(final["text"], "Hello Clara. What happens next?")
        self.assertEqual(final["durationMs"], 16000)
        self.assertEqual(len(model.calls[-1][0][0]["multi_modal_data"]["audio"][0]), 16000)


if __name__ == "__main__":
    unittest.main()
