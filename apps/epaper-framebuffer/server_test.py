import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import server as epaper


class FramebufferTest(unittest.TestCase):
    def test_converts_palette_indices_to_rgb(self):
        framebuffer = bytes([0, 1, 2, 3, 4, 5]) * (epaper.FRAMEBUFFER_BYTES // 6)
        framebuffer += bytes([1]) * (epaper.FRAMEBUFFER_BYTES - len(framebuffer))

        image = epaper.framebuffer_to_image(framebuffer)

        self.assertEqual(image.size, (400, 600))
        self.assertEqual(image.getpixel((0, 0)), (0, 0, 0))
        self.assertEqual(image.getpixel((1, 0)), (255, 255, 255))
        self.assertEqual(image.getpixel((2, 0)), (0, 255, 0))
        self.assertEqual(image.getpixel((3, 0)), (0, 0, 255))
        self.assertEqual(image.getpixel((4, 0)), (255, 0, 0))
        self.assertEqual(image.getpixel((5, 0)), (255, 255, 0))

    def test_rejects_wrong_size(self):
        with self.assertRaisesRegex(ValueError, "exactly"):
            epaper.framebuffer_to_image(bytes([1]))

    def test_rejects_invalid_palette_value(self):
        framebuffer = bytearray([1]) * epaper.FRAMEBUFFER_BYTES
        framebuffer[42] = 9

        with self.assertRaisesRegex(ValueError, "invalid palette"):
            epaper.framebuffer_to_image(bytes(framebuffer))


if __name__ == "__main__":
    unittest.main()
