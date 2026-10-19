"""GPU ownership regression tests; run with the provisioned Higgs Python environment."""

import asyncio
import importlib.util
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

spec = importlib.util.spec_from_file_location(
    "clara_tts", Path(__file__).resolve().parents[1] / "clara-media-server.py"
)
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
native = importlib.import_module("higgs.runtime")

OriginalClient = httpx.AsyncClient


class GpuGatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory()
        server.IMAGE_LEASE = Path(self.folder.name) / "image-active.json"
        server.lock = threading.Lock()
        server.ASR_CPU = False  # Exercise the explicitly retained legacy GPU mode.
        server.ASR_PERSISTENT = ""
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

    async def test_cpu_recognition_runs_while_gpu_is_reserved_and_unavailable(self):
        server.lock.acquire()
        server.gpu_error = "GPU unavailable"
        result = {"transcript": "Καλημέρα", "transcriptionModel": "Qwen3-ASR-0.6B"}
        with (
            patch.object(server, "ASR_CPU", True),
            patch.object(server, "ASR_PERSISTENT", "http://cpu"),
            self.upstream(lambda request: httpx.Response(200, json=result)),
            patch.object(
                server.httpx,
                "Client",
                side_effect=AssertionError("CPU ASR must not be slept or woken"),
            ),
        ):
            async with OriginalClient(
                transport=httpx.ASGITransport(app=server.app), base_url="http://speech"
            ) as client:
                response = await client.post("/v1/audio/transcriptions", json={"audio": "YQ=="})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), result)
        self.assertTrue(server.lock.locked(), "ASR must not release an image/TTS reservation")

    async def test_cpu_asr_failure_does_not_block_image_submission(self):
        with (
            patch.object(server, "ASR_CPU", True),
            patch.object(
                server.httpx, "Client", side_effect=AssertionError("Image must not contact CPU ASR")
            ),
            self.upstream(lambda request: httpx.Response(200, json={"status": "completed"})),
        ):
            response = await self.client.post("/v1/images/generations", json={"prompt": "square"})
        self.assertEqual(response.status_code, 200)
        self.assertFalse(server.lock.locked())

    async def test_cpu_asr_failure_does_not_block_tts_loading(self):
        server.lock.acquire()
        with (
            patch.object(server, "ASR_CPU", True),
            patch.object(
                server.httpx, "Client", side_effect=AssertionError("TTS must not contact CPU ASR")
            ),
            patch.object(
                server, "run_speech_worker", side_effect=RuntimeError("load reached")
            ) as load,
            self.assertRaisesRegex(RuntimeError, "load reached"),
        ):
            await asyncio.to_thread(
                server.synthesize, server.SpeechInput(input="hello"), threading.Event()
            )
        load.assert_called_once()
        self.assertFalse(server.lock.locked())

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
                busy = await speech.post(
                    "/v1/audio/speech", json={"input": "hi", "use_default_reference": False}
                )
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

    async def test_native_worker_failure_releases_gpu_after_worker_cleanup(self):
        server.lock.acquire()

        def fail(data, cancelled):
            self.assertTrue(server.lock.locked())
            raise RuntimeError("decoder failed")

        with (
            patch.object(server, "run_speech_worker", side_effect=fail),
            self.assertRaisesRegex(RuntimeError, "decoder failed"),
        ):
            server.synthesize(server.SpeechInput(input="Hi"), threading.Event())
        self.assertFalse(server.lock.locked())


