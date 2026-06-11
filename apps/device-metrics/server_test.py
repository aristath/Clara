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


PDEV = "0000:03:00.0"


def fd(pdev=PDEV, client="1", vram_kib=0, engines=None):
    lines = [f"drm-driver:\txe", f"drm-pdev:\t{pdev}", f"drm-client-id:\t{client}"]
    if vram_kib:
        lines.append(f"drm-total-vram:\t{vram_kib} KiB")
    for cls, ns in (engines or {}).items():
        lines.append(f"drm-engine-{cls}:\t{ns} ns")
    return "\n".join(lines) + "\n"


class VramTest(unittest.TestCase):
    def test_parse_sizes(self):
        self.assertEqual(server.parse_size_to_bytes("195040 KiB"), 195040 * 1024)
        self.assertEqual(server.parse_size_to_bytes("2 MiB"), 2 * 1024**2)
        self.assertEqual(server.parse_size_to_bytes("512"), 512)
        self.assertEqual(server.parse_size_to_bytes("garbage"), 0)

    def test_vram_sums_only_matching_pdev(self):
        clients = server.aggregate_drm_clients(
            [fd(client="1", vram_kib=100), fd(pdev="0000:0f:00.0", client="2", vram_kib=999)], PDEV
        )
        self.assertEqual(server.drm_vram_used_bytes(clients), 100 * 1024)

    def test_vram_dedupes_clients_across_fds(self):
        clients = server.aggregate_drm_clients(
            [fd(client="7", vram_kib=200), fd(client="7", vram_kib=200), fd(client="8", vram_kib=50)], PDEV
        )
        self.assertEqual(server.drm_vram_used_bytes(clients), 250 * 1024)


class GpuUtilTest(unittest.TestCase):
    def test_parse_ns(self):
        self.assertEqual(server.parse_ns("352138547 ns"), 352138547)
        self.assertEqual(server.parse_ns("bad"), 0)

    def test_busiest_engine_over_wall_time(self):
        # one client, compute engine ran 100ms of a 200ms window → 50%
        c0 = server.aggregate_drm_clients([fd(client="1", engines={"compute": 0})], PDEV)
        c1 = server.aggregate_drm_clients([fd(client="1", engines={"compute": 100_000_000})], PDEV)
        self.assertEqual(server.gpu_util_percent(c0, c1, 200_000_000), 50.0)

    def test_reports_busiest_class_and_sums_clients(self):
        c0 = server.aggregate_drm_clients(
            [fd(client="1", engines={"compute": 0, "gfx": 0}), fd(client="2", engines={"compute": 0})], PDEV
        )
        c1 = server.aggregate_drm_clients(
            [fd(client="1", engines={"compute": 60_000_000, "gfx": 200_000_000}),
             fd(client="2", engines={"compute": 60_000_000})], PDEV
        )
        # gfx 200ms/200ms = 100% beats compute (60+60=120ms → 60%)
        self.assertEqual(server.gpu_util_percent(c0, c1, 200_000_000), 100.0)

    def test_matched_but_idle_client_is_zero(self):
        # client present in both snapshots, engine ns unchanged → 0%, not a spike
        c0 = server.aggregate_drm_clients([fd(client="1", engines={"compute": 5_000_000})], PDEV)
        c1 = server.aggregate_drm_clients([fd(client="1", engines={"compute": 5_000_000})], PDEV)
        self.assertEqual(server.gpu_util_percent(c0, c1, 200_000_000), 0.0)

    def test_new_client_not_counted_as_delta(self):
        # a client that only appears in the second snapshot must NOT count its
        # whole cumulative ns as a one-window delta (the bug that read 100%).
        c0 = server.aggregate_drm_clients([], PDEV)
        c1 = server.aggregate_drm_clients([fd(client="9", engines={"compute": 10_000_000_000})], PDEV)
        self.assertIsNone(server.gpu_util_percent(c0, c1, 200_000_000))

    def test_none_without_clients(self):
        self.assertIsNone(server.gpu_util_percent({}, {}, 200_000_000))


if __name__ == "__main__":
    unittest.main()
