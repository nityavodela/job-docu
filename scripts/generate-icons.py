#!/usr/bin/env python3
"""Generate the committed Work log PNG icons using only Python's standard library."""

from pathlib import Path
import math
import struct
import zlib


ROOT = Path(__file__).resolve().parents[1] / "public"
PINK = (244, 184, 204, 255)
BACKGROUND = (17, 17, 17, 255)
SUPERSAMPLE = 4


def paint_line(pixels: bytearray, width: int, height: int, factor: float,
               start: tuple[float, float], end: tuple[float, float],
               thickness: float) -> None:
    x1, y1 = (coordinate * factor for coordinate in start)
    x2, y2 = (coordinate * factor for coordinate in end)
    radius = thickness * factor / 2
    min_x = max(0, math.floor(min(x1, x2) - radius - 1))
    max_x = min(width - 1, math.ceil(max(x1, x2) + radius + 1))
    min_y = max(0, math.floor(min(y1, y2) - radius - 1))
    max_y = min(height - 1, math.ceil(max(y1, y2) + radius + 1))
    dx, dy = x2 - x1, y2 - y1
    length_squared = dx * dx + dy * dy
    radius_squared = radius * radius

    for y in range(min_y, max_y + 1):
        py = y + 0.5
        for x in range(min_x, max_x + 1):
            px = x + 0.5
            projection = ((px - x1) * dx + (py - y1) * dy) / length_squared
            projection = max(0.0, min(1.0, projection))
            nearest_x = x1 + projection * dx
            nearest_y = y1 + projection * dy
            if (px - nearest_x) ** 2 + (py - nearest_y) ** 2 <= radius_squared:
                offset = (y * width + x) * 4
                pixels[offset:offset + 4] = bytes(PINK)


def paint_ring(pixels: bytearray, width: int, height: int, factor: float) -> None:
    center = 256 * factor
    radius = 100 * factor
    half_stroke = 8 * factor
    inner_squared = (radius - half_stroke) ** 2
    outer_squared = (radius + half_stroke) ** 2
    left = max(0, math.floor(center - radius - half_stroke - 1))
    right = min(width - 1, math.ceil(center + radius + half_stroke + 1))
    top = max(0, math.floor(center - radius - half_stroke - 1))
    bottom = min(height - 1, math.ceil(center + radius + half_stroke + 1))

    for y in range(top, bottom + 1):
        dy = y + 0.5 - center
        for x in range(left, right + 1):
            dx = x + 0.5 - center
            distance_squared = dx * dx + dy * dy
            if inner_squared <= distance_squared <= outer_squared:
                offset = (y * width + x) * 4
                pixels[offset:offset + 4] = bytes(PINK)


def png_chunk(kind: bytes, data: bytes) -> bytes:
    content = kind + data
    return struct.pack(">I", len(data)) + content + struct.pack(">I", zlib.crc32(content) & 0xFFFFFFFF)


def render_icon(size: int, filename: str) -> None:
    width = height = size * SUPERSAMPLE
    factor = width / 512
    pixels = bytearray(bytes(BACKGROUND) * (width * height))
    paint_ring(pixels, width, height, factor)
    paint_line(pixels, width, height, factor, (256, 256), (256, 180), 18)
    paint_line(pixels, width, height, factor, (256, 128), (256, 144), 12)

    rows = bytearray()
    samples = SUPERSAMPLE * SUPERSAMPLE
    for y in range(size):
        rows.append(0)
        for x in range(size):
            sums = [0, 0, 0]
            for sub_y in range(SUPERSAMPLE):
                source_y = y * SUPERSAMPLE + sub_y
                for sub_x in range(SUPERSAMPLE):
                    source_x = x * SUPERSAMPLE + sub_x
                    offset = (source_y * width + source_x) * 4
                    for channel in range(3):
                        sums[channel] += pixels[offset + channel]
            rows.extend(channel_sum // samples for channel_sum in sums)
            rows.append(255)

    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    contents = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", header)
    contents += png_chunk(b"IDAT", zlib.compress(bytes(rows), level=9))
    contents += png_chunk(b"IEND", b"")
    (ROOT / filename).write_bytes(contents)
    print(f"Wrote {filename} ({size}x{size})")


def main() -> None:
    ROOT.mkdir(parents=True, exist_ok=True)
    for size, filename in (
        (180, "icon-180.png"),
        (192, "icon-192.png"),
        (512, "icon-512.png"),
        (512, "icon-maskable-512.png"),
        (32, "favicon.png"),
    ):
        render_icon(size, filename)


if __name__ == "__main__":
    main()
