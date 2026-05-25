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
    def test_temp_picks_hottest_zone(self):
        self.assertEqual(server.temp_from_zones(["42800\n", "55000\n"]), 55.0)

    def test_temp_skips_unparseable(self):
        self.assertEqual(server.temp_from_zones(["bad", "41000"]), 41.0)

    def test_temp_none_when_empty(self):
        self.assertIsNone(server.temp_from_zones([]))


if __name__ == "__main__":
    unittest.main()
