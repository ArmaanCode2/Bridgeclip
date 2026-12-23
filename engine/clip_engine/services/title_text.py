"""
Title Text - fits a title or banner to the frame, in any script.

The bundled title font has Latin and Cyrillic letters. Pillow draws a box
for any other letter, and it can't join Hindi or Arabic letters at all, so such a
text is drawn by FFmpeg's caption renderer (libass), which uses the computer's own
fonts and shapes them (BUG-224). A title that fits and has only known letters
looks exactly as before.
"""

import logging
import math
import os
import re
import tempfile
import unicodedata
from typing import Callable, Optional

from PIL import Image, ImageChops, ImageDraw

from clip_engine.services.media_process import run_media

logger = logging.getLogger(__name__)

# Pictures, flags, skin tones and keycap marks, with the joiner between two of them: no title font has them in one
# colour. The same joiner inside a Sinhala, Nepali or Hindi word belongs to the word.
_EMOJI = re.compile(
    "\u200D?(?:[\U0001F000-\U0001FAFF\U0001FB00-\U0001FFFD\u2600-\u27BF\u2B05-\u2B07\u2B1B\u2B1C\u2B50\u2B55"
    "\u231A\u231B\u23E9-\u23F3\u23F8-\u23FA\u20E3\uFE0E\uFE0F\U000E0020-\U000E007F]\u200D?)+")
# Two lines get this much smaller before a third is used; below MIN_SCALE words are broken instead.
TWO_LINE_SCALE = 0.75
MIN_SCALE = 0.5
MAX_CANVAS_WIDTH = 8000

Lines = list[str]


def without_emoji(text: str) -> str:
    """The text without emoji, on one line with single spaces."""
    return " ".join(_EMOJI.sub(" ", text).split())


