"""Slideshow timing, fit, refresh and bounded-cache contracts."""

import hashlib
import io
import json
import tempfile
import unittest
from itertools import pairwise
from pathlib import Path
from unittest.mock import patch

from gallery import Gallery, cover_geometry


class GalleryTests(unittest.TestCase):
    def test_cover_fills_without_stretching_and_pans(self):
        for w, h, pw, ph in [(1920, 1080, 1000, 2000), (1080, 1920, 2000, 1000)]:
            scale, x, y = cover_geometry(w, h, pw, ph)
            self.assertGreaterEqual(pw * scale, w)
            self.assertGreaterEqual(ph * scale, h)
            self.assertLessEqual(x, 0)
            self.assertLessEqual(y, 0)
            self.assertGreaterEqual(x + pw * scale, w)
            self.assertGreaterEqual(y + ph * scale, h)
            self.assertNotEqual((scale, x, y), cover_geometry(w, h, pw, ph, 1))

    def test_motion_explores_both_axes_and_zoom_varies_smoothly_without_borders(self):
        positions = []
        zooms = []
        for i in range(2001):
            phase = i * 0.05
            scale, x, y = cover_geometry(1920, 1080, 2000, 2000, phase)
            positions.append((-x / (2000 * scale - 1920), -y / (2000 * scale - 1080)))
            zooms.append(scale / (1920 / 2000))
            self.assertLessEqual(x, 1e-8)
            self.assertLessEqual(y, 1e-8)
            self.assertGreaterEqual(x + 2000 * scale, 1920 - 1e-8)
            self.assertGreaterEqual(y + 2000 * scale, 1080 - 1e-8)
        for axis in (0, 1):
            self.assertLess(min(p[axis] for p in positions), 0.001)
            self.assertGreater(max(p[axis] for p in positions), 0.999)
        directions = {(b[0] > a[0], b[1] > a[1]) for a, b in pairwise(positions)}
        self.assertEqual(directions, {(False, False), (False, True), (True, False), (True, True)})
        self.assertGreater(max(zooms) - min(zooms), 0.099)
        self.assertTrue(all(1.08 - 1e-8 <= z <= 1.18 + 1e-8 for z in zooms))
        for phase in [0, 1, 10, 100]:
            a = cover_geometry(1920, 1080, 2000, 2000, phase)
            b = cover_geometry(1920, 1080, 2000, 2000, phase + 1e-5)
            self.assertLess(max(abs(x - y) for x, y in zip(a, b, strict=True)), 0.02)

    def test_keeps_only_current_images_and_refreshes_without_redownloading(self):
        data = b"synthetic image bytes"
        sha = hashlib.sha256(data).hexdigest()
        current = [{"id": f"image-{n}", "sha256": sha} for n in range(5)]
        with tempfile.TemporaryDirectory() as directory:
            gallery = Gallery({"token": "test" * 10}, directory)

            def response(suffix=""):
                return io.BytesIO(data if suffix else json.dumps({"items": current}).encode())

            with patch.object(gallery, "request", side_effect=response) as request:
                frames = gallery.sync()
                self.assertEqual(len(frames), 5)
                self.assertEqual(request.call_count, 6)
                request.reset_mock()
                gallery.sync()
                self.assertEqual(request.call_count, 1)
                current[:] = current[1:]
                gallery.sync()
                self.assertEqual(len(list(gallery.directory.iterdir())), 4)
                self.assertFalse(Path(frames[0]["path"]).exists())

    def test_invalid_or_changed_images_never_enter_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            gallery = Gallery({"token": "test" * 10}, directory)
            for identity in ["../escape", "safe"]:
                manifest = {"items": [{"id": identity, "sha256": "a" * 64}]}
                with (
                    patch.object(
                        gallery,
                        "request",
                        side_effect=lambda suffix="", manifest=manifest: io.BytesIO(
                            b"wrong bytes" if suffix else json.dumps(manifest).encode()
                        ),
                    ),
                    self.assertRaises(ValueError),
                ):
                    gallery.sync()
                self.assertEqual(list(gallery.directory.iterdir()), [])
