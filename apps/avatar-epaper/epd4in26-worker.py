#!/usr/bin/env python3
from __future__ import annotations

import base64
import json
import sys
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

WIDTH = 800
HEIGHT = 480
X_ALIGNMENT = 8
VENDOR_DIR = Path(__file__).resolve().parent / "vendor"


@dataclass(frozen=True)
class Rect:
    x: int
    y: int
    width: int
    height: int
    pixels: bytes


class Display:
    def __init__(self) -> None:
        sys.path.insert(0, str(VENDOR_DIR))
        from waveshare_epd import epd4in26

        self.epd = epd4in26.EPD()
        self.lock = threading.Lock()
        self.initialized = False
        self.mode = ""

    def ensure_initialized(self, activation: str) -> None:
        if self.initialized and self.mode == activation:
            return
        result = self.epd.init_4GRAY() if activation == "gray4" else self.epd.init()
        if result == -1:
            raise RuntimeError(f"epd4in26 init failed for {activation}")
        self.initialized = True
        self.mode = activation

    def update(self, rects: list[Rect], activation: str) -> None:
        if not rects:
            return
        with self.lock:
            self.ensure_initialized(activation)
            for rect in rects:
                if activation == "partial":
                    self.write_rect_partial_bw(rect)
                elif activation == "gray4":
                    self.write_rect_gray4(rect)
                else:
                    raise ValueError(f"unsupported display activation: {activation}")
            if activation == "partial":
                self.epd.TurnOnDisplay_Part()
            elif activation == "gray4":
                self.epd.TurnOnDisplay_4GRAY()

    def write_rect_gray4(self, rect: Rect) -> None:
        plane_black, plane_gray = gray4_to_planes(rect.pixels, rect.width, rect.height)

        self.epd.SetWindow(rect.x, rect.y + rect.height - 1, rect.x + rect.width - 1, rect.y)
        self.epd.SetCursor(rect.x, rect.y)

        self.epd.send_command(0x24)
        self.epd.send_data2(list(plane_black))

        self.epd.send_command(0x26)
        self.epd.send_data2(list(plane_gray))

    def write_rect_partial_bw(self, rect: Rect) -> None:
        plane = gray4_to_bw_plane(rect.pixels, rect.width, rect.height)

        self.epd.SetWindow(rect.x, rect.y + rect.height - 1, rect.x + rect.width - 1, rect.y)
        self.epd.SetCursor(rect.x, rect.y)

        self.epd.send_command(0x24)
        self.epd.send_data2(list(plane))


display: Display | None = None


def get_display() -> Display:
    global display
    if display is None:
        display = Display()
    return display


def gray4_to_planes(pixels: bytes, width: int, height: int) -> tuple[bytearray, bytearray]:
    if width % X_ALIGNMENT != 0:
        raise ValueError(f"rect width must be aligned to {X_ALIGNMENT} pixels")
    if len(pixels) != width * height:
        raise ValueError("gray4 payload size does not match rect dimensions")

    row_bytes = width // 8
    plane_black = bytearray(row_bytes * height)
    plane_gray = bytearray(row_bytes * height)

    for y in range(height):
        for byte_x in range(row_bytes):
            black_byte = 0
            gray_byte = 0
            for bit in range(8):
                level = pixels[y * width + byte_x * 8 + bit]
                if level > 3:
                    raise ValueError("gray4 pixels must use levels 0..3")

                # Node uses 0=white, 1=light gray, 2=dark gray, 3=black.
                # Waveshare's 4-gray path uses two 1-bit planes derived from
                # packed 2-bit codes: 3=white, 2=light, 1=dark, 0=black.
                code = 3 - level
                black_bit = 1 if code in (0, 2) else 0
                gray_bit = 1 if code in (0, 1) else 0
                black_byte = (black_byte << 1) | black_bit
                gray_byte = (gray_byte << 1) | gray_bit

            target = y * row_bytes + byte_x
            plane_black[target] = black_byte
            plane_gray[target] = gray_byte

    return plane_black, plane_gray


def gray4_to_bw_plane(pixels: bytes, width: int, height: int) -> bytearray:
    if width % X_ALIGNMENT != 0:
        raise ValueError(f"rect width must be aligned to {X_ALIGNMENT} pixels")
    if len(pixels) != width * height:
        raise ValueError("gray4 payload size does not match rect dimensions")

    bayer_4x4 = (
        0, 8, 2, 10,
        12, 4, 14, 6,
        3, 11, 1, 9,
        15, 7, 13, 5,
    )
    white_counts = (16, 11, 5, 0)
    row_bytes = width // 8
    plane = bytearray(row_bytes * height)

    for y in range(height):
        for byte_x in range(row_bytes):
            out = 0
            for bit in range(8):
                x = byte_x * 8 + bit
                level = pixels[y * width + x]
                if level > 3:
                    raise ValueError("gray4 pixels must use levels 0..3")
                threshold = bayer_4x4[(y % 4) * 4 + (x % 4)]
                white = 1 if threshold < white_counts[level] else 0
                out = (out << 1) | white

            plane[y * row_bytes + byte_x] = out

    return plane


def parse_rect(value: dict[str, Any]) -> Rect:
    try:
        x = int(value["x"])
        y = int(value["y"])
        width = int(value["width"])
        height = int(value["height"])
        pixels = base64.b64decode(str(value["gray4"]), validate=True)
    except Exception as exc:
        raise ValueError(f"invalid rect payload: {exc}") from exc

    if x < 0 or y < 0 or width <= 0 or height <= 0:
        raise ValueError("rect coordinates and dimensions must be positive")
    if x % X_ALIGNMENT != 0 or width % X_ALIGNMENT != 0:
        raise ValueError(f"rect x and width must be aligned to {X_ALIGNMENT} pixels")
    if x + width > WIDTH or y + height > HEIGHT:
        raise ValueError("rect must fit inside the 800x480 panel")
    if len(pixels) != width * height:
        raise ValueError("gray4 payload size does not match rect dimensions")
    return Rect(x=x, y=y, width=width, height=height, pixels=pixels)


def handle(command: dict[str, Any]) -> dict[str, Any]:
    if command.get("type") != "update":
        raise ValueError("unsupported command type")
    if command.get("width") != WIDTH or command.get("height") != HEIGHT:
        raise ValueError("command dimensions must be 800x480")
    rect_values = command.get("rects")
    if not isinstance(rect_values, list):
        raise ValueError("rects must be a list")
    activation = str(command.get("activation", "partial"))
    if activation not in ("partial", "gray4"):
        raise ValueError("activation must be partial or gray4")
    rects = [parse_rect(item) for item in rect_values]
    get_display().update(rects, activation)
    return {"ok": True, "rects": len(rects), "activation": activation}


def main() -> int:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        command_id: Any = None
        try:
            command = json.loads(line)
            command_id = command.get("id")
            response = handle(command)
            response["id"] = command_id
        except Exception as exc:
            response = {"id": command_id, "ok": False, "error": str(exc)}
        print(json.dumps(response, separators=(",", ":")), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
