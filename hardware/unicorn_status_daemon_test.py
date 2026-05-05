import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from unicorn_status_daemon import (
    COLORS,
    attached_hat_product,
    center_pixels,
    MAX_DEBUG_BRIGHTNESS,
    MIN_VISIBLE_BRIGHTNESS,
    TOKEN_TTL_SECONDS,
    TokenPixelAllocator,
    parse_sse,
    probe_import,
    Renderer,
    PixelLease,
    HEARTBEAT_STALE_SECONDS,
    render_lease,
    SimDriver,
    stream_url,
)


class TokenPixelAllocatorTest(unittest.TestCase):
    def test_allocates_one_distinct_pixel_per_token_until_ttl_expires(self):
        allocator = TokenPixelAllocator(4, 4, ttl_seconds=TOKEN_TTL_SECONDS)

        self.assertEqual(allocator.allocate(3, (0, 255, 180), now=0.0), 3)
        first_pixels = set(allocator.leases)
        self.assertEqual(len(first_pixels), 3)

        self.assertEqual(allocator.allocate(7, (180, 0, 255), now=1.0), 7)
        second_pixels = set(allocator.leases) - first_pixels
        self.assertEqual(len(second_pixels), 7)
        self.assertFalse(first_pixels & second_pixels)

        allocator.release_expired(2.0)
        self.assertFalse(first_pixels & set(allocator.leases))
        self.assertTrue(second_pixels <= set(allocator.leases))

        allocator.release_expired(3.0)
        self.assertEqual(allocator.leases, {})

    def test_reserves_specific_pixels_for_status_indicators(self):
        allocator = TokenPixelAllocator(8, 8, ttl_seconds=2.0)
        self.assertEqual(allocator.reserve([(3, 3), (4, 3), (3, 4), (4, 4)], COLORS["idle"], now=0.0), 4)
        self.assertEqual(set(allocator.leases), {(3, 3), (4, 3), (3, 4), (4, 4)})

    def test_drops_new_tokens_when_matrix_is_full(self):
        allocator = TokenPixelAllocator(2, 2, ttl_seconds=2.0)
        self.assertEqual(allocator.allocate(10, (255, 255, 255), now=0.0), 4)
        self.assertEqual(len(allocator.leases), 4)
        self.assertEqual(allocator.allocate(1, (255, 0, 0), now=1.0), 0)


class SseParsingTest(unittest.TestCase):
    def test_parses_activity_envelopes(self):
        payloads = list(parse_sse([
            ": connected\n",
            "id: 12\n",
            "event: llm.token\n",
            'data: {"type":"llm.token","event":{"text":"hi"}}\n',
            "\n",
        ]))
        self.assertEqual(payloads[0]["seq"], 12)
        self.assertEqual(payloads[0]["event"]["text"], "hi")

    def test_stream_url_adds_since(self):
        self.assertEqual(
            stream_url("http://localhost:3000/api/activity/stream?x=1", 42),
            "http://localhost:3000/api/activity/stream?x=1&since=42",
        )


class BrightnessTest(unittest.TestCase):
    def test_visible_brightness_is_minimum_nonzero_byte_step(self):
        self.assertEqual(MIN_VISIBLE_BRIGHTNESS, 1.0 / 255.0)
        self.assertEqual(MAX_DEBUG_BRIGHTNESS, 0.2)

    def test_nonzero_palette_channels_survive_minimum_brightness_truncation(self):
        for name, color in COLORS.items():
            with self.subTest(name=name):
                self.assertTrue(any(channel == 255 for channel in color))
                for channel in color:
                    if channel:
                        self.assertEqual(int(channel * MIN_VISIBLE_BRIGHTNESS), 1)


class DriverProbeTest(unittest.TestCase):
    def test_probe_import_returns_false_for_missing_module(self):
        self.assertFalse(probe_import("definitely_missing_unicorn_module"))


class HatDetectionTest(unittest.TestCase):
    def test_attached_hat_product_returns_string(self):
        self.assertIsInstance(attached_hat_product(), str)


class RendererTest(unittest.TestCase):
    def test_heartbeat_lights_center_pixels_on_classic_hat(self):
        renderer = Renderer(SimDriver(width=8, height=8))
        now = 100.0
        original = time_monotonic_patch(now)
        self.addCleanup(original)
        renderer.handle({"event": {"type": "system.heartbeat"}})
        self.assertEqual(set(renderer.heartbeat_layer(now)), {(3, 3), (4, 3), (3, 4), (4, 4)})
        self.assertEqual(renderer.heartbeat_layer(now + HEARTBEAT_STALE_SECONDS + 1), {})

    def test_center_pixels_handles_odd_and_even_shapes(self):
        self.assertEqual(center_pixels(1, 1), [(0, 0)])
        self.assertEqual(center_pixels(8, 8), [(3, 3), (4, 3), (3, 4), (4, 4)])

    def test_classic_status_uses_corner_anchors(self):
        renderer = Renderer(SimDriver(width=8, height=8))
        renderer.set_status("error")
        self.assertEqual(renderer.status_pixel(0.0, set()), ((0, 7), COLORS["error"]))

    def test_pipeline_activity_updates_status_and_tokens(self):
        renderer = Renderer(SimDriver(width=8, height=8))
        renderer.handle({"event": {"type": "pipeline.started"}})
        self.assertEqual(renderer.status, "prefill")

        renderer.handle({"event": {"type": "pipeline.step.token"}})
        self.assertTrue(any(lease.color == COLORS["pipeline"] for lease in renderer.allocator.leases.values()))

        renderer.handle({"event": {"type": "pipeline.finished"}})
        self.assertEqual(renderer.status, "success")

    def test_breath_effect_fades_in_and_out(self):
        lease = PixelLease(color=(0, 255, 0), started_at=10.0, expires_at=12.0, effect="breath")
        self.assertEqual(render_lease(lease, 10.0), (0, 0, 0))
        self.assertEqual(render_lease(lease, 11.0), (0, 255, 0))
        self.assertEqual(render_lease(lease, 12.0), (0, 0, 0))


def time_monotonic_patch(value: float):
    import unicorn_status_daemon

    original = unicorn_status_daemon.time.monotonic
    unicorn_status_daemon.time.monotonic = lambda: value

    def restore():
        unicorn_status_daemon.time.monotonic = original

    return restore


if __name__ == "__main__":
    unittest.main()
