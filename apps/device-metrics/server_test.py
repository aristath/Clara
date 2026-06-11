import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import server


class CpuTest(unittest.TestCase):
    def test_parse_cpu_times_sums_total_and_idle(self):
        idle, total = server.parse_cpu_times("cpu 100 0 50 800 40 0 10 0 0 0")
        self.assertEqual(idle, 840)  # idle 800 + iowait 40
        self.assertEqual(total, 1000)

    def test_parse_cpu_times_without_iowait(self):
        idle, total = server.parse_cpu_times("cpu 10 0 10 80")
        self.assertEqual(idle, 80)
        self.assertEqual(total, 100)

    def test_cpu_percent_from_samples(self):
        # total +1000, idle +900 → 10% busy
        self.assertEqual(server.cpu_percent_from_samples((900, 1000), (1800, 2000)), 10.0)

    def test_cpu_percent_clamps_zero_total_delta(self):
        self.assertEqual(server.cpu_percent_from_samples((10, 100), (10, 100)), 0.0)


class MemTest(unittest.TestCase):
    def test_mem_percent_uses_available(self):
        text = "MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 250 kB\n"
        self.assertEqual(server.mem_percent_from_meminfo(text), 75.0)

    def test_mem_percent_handles_missing_total(self):
        self.assertEqual(server.mem_percent_from_meminfo("Foo: 1 kB\n"), 0.0)


class TempTest(unittest.TestCase):
    def test_max_temp_picks_hottest(self):
        self.assertEqual(server.max_temp_celsius(["42800\n", "55000\n"]), 55.0)

    def test_max_temp_skips_unparseable(self):
        self.assertEqual(server.max_temp_celsius(["bad", "41000"]), 41.0)

    def test_max_temp_none_when_empty(self):
        self.assertIsNone(server.max_temp_celsius([]))

    def test_temp_by_label_matches_case_insensitively(self):
        self.assertEqual(server.temp_by_label([("edge", 41000), ("Tctl", 48000)], "tctl"), 48.0)

    def test_temp_by_label_none_when_absent(self):
        self.assertIsNone(server.temp_by_label([("edge", 41000)], "pkg"))


class GpuBusyTest(unittest.TestCase):
    def test_idle_window_is_zero_busy(self):
        # the whole 200ms window was spent idle (RC6) → 0% busy
        self.assertEqual(server.gpu_busy_percent(1000, 1200, 200), 0.0)

    def test_no_idle_accumulated_is_full_busy(self):
        self.assertEqual(server.gpu_busy_percent(1000, 1000, 200), 100.0)

    def test_half_idle(self):
        self.assertEqual(server.gpu_busy_percent(1000, 1100, 200), 50.0)

    def test_clamps_and_handles_none(self):
        self.assertEqual(server.gpu_busy_percent(0, 999, 200), 0.0)  # over-idle clamps to 0
        self.assertIsNone(server.gpu_busy_percent(None, 10, 200))
        self.assertIsNone(server.gpu_busy_percent(0, 10, 0))


class VramTest(unittest.TestCase):
    def test_parse_sizes(self):
        self.assertEqual(server.parse_size_to_bytes("195040 KiB"), 195040 * 1024)
        self.assertEqual(server.parse_size_to_bytes("2 MiB"), 2 * 1024**2)
        self.assertEqual(server.parse_size_to_bytes("512"), 512)
        self.assertEqual(server.parse_size_to_bytes("garbage"), 0)

    def _fd(self, pdev, client, vram_kib):
        return f"drm-driver:\txe\ndrm-pdev:\t{pdev}\ndrm-client-id:\t{client}\ndrm-total-vram:\t{vram_kib} KiB\n"

    def test_sums_only_matching_pdev(self):
        texts = [
            self._fd("0000:03:00.0", "1", 100),
            self._fd("0000:0f:00.0", "2", 999),  # the iGPU — must be ignored
        ]
        self.assertEqual(server.vram_used_bytes_from_fdinfos(texts, "0000:03:00.0"), 100 * 1024)

    def test_dedupes_clients_across_fds(self):
        texts = [
            self._fd("0000:03:00.0", "7", 200),
            self._fd("0000:03:00.0", "7", 200),  # same client, second fd → counted once
            self._fd("0000:03:00.0", "8", 50),
        ]
        self.assertEqual(server.vram_used_bytes_from_fdinfos(texts, "0000:03:00.0"), 250 * 1024)

    def test_sums_multiple_vram_regions_per_client(self):
        text = "drm-pdev:\t0000:03:00.0\ndrm-client-id:\t1\ndrm-total-vram0:\t10 KiB\ndrm-total-vram1:\t5 KiB\n"
        self.assertEqual(server.vram_used_bytes_from_fdinfos([text], "0000:03:00.0"), 15 * 1024)


if __name__ == "__main__":
    unittest.main()
