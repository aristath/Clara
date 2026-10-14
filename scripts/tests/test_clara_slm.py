import asyncio
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from jsonschema.exceptions import ValidationError as SchemaValidationError
from pydantic import ValidationError

spec = importlib.util.spec_from_file_location(
    "clara_slm", Path(__file__).resolve().parents[1] / "clara-slm-service.py"
)
slm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(slm)


class ValidationTests(unittest.TestCase):
    def test_invalid_contracts(self):
        for value in (
            {"prompt": " "},
            {"prompt": "x", "max_tokens": True},
            {"prompt": "x", "output_type": "text", "json_schema": {}},
            {"prompt": "x", "json_schema": {"$ref": "http://example.com/schema"}},
            {"prompt": "x", "json_schema": {"type": "invalid"}},
            {"prompt": "x", "tools": []},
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

    def client(self, content='{"accept":true}', finish="stop"):
        def respond(request):
            self.payloads.append(json.loads(request.content))
            return httpx.Response(
                200,
                json={
                    "choices": [{"finish_reason": finish, "message": {"content": content}}],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 5},
                },
            )

        return httpx.AsyncClient(transport=httpx.MockTransport(respond))

    async def test_schema_constrained_stateless_request(self):
        schema = {
            "type": "object",
            "properties": {"accept": {"type": "boolean"}},
            "required": ["accept"],
            "additionalProperties": False,
        }
        with patch.object(slm.httpx, "AsyncClient", return_value=self.client()):
            result = await self.backend.generate(
                slm.Generate(prompt="Judge this", json_schema=schema)
            )
        self.assertEqual(result["output"], {"accept": True})
        payload = self.payloads[0]
        self.assertFalse(payload["cache_prompt"])
        self.assertFalse(payload["chat_template_kwargs"]["enable_thinking"])
        self.assertEqual(payload["response_format"]["json_schema"]["schema"], schema)
        self.assertEqual(len(payload["messages"]), 2)
        self.assertNotIn("tools", payload)

    async def test_invalid_or_truncated_verdict_stops_native_worker(self):
        for content, finish in [
            ("{}", "length"),
            ("not json", "stop"),
            ("[]", "stop"),
            ("", "stop"),
        ]:
            with self.subTest(content=content, finish=finish):
                self.backend.stop.reset_mock()
                with (
                    patch.object(
                        slm.httpx, "AsyncClient", return_value=self.client(content, finish)
                    ),
                    self.assertRaises(ValueError),
                ):
                    await self.backend.generate(slm.Generate(prompt="Judge"))
                self.backend.stop.assert_awaited_once()

    async def test_schema_violation_is_not_returned_as_a_decision(self):
        schema = {
            "type": "object",
            "required": ["accept"],
            "properties": {"accept": {"type": "boolean"}},
        }
        with (
            patch.object(slm.httpx, "AsyncClient", return_value=self.client('{"accept":"yes"}')),
            self.assertRaises(SchemaValidationError),
        ):
            await self.backend.generate(slm.Generate(prompt="Judge", json_schema=schema))
        self.backend.stop.assert_awaited_once()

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
