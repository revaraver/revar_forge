"""Run python artwork/busy-frames.py to regenerate the busy indicator mask."""
from math import cos, hypot, radians, sin, tau
from pathlib import Path
from struct import pack
from zlib import compress, crc32

SIZE, PULSE, TURNS = 56, 14, 16
HEIGHT = SIZE * (1 + PULSE + TURNS)
SCALE = SIZE / 14
# Each PNG scanline starts with filter 0, followed by white + alpha pairs.
STRIDE = 1 + 2 * SIZE
pixels = bytearray((b'\0' + b'\xff\0' * SIZE) * HEIGHT)
offsets = [((i + 0.5) / 16 - 0.5) / SCALE for i in range(16)]


def paint(frame, distance, opacity=1):
    for row in range(SIZE):
        y = (row + 0.5) / SCALE
        for col in range(SIZE):
            x = (col + 0.5) / SCALE
            d = distance(x, y)
            if d > 0.71 / SCALE:
                continue
            # Supersample only pixels within a half diagonal of the edge.
            coverage = 1
            if d > -0.71 / SCALE:
                coverage = sum(distance(x + dx, y + dy) <= 0
                               for dx in offsets for dy in offsets) / len(offsets)**2
            pixels[(frame * SIZE + row) * STRIDE + 2 * col + 2] = round(255 * opacity * coverage)


def spinner(angle):
    c, s = cos(angle), sin(angle)
    radius, half_width = 5.25, 1.35 / 2
    cap_x, cap_y = radius * cos(radians(36)), radius * sin(radians(36))

    def distance(x, y):
        # Align the gap with +X and fold both round caps onto the upper half.
        x, y = x - 7, y - 7
        u, v = c * x + s * y, abs(c * y - s * x)
        if v * cap_x < u * cap_y:
            return hypot(u - cap_x, v - cap_y) - half_width
        return abs(hypot(x, y) - radius) - half_width

    return distance


def chunk(kind, data):
    body = kind + data
    return pack('>I', len(data)) + body + pack('>I', crc32(body))


def pulse(phase):
    # Original 1.4s CSS pulse: opacity .22 → 1 at 30% → .22, ease-in-out.
    x = phase / .3 if phase < .3 else (1 - phase) / .7
    lo, hi = 0., 1.
    for _ in range(16):
        t = (lo + hi) / 2
        if 3 * t * (1 - t) * (.42 + .16 * t) + t**3 < x:
            lo = t
        else:
            hi = t
    return .22 + .78 * t**2 * (3 - 2 * t)


dots = [(4.5, 4.5), (9.5, 4.5), (4.5, 9.5), (9.5, 9.5)]
for frame in range(1 + PULSE):
    for i, (cx, cy) in enumerate(dots):
        opacity = pulse((frame - 1 - 2 * i) % PULSE / PULSE) if frame else 1
        paint(frame, lambda x, y: hypot(x - cx, y - cy) - 1.6, opacity)
for i in range(TURNS):
    paint(1 + PULSE + i, spinner(radians(-45) + tau * i / TURNS))

header = pack('>IIBBBBB', SIZE, HEIGHT, 8, 4, 0, 0, 0)
output = Path(__file__).resolve().parents[1] / 'src' / 'busy-frames.png'
size = output.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
                          + chunk(b'IDAT', compress(pixels, 9)) + chunk(b'IEND', b''))
print(f'{output.name}: {SIZE}x{HEIGHT}, {HEIGHT // SIZE} frames, {size} bytes')
