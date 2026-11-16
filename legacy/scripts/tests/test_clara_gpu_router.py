"""Real HTTP cancellation and no-replay checks for the media gateway adapter."""

import http.server
import json
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import clara_gpu_router as gpu


class RouterClientTests(unittest.TestCase):
    def server(self, handler):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    def test_waits_for_restoration_response_without_replaying_request(self):
        started, restored = threading.Event(), threading.Event()
        calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                calls.append(
                    (self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                )
                started.set()
                restored.wait(5)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"audio":"done"}')

        result = []
        with patch.object(gpu, "ROUTER", self.server(Handler)):
            thread = threading.Thread(
                target=lambda: result.append(
                    gpu.run_media("speech", {"input": "hello"}, threading.Event())
                )
            )
            thread.start()
            self.assertTrue(started.wait(2))
            self.assertEqual(result, [])
            restored.set()
            thread.join(2)
        self.assertEqual(result, [{"audio": "done"}])
        self.assertEqual(calls, [("/api/gpu/run/speech", {"input": "hello"})])

    def test_cancellation_closes_router_connection_and_does_not_retry(self):
        started, disconnected = threading.Event(), threading.Event()
        calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                calls.append(self.path)
                self.rfile.read(int(self.headers["Content-Length"]))
                started.set()
                self.connection.settimeout(3)
                if self.rfile.read(1) == b"":
                    disconnected.set()

        errors = []
        cancelled = threading.Event()

        def run():
            try:
                gpu.run_media("image", {"workflow": {}}, cancelled)
            except Exception as error:
                errors.append(error)

        with patch.object(gpu, "ROUTER", self.server(Handler)):
            thread = threading.Thread(target=run)
            thread.start()
            self.assertTrue(started.wait(2))
            cancelled.set()
            thread.join(3)
        self.assertTrue(disconnected.wait(1))
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], InterruptedError)
        self.assertEqual(calls, ["/api/gpu/run/image"])

    def test_recovery_failure_is_reported_and_never_retried(self):
        calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                calls.append(self.path)
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(503)
                self.end_headers()
                self.wfile.write(b"Qwen restoration failed")

        with (
            patch.object(gpu, "ROUTER", self.server(Handler)),
            self.assertRaisesRegex(RuntimeError, "Qwen restoration failed"),
        ):
            gpu.run_media("video", {}, threading.Event())
        self.assertEqual(len(calls), 1)
