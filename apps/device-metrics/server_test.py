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


class NvidiaSmiTest(unittest.TestCase):
    def test_full_line_parses_all_fields(self):
        # util%, used MiB, total MiB, gpu °C, mem °C
        self.assertEqual(
            server.parse_nvidia_smi("37, 12288, 24576, 63, 70"),
            {"gpu_pct": 37.0, "vram_pct": 50.0, "gpu_temp": 63.0, "vram_temp": 70.0},
        )

    def test_memory_temp_na_degrades_to_none(self):
        # consumer GeForce cards report temperature.memory as N/A
        result = server.parse_nvidia_smi("4, 15767, 24576, 47, N/A")
        self.assertIsNone(result["vram_temp"])
        self.assertEqual(result["gpu_pct"], 4.0)
        self.assertEqual(result["vram_pct"], round(100 * 15767 / 24576, 1))
        self.assertEqual(result["gpu_temp"], 47.0)

    def test_zero_total_avoids_divide_by_zero(self):
        self.assertIsNone(server.parse_nvidia_smi("0, 0, 0, 40, N/A")["vram_pct"])

    def test_missing_or_empty_input_is_all_none(self):
        for text in (None, "", "   "):
            self.assertEqual(
                server.parse_nvidia_smi(text),
                {"gpu_pct": None, "vram_pct": None, "gpu_temp": None, "vram_temp": None},
            )

    def test_partial_line_fills_present_fields_only(self):
        # only util + used present (no total) → vram_pct can't be computed
        result = server.parse_nvidia_smi("12, 8000")
        self.assertEqual(result["gpu_pct"], 12.0)
        self.assertIsNone(result["vram_pct"])
        self.assertIsNone(result["gpu_temp"])


if __name__ == "__main__":
    unittest.main()
