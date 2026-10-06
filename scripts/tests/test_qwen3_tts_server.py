"""GPU ownership regression tests; run with the provisioned Qwen Python environment."""

import asyncio
import importlib.util
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

spec = importlib.util.spec_from_file_location(
    "clara_tts", Path(__file__).resolve().parents[1] / "qwen3-tts-server.py"
)
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
OriginalClient = httpx.AsyncClient


class GpuGatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory()
        server.IMAGE_LEASE = Path(self.folder.name) / "image-active.json"
        server.lock = threading.Lock()
        server.image_task = None
        server.gpu_error = None
        self.client = OriginalClient(
            transport=httpx.ASGITransport(app=server.image_app), base_url="http://gateway"
        )

    async def asyncTearDown(self):
        if server.image_task:
            server.image_task.cancel()
            await asyncio.gather(server.image_task, return_exceptions=True)
        await self.client.aclose()
        self.folder.cleanup()

    def upstream(self, handler):
        return patch.object(
            server.httpx,
            "AsyncClient",
            side_effect=lambda **kwargs: OriginalClient(transport=httpx.MockTransport(handler)),
        )

    async def test_image_owns_gpu_until_terminal_even_after_cancel_conflict(self):
        state = {"status": "generating"}

        def handler(request):
            if request.url.path.endswith("/img_gen"):
                return httpx.Response(200, json={"id": "job-1", "status": "queued"})
            if request.url.path.endswith("/cancel"):
                return httpx.Response(409, json={"error": "already generating"})
            return httpx.Response(200, json=state)

        with self.upstream(handler):
            response = await self.client.post("/sdcpp/v1/img_gen", json={"prompt": "square"})
            self.assertEqual(response.status_code, 200)
            self.assertTrue(server.lock.locked())
            self.assertEqual(json.loads(server.IMAGE_LEASE.read_text()), {"job_id": "job-1"})
            # Cancelling an active native job does not free VRAM for speech.
            cancel = await self.client.post("/sdcpp/v1/jobs/job-1/cancel")
            self.assertEqual(cancel.status_code, 409)
            self.assertTrue(server.lock.locked())
            async with OriginalClient(
                transport=httpx.ASGITransport(app=server.app), base_url="http://speech"
            ) as speech:
                busy = await speech.post("/v1/audio/speech", json={"input": "hi"})
                self.assertEqual(busy.status_code, 409)
            state["status"] = "completed"
            await asyncio.wait_for(server.image_task, 2)
            self.assertFalse(server.lock.locked())
            self.assertFalse(server.IMAGE_LEASE.exists())

    async def test_busy_image_request_is_never_forwarded(self):
        server.lock.acquire()
        with self.upstream(lambda request: self.fail("Busy request reached image backend")):
            response = await self.client.post("/sdcpp/v1/img_gen", json={"prompt": "square"})
            self.assertEqual(response.status_code, 409)
        self.assertTrue(server.lock.locked())

    async def test_lost_submission_fails_closed_across_gateway_restart(self):
        def handler(request):
            raise httpx.ReadError("response lost")

        with self.upstream(handler):
            response = await self.client.post("/sdcpp/v1/img_gen", json={"prompt": "square"})
        self.assertEqual(response.status_code, 502)
        self.assertTrue(server.lock.locked())
        self.assertIsNotNone(server.gpu_error)
        self.assertEqual(json.loads(server.IMAGE_LEASE.read_text()), {"status": "submitting"})

    async def test_read_only_image_api_does_not_reserve_gpu(self):
        with self.upstream(lambda request: httpx.Response(200, json={"model": "image"})):
            response = await self.client.get("/sdcpp/v1/capabilities")
        self.assertEqual(response.json(), {"model": "image"})
        self.assertFalse(server.lock.locked())

    async def test_decoder_failure_unloads_model_before_releasing_gpu(self):
        server.lock.acquire()

        def unload():
            self.assertTrue(server.lock.locked())

        with (
            patch.object(server, "load_model", side_effect=RuntimeError("decoder failed")),
            patch.object(server, "unload_model", side_effect=unload) as cleanup,
        ):
            with self.assertRaisesRegex(RuntimeError, "decoder failed"):
                server.synthesize(server.SpeechInput(input="Hi"), None, threading.Event())
            cleanup.assert_called_once()
        self.assertFalse(server.lock.locked())


if __name__ == "__main__":
    unittest.main()
