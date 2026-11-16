import importlib.util
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "intel_metrics", Path(__file__).resolve().parents[1] / "clara-intel-metrics.py"
)
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


class IntelCollectorTests(unittest.TestCase):
    def test_running_core_helper_reads_published_samples_and_rejects_stale_data(self):
        with (
            patch.object(
                collector.Path,
                "read_text",
                return_value=json.dumps(
                    {
                        "sampledAt": 10_000,
                        "devices": [{"loadPercent": 42, "loadSource": "device"}],
                        "error": None,
                    }
                ),
            ),
            patch.object(collector.time, "time", return_value=10.5),
        ):
            self.assertEqual(collector.published_metrics()[0]["loadPercent"], 42)
        with (
            patch.object(
                collector.Path,
                "read_text",
                return_value=json.dumps(
                    {"sampledAt": 0, "devices": [{"loadPercent": 0}], "error": None}
                ),
            ),
            patch.object(collector.time, "time", return_value=10.5),
            self.assertRaisesRegex(ValueError, "stale"),
        ):
            collector.published_metrics()

    def test_failed_collection_is_unavailable_not_idle(self):
        with patch.object(collector, "read_metrics", side_effect=OSError("permission denied")):
            result = collector.snapshot()
        self.assertEqual(result["devices"], [])
        self.assertIn("permission denied", result["error"])
        self.assertIsInstance(result["sampledAt"], int)

    def test_host_snapshot_never_substitutes_process_activity(self):
        devices = [{"id": "0000:0e:00.0", "loadPercent": None}]
        with (
            patch.object(collector, "read_metrics", return_value=devices),
            patch.object(
                collector, "client_counters", side_effect=AssertionError("partial counters")
            ),
        ):
            result = collector.snapshot()
        self.assertIsNone(result["devices"][0]["loadPercent"])

    def test_atomic_publishing_exposes_complete_readable_samples(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "gpu-metrics.json"
            collector.publish(path, {"sampledAt": 0, "devices": []})
            errors = []
            stop = threading.Event()

            def reader():
                while not stop.is_set():
                    try:
                        json.loads(path.read_text())
                    except Exception as exc:
                        errors.append(exc)

            thread = threading.Thread(target=reader)
            thread.start()
            try:
                for sample in range(25):
                    collector.publish(path, {"sampledAt": sample, "devices": ["x" * 10_000]})
            finally:
                stop.set()
                thread.join()
            self.assertEqual(errors, [])
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)
            self.assertEqual(len(list(path.parent.iterdir())), 1)


if __name__ == "__main__":
    unittest.main()