def has_letters(font, text: str) -> bool:
    """Whether the font can draw every character: a missing one is drawn as the font's own "no such letter" box."""
    size = max(8, int(getattr(font, "size", 16))) * 3

    def drawn(char: str) -> bytes:
        image = Image.new("L", (size, size))
        ImageDraw.Draw(image).text((size // 3, size // 4), char, font=font, fill=255)
        return image.tobytes()

    box = drawn("\U0010FFFD")
    return all(char.isspace() or unicodedata.category(char) == "Cf" or drawn(char) != box
               for char in set(unicodedata.normalize("NFC", text)))


def _clusters(text: str) -> list[str]:
    """Characters with the marks that belong to them, for text that is broken between letters."""
    clusters: list[str] = []
    for char in text:
        if clusters and (unicodedata.category(char) in ("Mn", "Mc", "Me") or unicodedata.combining(char)
                         # The joiner makes one letter of the two beside it.
                         or char == "\u200d" or clusters[-1].endswith("\u200d")
                         # Closing marks never start a line.
                         or char in "，。、！？；：）」』】》…,.!?;:)"):
            clusters[-1] += char
        else:
            clusters.append(char)
    return clusters


def _rough_width(text: str) -> float:
    return sum(0 if unicodedata.combining(c) else 2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)


def _balanced(units: list[str], joiner: str, count: int, width: Callable[[str], float]) -> Optional[Lines]:
    """The units on `count` lines, with the widest line as short as it can be."""
    if len(units) < count:
        return None
    ends = [0.0]
    for unit in units:
        ends.append(ends[-1] + width(unit) + (width(joiner) if joiner else 0))
    total = len(units)
    if count == 2:
        cuts = min(((i,) for i in range(1, total)), key=lambda c: max(ends[c[0]], ends[-1] - ends[c[0]]))
    else:
        cuts = min(((i, j) for i in range(1, total - 1) for j in range(i + 1, total)),
                   key=lambda c: max(ends[c[0]], ends[c[1]] - ends[c[0]], ends[-1] - ends[c[1]]))
    edges = (0, *cuts, total)
    return [joiner.join(units[a:b]) for a, b in zip(edges, edges[1:])]


def layouts(words: list[str], usual: Lines, width: Callable[[str], float] = _rough_width) -> list[Lines]:
    """The ways to set the title, best first: as usual, two even lines, three. After those, broken inside
    words, which is the only way for text without spaces (Chinese, Japanese)."""
    options: list[Optional[Lines]] = [usual, _balanced(words, " ", 2, width), _balanced(words, " ", 3, width)]
    letters = _clusters(" ".join(words))
    options += [_balanced(letters, "", 2, width), _balanced(letters, "", 3, width)]
    found: list[Lines] = []
    for lines in options:
        lines = [line.strip() for line in lines or []]
        if lines and all(lines) and lines not in found:
            found.append(lines)
    return found


def choose(options: list[Lines], widths: list[float], limit: float) -> tuple[int, float]:
    """The option to use, and how much smaller its letters must be to stay inside `limit`."""
    text = " ".join(options[0])

    def scale(index: int) -> float:
        return min(1.0, limit / max(1.0, widths[index]))

    def best_of(indexes: list[int]) -> tuple[int, float]:
        for index in indexes:
            if scale(index) >= (TWO_LINE_SCALE if len(options[index]) == 2 and index else 1.0):
                return index, scale(index)
        best = max(indexes, key=lambda index: (scale(index), -index))
        return best, scale(best)

    # Whole words first; a word is broken only when its letters would become too small to read.
    whole = [index for index, lines in enumerate(options) if " ".join(lines) == text]
    index, fit = best_of(whole)
    broken = [other for other in range(len(options)) if other not in whole]
    if broken and fit < (1.0 if " " not in text else MIN_SCALE):
        return best_of(broken)
    return index, fit


def shaped_lines(lines: Lines, line_height: int, folder: str, ass_filter: Callable[[str], str]) -> Optional[list[Image.Image]]:
    """Each line drawn by libass with the computer's fonts, as a mask cut to its width.

    All masks have one height, with the letters at the same place in it. None when that
    failed or no installed font has the letters: a box is never drawn.
    """
    width = min(MAX_CANVAS_WIDTH, math.ceil((max(_rough_width(line) for line in lines) * 0.6 + 4) * line_height))
    band = line_height * 2
    height = band * len(lines)
    events = []
    for index, line in enumerate(lines):
        text = " ".join(line.split()).replace("\\", "").replace("{", "").replace("}", "")
        events.append(f"Dialogue: 0,0:00:00.00,0:00:10.00,T,,0,0,0,,{{\\an8\\pos({width // 2},{band * index + line_height // 2})}}{text}")
    # Encoding -1 lets libass find each line's own direction (Arabic, Hebrew).
    script = "\n".join([
        "[Script Info]", "ScriptType: v4.00+", f"PlayResX: {width}", f"PlayResY: {height}", "WrapStyle: 2", "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, "
        "ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: T,Montserrat ExtraBold,{line_height},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,8,0,0,0,-1", "",
        "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text", *events, ""])
    try:
        with tempfile.TemporaryDirectory(prefix="title-text-", dir=folder) as work:
            blank, path = os.path.join(work, "blank.png"), os.path.join(work, "title.ass")
            Image.new("RGB", (width, height)).save(blank, "PNG")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(script)
            result = run_media([
                "ffmpeg", "-nostdin", "-hide_banner", "-v", "verbose", "-protocol_whitelist", "file,pipe,fd", "-i", blank,
                "-vf", f"format=rgb24,{ass_filter(path)}", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
            ], timeout=60, max_output=width * height * 3 + 1024)
        if result.returncode != 0 or len(result.stdout) != width * height * 3:
            raise ValueError("no picture")
        if re.search(rb"failed to find any fallback", result.stderr or b""):
            logger.warning("No installed font has the letters of this title; it is left off the clip")
            return None
        drawn = Image.frombytes("RGB", (width, height), result.stdout).getchannel(0)
    except Exception as error:
        logger.warning("Title text could not be drawn (%s); it is left off the clip", type(error).__name__)
        return None
    masks = []
    for index in range(len(lines)):
        row = drawn.crop((0, band * index, width, band * (index + 1)))
        box = row.getbbox()
        if box is None:
            return None
        masks.append(row.crop((box[0], 0, box[2], band)))
    return masks


def stacked(masks: list[Image.Image], pitch: int, scale: float = 1.0) -> Image.Image:
    """The lines under each other, centred, cut to what is drawn."""
    width = max(mask.width for mask in masks)
    block = Image.new("L", (width, pitch * (len(masks) - 1) + masks[0].height))
    for index, mask in enumerate(masks):
        row = Image.new("L", block.size)
        row.paste(mask, ((width - mask.width) // 2, pitch * index))
        block = ImageChops.lighter(block, row)
    block = block.crop(block.getbbox())
    if scale < 1.0:
        block = block.resize((max(1, round(block.width * scale)), max(1, round(block.height * scale))), Image.Resampling.LANCZOS)
    return block
