import asyncio
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

import httpx
from pydantic import ValidationError

spec = importlib.util.spec_from_file_location(
    "clara_slm", Path(__file__).resolve().parents[1] / "clara-slm-service.py"
)
slm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(slm)


class ValidationTests(unittest.TestCase):
    def test_invalid_contracts(self):
        for value in (
            {"prompt": ""},
            {"prompt": "x", "max_tokens": True},
            {"prompt": "x", "max_tokens": 0},
            {"prompt": "x", "thinking": "true"},
            {"prompt": "x", "system_prompt": 42},
        ):
            with self.subTest(value=value), self.assertRaises(ValidationError):
                slm.Generate(**value)

    def test_partial_lock_acquisition_releases_every_handle(self):
        import fcntl

        with tempfile.TemporaryDirectory() as folder:
            paths = [Path(folder) / "tts.lock", Path(folder) / "video.lock"]
            with paths[1].open("a") as busy:
                fcntl.flock(busy, fcntl.LOCK_EX | fcntl.LOCK_NB)
                service = slm.Backend()
                with (
                    patch.object(slm, "GPU_LOCKS", paths),
                    self.assertRaises(slm.HTTPException) as error,
                ):
                    service.acquire_gpu()
                self.assertEqual(error.exception.status_code, 409)
                self.assertEqual(service.locks, [])
                with paths[0].open("a") as available:
                    fcntl.flock(available, fcntl.LOCK_EX | fcntl.LOCK_NB)


class GenerationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.backend = slm.Backend()
        self.backend.start = AsyncMock()
        self.backend.stop = AsyncMock()
        self.payloads = []

    def client(self, content="A free-form response", finish="stop", reasoning=None):
        def respond(request):
            self.payloads.append(json.loads(request.content))
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "finish_reason": finish,
                            "message": {"content": content, "reasoning_content": reasoning},
                        }
                    ],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 5},
                },
            )

        return httpx.AsyncClient(transport=httpx.MockTransport(respond))

    async def test_worker_has_full_context_in_one_slot(self):
        self.backend.acquire_gpu = Mock()
        native = Mock()
        native.poll.return_value = None
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(slm, "ROOT", Path(folder)),
            patch.object(slm.subprocess, "Popen", return_value=native) as launch,
        ):
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(lambda _request: httpx.Response(200))
            ) as client:
                await slm.Backend.start(self.backend, client)
            command = launch.call_args.args[0]
            self.assertEqual(command[command.index("--ctx-size") + 1], "262144")
            self.assertEqual(command[command.index("--parallel") + 1], "1")
            self.assertIn("--no-context-shift", command)
            self.backend.log.close()

    async def test_no_injected_task_or_format(self):
        with patch.object(slm.httpx, "AsyncClient", return_value=self.client()) as factory:
            result = await self.backend.generate(slm.Generate(prompt="Write a poem"))
        self.assertIsNone(factory.call_args.kwargs["timeout"].read)
        self.assertEqual(result["output"], "A free-form response")
        payload = self.payloads[0]
        self.assertEqual(payload["messages"], [{"role": "user", "content": "Write a poem"}])
        self.assertFalse(payload["cache_prompt"])
        for key in ("response_format", "max_tokens", "temperature", "seed"):
            self.assertNotIn(key, payload)

    async def test_caller_controls_and_reasoning_are_preserved(self):
        with patch.object(
            slm.httpx, "AsyncClient", return_value=self.client("Answer", reasoning="Thoughts")
        ):
            result = await self.backend.generate(
                slm.Generate(
                    prompt="Explain",
                    system_prompt="Be creative",
                    max_tokens=8192,
                    temperature=0.7,
                    thinking=True,
                )
            )
        self.assertEqual(result["reasoning"], "Thoughts")
        payload = self.payloads[0]
        self.assertEqual(payload["messages"][0], {"role": "system", "content": "Be creative"})
        self.assertEqual(payload["max_tokens"], 8192)
        self.assertEqual(payload["temperature"], 0.7)
        self.assertTrue(payload["chat_template_kwargs"]["enable_thinking"])

    async def test_any_text_and_finish_reason_are_returned_verbatim(self):
        for content, finish in [
            ("{incomplete", "length"),
            ("not json", "stop"),
            ("[]", "stop"),
            ("name,score\nAlex,7\n", "stop"),
            ("  yes\n", "stop"),
            ("", "stop"),
            (None, "length"),
        ]:
            with self.subTest(content=content, finish=finish):
                with patch.object(
                    slm.httpx, "AsyncClient", return_value=self.client(content, finish)
                ):
                    result = await self.backend.generate(slm.Generate(prompt="Anything"))
                self.assertEqual(result["output"], content if content is not None else "")
                self.assertEqual(result["finish_reason"], finish)
                self.backend.stop.assert_not_awaited()

    async def test_cancellation_waits_for_cleanup_before_releasing_request(self):
        entered = asyncio.Event()
        cleaned = asyncio.Event()

        async def start(_client):
            entered.set()
            await asyncio.Future()

        async def stop():
            await asyncio.sleep(0.01)
            cleaned.set()

        self.backend.start = start
        self.backend.stop = stop
        task = asyncio.create_task(self.backend.generate(slm.Generate(prompt="Judge")))
        await entered.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(cleaned.is_set())
        self.assertFalse(self.backend.mutex.locked())

    async def test_busy_request_does_not_launch_another_worker(self):
        async with self.backend.mutex:
            with self.assertRaises(slm.HTTPException) as error:
                await self.backend.generate(slm.Generate(prompt="Judge"))
        self.assertEqual(error.exception.status_code, 409)
        self.backend.start.assert_not_awaited()

    async def test_idle_cache_stops_worker(self):
        self.backend.process = object()
        self.backend.last_used = 0
        task = asyncio.create_task(self.backend.sweep())
        try:
            await asyncio.wait_for(self.wait_stopped(), 1)
        finally:
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.backend.stop.assert_awaited()

    async def wait_stopped(self):
        while not self.backend.stop.await_count:
            await asyncio.sleep(0.01)


if __name__ == "__main__":
    unittest.main()
