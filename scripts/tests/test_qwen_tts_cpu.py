"""CPU speech framing, clone portability, and process cancellation."""

import asyncio
import importlib.util
import json
import struct
import sys
import tempfile
import unittest
from contextlib import aclosing
from pathlib import Path
from unittest.mock import patch

import anyio

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from qwen_speech.contract import ClonePrompt, SpeechInput

spec = importlib.util.spec_from_file_location(
    "cpu_tts", Path(__file__).resolve().parents[1] / "clara-tts-cpu-server.py"
)
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class CpuSpeechTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.engine = Path(self.directory.name) / "engine"
        self.engine.write_text(
            "#!/usr/bin/python3\nimport sys,time\n"
            "sys.stdout.buffer.write(bytes([1,0])*4096);sys.stdout.buffer.flush()\n"
            "time.sleep(.1)\nprint('Generated 3 frames',file=sys.stderr)\n"
        )
        self.engine.chmod(0o755)
        server.gate = asyncio.Lock()
        self.native = patch.object(server, "ENGINE", self.engine)
        self.native.start()
        self.restore = patch.object(server, "ensure_resident", return_value=None)
        self.restore.start()
        self.manifest = patch.object(
            server,
            "model_manifest",
            return_value={"VoiceDesign": {"repo": "test", "revision": "test"}},
        )
        self.manifest.start()

    async def asyncTearDown(self):
        self.native.stop()
        self.restore.stop()
        self.manifest.stop()
        self.directory.cleanup()
        self.assertIsNone(server.running)

    async def test_audio_precedes_completion_and_final_receipt_is_required(self):
        stream = server.generate(SpeechInput(input="Hello", mode="design"))
        first = json.loads(await anext(stream))
        self.assertEqual(first["type"], "audio")
        self.assertIsNone(server.running.returncode)
        rest = [json.loads(item) async for item in stream]
        self.assertEqual(rest[-1]["type"], "done")
        self.assertEqual(rest[-1]["metadata"]["device"], "cpu")

    async def test_disconnection_reaps_process_before_releasing_queue(self):
        self.engine.write_text(
            "#!/usr/bin/python3\nimport sys,time\n"
            "sys.stdout.buffer.write(bytes([1,0])*4096);sys.stdout.buffer.flush()\n"
            "time.sleep(60)\n"
        )
        stream = server.generate(SpeechInput(input="Hello", mode="design"))
        await anext(stream)
        process = server.running
        self.assertTrue(server.gate.locked())
        await stream.aclose()
        self.assertIsNotNone(process.returncode)
        self.assertFalse(server.gate.locked())

    async def test_decoder_failure_after_audio_never_claims_completion(self):
        self.engine.write_text(self.engine.read_text() + "\nsys.exit(1)\n")
        events = [
            json.loads(item)
            async for item in server.generate(SpeechInput(input="Hello", mode="design"))
        ]
        self.assertEqual(events[-1]["type"], "error")
        self.assertNotIn("done", [item["type"] for item in events])

    def test_json_clone_preserves_vector_text_and_all_reference_codes(self):
        prompt = ClonePrompt(
            format="clara-qwen3-tts-clone-v1",
            speaker_embedding=[0.125] * 2048,
            ref_text="Original reference",
            ref_code=[[i] * 16 for i in [1, 2]],
            x_vector_only_mode=False,
        )
        binary = server.qvoice_bytes(prompt)
        self.assertEqual(binary[:4], b"QVCE")
        self.assertEqual(struct.unpack_from("<II", binary, 4), (2, 2048))
        offset = 12 + 2048 * 4
        length = struct.unpack_from("<I", binary, offset)[0]
        self.assertEqual(binary[offset + 4 : offset + 4 + length], b"Original reference")
        offset += 4 + length
        self.assertEqual(struct.unpack_from("<I", binary, offset)[0], 2)
        self.assertEqual(struct.unpack_from("<32i", binary, offset + 4), tuple([1] * 16 + [2] * 16))


if __name__ == "__main__":
    unittest.main()


class ResidentSpeechTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        model = root / "models/CustomVoice"
        model.mkdir(parents=True)
        (model / "config.json").write_text(
            json.dumps({"talker_config": {"spk_id": {"vivian": 3065}}})
        )
        self.engine = root / "qwen-tts-resident"
        self.engine.write_text(
            "#!/usr/bin/python3\nimport sys,struct,json,time\n"
            "out=sys.stdout.buffer\nout.write(b'RDY2');out.flush()\n"
            "for line in sys.stdin:\n"
            " data=json.loads(line)\n"
            " out.write(struct.pack('<iiI',3065,2050,4)+bytes([1,0,2,0]));out.flush()\n"
            " time.sleep(.03 if data['input']!='wait' else 60)\n"
            " out.write(struct.pack('<III',0,2,0));out.flush()\n"
        )
        self.engine.chmod(0o755)
        server.gate = asyncio.Lock()
        server.resident = None
        server.running = None
        self.root = patch.object(server, "ROOT", root)
        self.root.start()
        self.manifest = patch.object(
            server,
            "model_manifest",
            return_value={"CustomVoice": {"repo": "test", "revision": "test"}},
        )
        self.manifest.start()

    async def asyncTearDown(self):
        await server.stop_resident()
        self.root.stop()
        self.manifest.stop()
        self.directory.cleanup()

    async def test_requests_reuse_the_process_and_actual_seed(self):
        first = [
            json.loads(event) async for event in server.generate(SpeechInput(input="One", seed=7))
        ]
        pid = server.resident.pid
        second = [
            json.loads(event) async for event in server.generate(SpeechInput(input="Two", seed=8))
        ]
        self.assertEqual(server.resident.pid, pid)
        self.assertEqual(first[-1]["metadata"]["seed"], 7)
        self.assertEqual(second[-1]["metadata"]["seed"], 8)
        self.assertIsNone(server.resident.returncode)

    async def test_wrong_native_speaker_is_rejected_before_any_audio_is_delivered(self):
        self.engine.write_text(self.engine.read_text().replace("3065,2050,4", "3061,2050,4"))
        events = [json.loads(event) async for event in server.generate(SpeechInput(input="Hello"))]
        self.assertEqual([event["type"] for event in events], ["error"])
        self.assertIn("speaker", events[0]["error"])
        self.assertIsNone(server.resident)

    async def test_stop_reaps_the_generator_before_the_next_request(self):
        stream = server.generate(SpeechInput(input="wait"))
        await anext(stream)
        process = server.resident
        await stream.aclose()
        self.assertIsNotNone(process.returncode)
        self.assertIsNone(server.resident)
        self.assertFalse(server.gate.locked())
        events = [json.loads(event) async for event in server.generate(SpeechInput(input="New"))]
        self.assertEqual(events[-1]["type"], "done")
        self.assertNotEqual(server.resident.pid, process.pid)

    async def test_new_request_waits_for_active_generation(self):
        first = server.generate(SpeechInput(input="One"))
        await anext(first)
        second = server.generate(SpeechInput(input="Two"))
        waiting = asyncio.create_task(anext(second))
        await asyncio.sleep(0.005)
        self.assertFalse(waiting.done())
        async for _ in first:
            pass
        self.assertEqual(json.loads(await waiting)["type"], "audio")
        async for _ in second:
            pass

    async def test_disconnect_cancel_scope_cannot_release_a_half_dead_worker(self):
        started = asyncio.Event()
        process = None

        async def listen():
            nonlocal process
            async with aclosing(server.generate(SpeechInput(input="wait"))) as stream:
                await anext(stream)
                process = server.resident
                started.set()
                await asyncio.Future()

        async with anyio.create_task_group() as tasks:
            tasks.start_soon(listen)
            await started.wait()
            tasks.cancel_scope.cancel()
        self.assertIsNotNone(process.returncode)
        self.assertIsNone(server.resident)
        self.assertFalse(server.gate.locked())
        events = [
            json.loads(item)
            async for item in server.generate(SpeechInput(input="After disconnect"))
        ]
        self.assertEqual(events[-1]["type"], "done")

    def test_recipe_preparation_pins_defaults_without_starting_generation(self):
        recipe = server.prepare(SpeechInput(input="Ready", seed=0))
        self.assertEqual(recipe["input"]["seed"], 0)
        self.assertEqual(recipe["input"]["temperature"], 0.9)
        self.assertEqual(recipe["input"]["voice"], "Vivian")
        self.assertEqual(recipe["identity"]["revision"], "test")
        self.assertIsNone(server.resident)

    def test_prepared_requests_can_be_validated_again_in_each_mode(self):
        clone = ClonePrompt(
            format="clara-qwen3-tts-clone-v1",
            speaker_embedding=[0.125] * 2048,
            ref_code=[[1] * 16],
            ref_text="Original reference",
            x_vector_only_mode=False,
        )
        for data in [
            SpeechInput(input="Custom"),
            SpeechInput(input="Design", mode="design"),
            SpeechInput(input="Clone", mode="clone", voice_clone_prompt=clone),
        ]:
            values = server.prepared_input(data)
            server.validate_input(SpeechInput(**values))
            if data.mode == "design":
                self.assertEqual(values["voice_description"], server.DEFAULT_DESCRIPTION)
