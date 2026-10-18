"""Protocol isolation and recovery without loading model weights."""

import importlib.util
import io
import json
import socket
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "llmlingua_worker", Path(__file__).resolve().parents[1] / "llmlingua-worker.py"
)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkerProtocolTests(unittest.TestCase):
    def test_model_logs_cannot_corrupt_json_and_failed_messages_do_not_stop_the_worker(self):
        def compress(text, **kwargs):
            print("third-party log")
            if text == "fail":
                raise ValueError("private error")
            return {"compressed_prompt": "short"}

        compressor = Mock(compress_prompt=compress)
        stdout, stderr = io.StringIO(), io.StringIO()
        requests = "\n".join(
            json.dumps({"id": i, "text": text}) for i, text in enumerate(["fail", "success"])
        )
        with (
            patch.dict(
                sys.modules,
                {
                    "torch": types.SimpleNamespace(set_num_threads=Mock()),
                    "llmlingua": types.SimpleNamespace(
                        PromptCompressor=Mock(return_value=compressor)
                    ),
                },
            ),
            patch.object(sys, "stdin", io.StringIO(requests)),
            patch.object(sys, "stdout", stdout),
            patch.object(sys, "stderr", stderr),
            patch.object(socket, "create_connection"),
        ):
            worker.main()
            with self.assertRaisesRegex(RuntimeError, "offline"):
                socket.create_connection(("example.org", 443))
        responses = [json.loads(line) for line in stdout.getvalue().splitlines()]
        self.assertEqual(
            responses, [{"id": 0, "error": "compression failed"}, {"id": 1, "text": "short"}]
        )
        self.assertIn("third-party log", stderr.getvalue())
        self.assertNotIn("private error", stdout.getvalue())


if __name__ == "__main__":
    unittest.main()
