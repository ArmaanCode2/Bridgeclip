"""
Colours and a board picture for Long-form's Style workspace, run with BridgeClip's engine Python.

    palette.py colours <image> [--count 6]
        The picture's main colours, most common first. Prints {"colours": [{"hex": "#1a2b3c", "share": 0.31}, ...]}.
    palette.py board <out.png> <image> [<image> ...]
        One picture of the reference board: every image as a thumbnail in a grid, 1600 px wide, in the order given.
        One that can't be read is left out. Prints {"ok": true, "width": W, "height": H, "skipped": N}.

A seeded k-means on a small copy of the picture, so the same picture always gives the same colours.
Pillow and numpy only; nothing is downloaded.
"""

import argparse
import json
import sys

import numpy as np
from PIL import Image

MAX_SIDE = 160
BOARD_WIDTH = 1600
GAP = 12
# As many as a board holds (style-refs.ts). Past 24 the thumbnails get smaller, so the sheet stays readable.
MAX_BOARD = 60
# A small file can hold a huge picture: past this, decoding it would take gigabytes.
MAX_PIXELS = 60_000_000


def fail(message):
    print(json.dumps({"error": message}))
    sys.exit(1)


def load(path, side):
    """The picture shrunk to fit side × side, checked for size before it is decoded; ValueError when it can't be read."""
    try:
        image = Image.open(path)
        if image.width * image.height > MAX_PIXELS:
            raise ValueError("the picture is too large to read")
        image.draft("RGB", (side, side))  # JPEGs decode straight at a smaller size
        image.thumbnail((side, side))
    except Exception as error:  # noqa: BLE001 - any unreadable picture is the same answer
        raise ValueError(f"could not open the picture: {error}") from error
    return image


def colours(path, count):
    try:
        image = load(path, MAX_SIDE).convert("RGBA")
    except ValueError as error:
        fail(str(error))
    pixels = np.asarray(image, dtype=np.float32).reshape(-1, 4)
    pixels = pixels[pixels[:, 3] > 127][:, :3]  # transparent pixels don't count
    if len(pixels) == 0:
        return []
    count = max(1, min(count, len(pixels)))
    rng = np.random.default_rng(7)
    centres = pixels[rng.choice(len(pixels), size=count, replace=False)]
    for _ in range(25):
        distances = ((pixels[:, None, :] - centres[None, :, :]) ** 2).sum(axis=2)
        labels = distances.argmin(axis=1)
        moved = np.array([pixels[labels == k].mean(axis=0) if np.any(labels == k) else centres[k] for k in range(count)])
        if np.allclose(moved, centres, atol=0.5):
            break
        centres = moved
    shares = np.bincount(labels, minlength=count) / len(pixels)
    order = np.argsort(-shares)
    result = []
    for k in order:
        if shares[k] < 0.01:
            continue
        r, g, b = (int(round(v)) for v in centres[k])
        result.append({"hex": f"#{r:02x}{g:02x}{b:02x}", "share": round(float(shares[k]), 3)})
    return result


def board(out, paths):
    paths = paths[:MAX_BOARD]
    columns = 4 if len(paths) <= 24 else 6
    side = (BOARD_WIDTH - GAP) // columns - GAP
    thumbs = []
    for path in paths:
        try:
            thumbs.append(load(path, side).convert("RGB"))
        except (ValueError, OSError):
            continue
    if not thumbs:
        fail("no pictures to put on the board")
    rows = (len(thumbs) + columns - 1) // columns
    height = GAP + rows * (side + GAP)
    sheet = Image.new("RGB", (BOARD_WIDTH, height), (18, 18, 22))
    for index, thumb in enumerate(thumbs):
        x = GAP + (index % columns) * (side + GAP) + (side - thumb.width) // 2
        y = GAP + (index // columns) * (side + GAP) + (side - thumb.height) // 2
        sheet.paste(thumb, (x, y))
    sheet.save(out, "PNG")
    return {"ok": True, "width": BOARD_WIDTH, "height": height, "skipped": len(paths) - len(thumbs)}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    find = sub.add_parser("colours")
    find.add_argument("image")
    find.add_argument("--count", type=int, default=6)
    make = sub.add_parser("board")
    make.add_argument("out")
    make.add_argument("images", nargs="+")
    args = parser.parse_args()
    if args.command == "colours":
        print(json.dumps({"colours": colours(args.image, max(1, min(args.count, 12)))}))
    else:
        print(json.dumps(board(args.out, args.images)))


if __name__ == "__main__":
    main()