class CrossProcessGpuTests(unittest.TestCase):
    def test_another_process_cannot_allocate_while_gateway_owns_gpu(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(server, "ROOT", Path(folder)):
            owner = server.GpuLock()
            code = (
                "import fcntl,sys; f=open(sys.argv[1],'a'); "
                "fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)"
            )
            args = [sys.executable, "-c", code, str(Path(folder) / "gpu.lock")]
            owner.acquire()
            try:
                blocked = subprocess.run(args, capture_output=True)
                self.assertNotEqual(blocked.returncode, 0)
                self.assertIn(b"BlockingIOError", blocked.stderr)
            finally:
                owner.release()
            self.assertEqual(subprocess.run(args, capture_output=True).returncode, 0)

    def test_independent_gateways_cannot_acquire_one_gpu(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(server, "ROOT", Path(folder)):
            owner, contender = server.GpuLock(), server.GpuLock()
            self.assertTrue(owner.acquire(blocking=False))
            self.assertFalse(contender.acquire(blocking=False))
            owner.release()
            self.assertTrue(contender.acquire(blocking=False))
            contender.release()


class ResidentGpuTests(GpuGatewayTests):
    async def test_tts_never_loads_when_asr_cannot_confirm_sleep(self):
        server.lock.acquire()
        with (
            patch.object(server, "asr_residency", side_effect=RuntimeError("sleep unconfirmed")),
            patch.object(server, "run_speech_worker") as load,
            self.assertRaisesRegex(RuntimeError, "sleep unconfirmed"),
        ):
            server.synthesize(server.SpeechInput(input="Hi"), threading.Event())
        load.assert_not_called()
        self.assertFalse(server.lock.locked())

    async def test_cancelled_sleep_is_joined_before_asr_restore_and_gpu_release(self):
        entered, finish_sleep = threading.Event(), threading.Event()
        events = []

        def control(action):
            self.assertTrue(server.lock.locked())
            if action == "sleep":
                entered.set()
                finish_sleep.wait(2)
            events.append(action)

        with (
            patch.object(server, "asr_residency", side_effect=control),
            self.upstream(lambda request: self.fail("Cancelled request reached image backend")),
        ):
            task = asyncio.create_task(
                self.client.post("/sdcpp/v1/img_gen", json={"prompt": "square"})
            )
            try:
                await asyncio.wait_for(asyncio.to_thread(entered.wait), 1)
                task.cancel()
                await asyncio.sleep(0.01)
                task.cancel()
                await asyncio.sleep(0.01)
                self.assertFalse(task.done())
                self.assertTrue(server.lock.locked())
            finally:
                finish_sleep.set()
                with self.assertRaises(asyncio.CancelledError):
                    await task
        self.assertEqual(events, ["sleep", "wake"])
        self.assertFalse(server.lock.locked())
        self.assertFalse(server.IMAGE_LEASE.exists())

    async def test_residency_requires_explicit_success_idle_and_expected_state(self):
        original = httpx.Client
        for action, resident in [("sleep", False), ("wake", True)]:
            for invalid in [
                {},
                {"ok": True, "active": False, "resident": not resident},
                {"ok": False, "active": False, "resident": resident},
                {"ok": True, "resident": resident},
                {"ok": True, "active": True, "resident": resident},
            ]:
                with (
                    self.subTest(action=action, status=invalid),
                    patch.object(server, "ASR_PERSISTENT", "http://asr"),
                    patch.object(
                        server.httpx,
                        "Client",
                        side_effect=lambda value=invalid, **kwargs: original(
                            transport=httpx.MockTransport(
                                lambda request: httpx.Response(200, json=value)
                            )
                        ),
                    ),
                    self.assertRaises(RuntimeError),
                ):
                    server.asr_residency(action)

    async def test_body_disconnect_releases_reservation_without_submitting(self):
        from types import SimpleNamespace
        from unittest.mock import AsyncMock

        from starlette.requests import ClientDisconnect

        events = []
        request = SimpleNamespace(method="POST", body=AsyncMock(side_effect=ClientDisconnect()))
        with (
            patch.object(server, "asr_residency", side_effect=events.append),
            self.upstream(lambda request: self.fail("Disconnected body reached image backend")),
            self.assertRaises(ClientDisconnect),
        ):
            await server.image_gateway("sdcpp/v1/img_gen", request)
        self.assertEqual(events, ["sleep", "wake"])
        self.assertFalse(server.lock.locked())
        self.assertFalse(server.IMAGE_LEASE.exists())

    async def test_cancelled_submission_retains_durable_reservation_and_reports_error(self):
        entered = asyncio.Event()

        async def backend(request):
            entered.set()
            await asyncio.Event().wait()

        with self.upstream(backend):
            task = asyncio.create_task(
                self.client.post("/sdcpp/v1/img_gen", json={"prompt": "square"})
            )
            await asyncio.wait_for(entered.wait(), 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(server.lock.locked())
        self.assertEqual(json.loads(server.IMAGE_LEASE.read_text()), {"status": "submitting"})
        self.assertIsNotNone(server.gpu_error)

    async def test_completed_image_releases_lock_when_asr_needs_to_restart(self):
        def residency(action):
            if action == "wake":
                raise RuntimeError("Resident worker unavailable")

        def handler(request):
            if request.url.path.endswith("/img_gen"):
                return httpx.Response(200, json={"id": "completed-job"})
            return httpx.Response(200, json={"status": "completed"})

        with patch.object(server, "asr_residency", side_effect=residency), self.upstream(handler):
            response = await self.client.post("/sdcpp/v1/img_gen", json={"prompt": "square"})
            self.assertEqual(response.status_code, 200)
            await asyncio.wait_for(server.image_task, 2)
            self.assertFalse(server.lock.locked())
            self.assertFalse(server.IMAGE_LEASE.exists())

    async def test_image_submission_sleeps_asr_before_forwarding_and_restores_it(self):
        events = []

        def control(action):
            self.assertTrue(server.lock.locked())
            events.append(action)

        def backend(request):
            events.append("forward")
            return httpx.Response(200, json={"ok": True})

        with patch.object(server, "asr_residency", side_effect=control), self.upstream(backend):
            response = await self.client.post("/v1/images/generations", json={"prompt": "square"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(events, ["sleep", "forward", "wake"])
        self.assertFalse(server.lock.locked())

    async def test_unconfirmed_sleep_prevents_image_submission(self):
        with (
            patch.object(server, "asr_residency", side_effect=RuntimeError("sleep failed")),
            self.upstream(lambda request: self.fail("Unsafe GPU overlap")),
            self.assertRaisesRegex(RuntimeError, "sleep failed"),
        ):
            await self.client.post("/v1/images/generations", json={"prompt": "square"})
        self.assertFalse(server.lock.locked())


class AsrGatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        server.ASR_CPU = False
        server.ASR_PERSISTENT = ""

    async def test_asr_cannot_start_while_images_or_tts_own_gpu(self):
        server.lock = threading.Lock()
        server.lock.acquire()
        with (
            patch.object(server, "asr_info", return_value={"ok": True}),
            patch.object(server, "run_asr") as worker,
        ):
            async with OriginalClient(
                transport=httpx.ASGITransport(app=server.app), base_url="http://asr"
            ) as client:
                response = await client.post("/v1/audio/transcriptions", json={"audio": "private"})
            self.assertEqual(response.status_code, 409)
            worker.assert_not_called()
        server.lock.release()

    async def test_invalid_language_and_budget_fail_before_gpu_worker(self):
        server.lock = threading.Lock()
        with patch.object(server, "run_asr") as worker:
            async with OriginalClient(
                transport=httpx.ASGITransport(app=server.app), base_url="http://asr"
            ) as client:
                for extra in [{"language": "unknown"}, {"max_new_tokens": 1}]:
                    response = await client.post(
                        "/v1/audio/transcriptions", json={"audio": "private", **extra}
                    )
                    self.assertEqual(response.status_code, 422)
            worker.assert_not_called()
        self.assertFalse(server.lock.locked())

    async def test_large_audio_reaches_worker_after_slow_stdin_reader(self):
        server.lock = threading.Lock()
        server.lock.acquire()
        cancelled = threading.Event()
        actual_popen = subprocess.Popen
        code = (
            "import json,sys,time; time.sleep(.3); data=json.load(sys.stdin); "
            "print(json.dumps({'device':'xpu:0','seconds':0,'durationMs':1,"
            "'peak_bytes':0,'received':len(data['audio'])}))"
        )
        timer = threading.Timer(3, cancelled.set)
        timer.start()
        try:
            with patch.object(
                server.subprocess,
                "Popen",
                side_effect=lambda _args, **kwargs: actual_popen(
                    [sys.executable, "-c", code], **kwargs
                ),
            ):
                result = server.run_asr(server.AsrInput(audio="a" * 2_000_000), cancelled)
            self.assertEqual(result["received"], 2_000_000)
            self.assertFalse(server.lock.locked())
        finally:
            timer.cancel()

    async def test_cancelled_worker_is_reaped_before_gpu_release(self):
        server.lock = threading.Lock()
        server.lock.acquire()
        cancelled = threading.Event()
        actual_popen = subprocess.Popen
        workers = []

        def launch(_args, **kwargs):
            worker = actual_popen([sys.executable, "-c", "import time; time.sleep(60)"], **kwargs)
            workers.append(worker)
            return worker

        timer = threading.Timer(0.2, cancelled.set)
        timer.start()
        try:
            with (
                patch.object(server.subprocess, "Popen", side_effect=launch),
                self.assertRaisesRegex(RuntimeError, "cancelled"),
            ):
                server.run_asr(server.AsrInput(audio="a" * 2_000_000), cancelled)
        finally:
            timer.cancel()
        self.assertIsNotNone(workers[0].poll())
        self.assertFalse(server.lock.locked())
        self.assertFalse(server.asr_active)


class GenerationParameterTests(unittest.TestCase):
    def test_all_native_controls_are_in_request_schema(self):
        import inspect

        from higgs.modeling_higgs_multimodal_qwen3 import (
            HiggsMultimodalQwen3ForConditionalGeneration,
        )

        native = set(
            inspect.signature(
                HiggsMultimodalQwen3ForConditionalGeneration.generate_speech
            ).parameters
        )
        native -= {
            "self",
            "text",
            "tokenizer",
            "reference_sample_rate",
            "stop_callback",
            "return_details",
        }
        self.assertTrue(native <= set(server.SpeechInput.model_fields), native)

    def test_invalid_controls_fail_before_gpu_reservation(self):
        from pydantic import ValidationError

        for override in [
            {"top_p": 0},
            {"top_p": 2},
            {"temperature": -1},
            {"top_k": 1.2},
            {"max_new_tokens": 8193},
            {"seed": -1},
            {"emotion": "invented"},
            {"emotion": "affection"},
            {"emotion": "longing"},
            {"emotion": "arousal"},
            {"style": "gentle"},
            {"prosody": ["pause"]},
            {"reference_codes": [[1] * 7]},
            {"reference_codes": [[1024] * 8]},
            {"reference_audio": "a", "reference_codes": [[1] * 8]},
        ]:
            with self.subTest(override=override), self.assertRaises(ValidationError):
                server.SpeechInput(input="hello", **override)

    def test_unsupported_inline_emotions_fail_before_gpu_reservation(self):
        from pydantic import ValidationError

        for emotion in ("affection", "longing", "arousal"):
            with self.subTest(emotion=emotion), self.assertRaises(ValidationError):
                server.SpeechInput(input=f"<|emotion:{emotion}|>Hello")

    def test_native_controls_tags_and_cancellation_reach_decoder(self):
        from types import SimpleNamespace

        captured = {}

        def generate(text, tokenizer, **kwargs):
            captured.update(kwargs)
            captured["text"] = text
            kwargs["stop_callback"]()
            return server.torch.zeros(24000), {
                "finish_reason": "stop",
                "generated_steps": 32,
                "prompt_tokens": 10,
            }

        with (
            patch.object(
                native, "load_model", return_value=SimpleNamespace(generate_speech=generate)
            ),
            patch.object(native, "unload_model"),
            patch.object(server, "asr_residency"),
            patch.object(native.GPU, "reset_peak_memory_stats"),
            patch.object(native.GPU, "synchronize"),
            patch.object(native.GPU, "max_memory_allocated", return_value=0),
            patch.object(native.GPU, "get_device_name", return_value="test GPU"),
        ):
            audio, details = native.generate(
                server.SpeechInput(
                    input="Hello <|prosody:pause|> there",
                    emotion="amusement",
                    style="whispering",
                    prosody=["pitch_low"],
                    temperature=0,
                    top_p=1.0,
                    top_k=0,
                    max_new_tokens=512,
                    reference_codes=[[1] * 8],
                    reference_text="Reference",
                ),
                (None, "Reference"),
                threading.Event(),
            )
        self.assertEqual(audio[:4], b"RIFF")
        self.assertEqual(
            captured["text"],
            "<|emotion:amusement|><|style:whispering|><|prosody:pitch_low|>"
            "Hello <|prosody:pause|> there",
        )
        self.assertEqual(captured["temperature"], 0)
        self.assertEqual(captured["top_p"], 1)
        self.assertEqual(captured["top_k"], 0)
        self.assertEqual(captured["max_new_tokens"], 512)
        self.assertEqual(captured["reference_codes"].tolist(), [[1] * 8])
        self.assertEqual(captured["reference_text"], "Reference")
        self.assertEqual(details["finish_reason"], "stop")

    def test_cancelled_generation_unloads_before_gpu_release(self):
        from types import SimpleNamespace

        events = []
        event = threading.Event()
        event.set()
        with (
            patch.object(native, "load_model", return_value=SimpleNamespace()),
            patch.object(server, "asr_residency"),
            patch.object(native, "unload_model", side_effect=lambda: events.append("unloaded")),
            self.assertRaisesRegex(RuntimeError, "cancelled"),
        ):
            native.generate(server.SpeechInput(input="Hello"), (None, None), event)
        self.assertEqual(events, ["unloaded"])

    def test_reference_validation_and_default_transcript(self):
        import base64
        import io

        import numpy as np
        import soundfile as sf

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(server, "HIGGS_ROOT", Path(folder)),
        ):
            audio = io.BytesIO()
            sf.write(audio, np.zeros(24000), 24000, format="WAV")
            root = Path(folder)
            (root / "female.wav").write_bytes(audio.getvalue())
            (root / "model-manifest.json").write_text(
                json.dumps(
                    {"default_reference": {"path": "female.wav", "transcript": "Exact transcript"}}
                )
            )
            ref, transcript = server.validate_input(server.SpeechInput(input="Hello"))
            self.assertEqual(transcript, "Exact transcript")
            self.assertEqual(len(ref[0]), 24000)
            self.assertEqual(
                server.validate_input(
                    server.SpeechInput(input="Hello", use_default_reference=False)
                ),
                (None, None),
            )
            custom = server.SpeechInput(
                input="Hello", reference_audio=base64.b64encode(audio.getvalue()).decode()
            )
            self.assertIsNone(server.validate_input(custom)[1])
            with self.assertRaises(server.HTTPException):
                server.validate_input(server.SpeechInput(input="Hello", reference_audio="invalid"))


class SpeechWorkerLifecycleTests(unittest.TestCase):
    def test_worker_is_reaped_before_shared_reservation_release(self):
        original = subprocess.Popen
        workers = []

        def launch(_args, **kwargs):
            self.assertTrue(server.lock.locked())
            worker = original(
                [
                    sys.executable,
                    "-c",
                    "import json; print(json.dumps({'audio':'UklGRg==',"
                    "'metadata':{'finish_reason':'stop'}}))",
                ],
                **kwargs,
            )
            workers.append(worker)
            return worker

        server.lock = threading.Lock()
        server.lock.acquire()
        with (
            patch.object(server.subprocess, "Popen", side_effect=launch),
            patch.object(server, "asr_residency"),
        ):
            audio, metadata = server.synthesize(
                server.SpeechInput(input="Hello"), threading.Event()
            )
        self.assertEqual(audio, b"RIFF")
        self.assertEqual(metadata["finish_reason"], "stop")
        self.assertIsNotNone(workers[0].poll())
        self.assertIsNone(server.speech_worker_pid)
        self.assertFalse(server.lock.locked())

    def test_cancelled_native_process_exits_before_unlock(self):
        original = subprocess.Popen
        workers = []

        def launch(_args, **kwargs):
            worker = original([sys.executable, "-c", "import time; time.sleep(60)"], **kwargs)
            workers.append(worker)
            return worker

        cancelled = threading.Event()
        timer = threading.Timer(0.2, cancelled.set)
        timer.start()
        server.lock = threading.Lock()
        server.lock.acquire()
        try:
            with (
                patch.object(server.subprocess, "Popen", side_effect=launch),
                patch.object(server, "asr_residency"),
                self.assertRaisesRegex(RuntimeError, "cancelled"),
            ):
                server.synthesize(server.SpeechInput(input="Hello"), cancelled)
        finally:
            timer.cancel()
        self.assertIsNotNone(workers[0].poll())
        self.assertIsNone(server.speech_worker_pid)
        self.assertFalse(server.lock.locked())


if __name__ == "__main__":
    unittest.main()
