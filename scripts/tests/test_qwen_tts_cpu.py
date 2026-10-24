"""CPU speech framing, clone portability, and process cancellation."""

import asyncio
import importlib.util
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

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
        self.manifest = patch.object(
            server,
            "model_manifest",
            return_value={"CustomVoice": {"repo": "test", "revision": "test"}},
        )
        self.manifest.start()

    async def asyncTearDown(self):
        self.native.stop()
        self.manifest.stop()
        self.directory.cleanup()
        self.assertIsNone(server.running)

    async def test_audio_precedes_completion_and_final_receipt_is_required(self):
        stream = server.generate(SpeechInput(input="Hello"))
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
        stream = server.generate(SpeechInput(input="Hello"))
        await anext(stream)
        process = server.running
        self.assertTrue(server.gate.locked())
        await stream.aclose()
        self.assertIsNotNone(process.returncode)
        self.assertFalse(server.gate.locked())

    async def test_decoder_failure_after_audio_never_claims_completion(self):
        self.engine.write_text(self.engine.read_text() + "\nsys.exit(1)\n")
        events = [json.loads(item) async for item in server.generate(SpeechInput(input="Hello"))]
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
