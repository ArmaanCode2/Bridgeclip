"""Picture strips for picking and judging clips (docs/CLIP_PICKING_PLAN.md Phase 2).

When the model can read images, every picking request sees its part of the video as strips: one picture
of 3 x 3 frames, a frame every 30 seconds, each with its time in seconds (as the transcript has them)
written in a band above it, so no corner of the frame (where a facecam usually is) is covered. The clip
judge sees one strip per candidate, from its first moments to its last, timed from the clip's start as
its lines are. A strip is one 960 x 600 picture, far cheaper than nine separate ones.
"""
from __future__ import annotations

import asyncio
import base64
import logging
import math
import os
from typing import Any, Optional

logger = logging.getLogger(__name__)

SPACING_SECONDS = 30
FRAMES_PER_STRIP = 9
COLUMNS = 3
MAX_STRIPS_PER_REQUEST = 12
FRAME_WIDTH, FRAME_HEIGHT = 320, 180
BAND_HEIGHT = 20
CELL_HEIGHT = FRAME_HEIGHT + BAND_HEIGHT
JPEG_QUALITY = 80
# Frames kept this far inside the video: a seek to its very end often returns nothing.
END_MARGIN_SECONDS = 0.5


def clock(seconds: float) -> str:
    """A video time as a frame's label shows it: seconds, as the transcript and the answers use."""
    return f"{max(0, round(seconds))}s"


def strip_times(start: float, end: float, spacing: float = SPACING_SECONDS, max_strips: int = MAX_STRIPS_PER_REQUEST) -> list[list[float]]:
    """Frame times across [start, end], one every `spacing` seconds (wider when that would need more than
    `max_strips` strips), grouped FRAMES_PER_STRIP to a strip."""
    span = end - start
    if not math.isfinite(span) or span <= 0:
        return []
    count = min(max(1, math.ceil(span / spacing)), max_strips * FRAMES_PER_STRIP)
    step = span / count
    times = [start + (index + 0.5) * step for index in range(count)]
    return [times[index:index + FRAMES_PER_STRIP] for index in range(0, len(times), FRAMES_PER_STRIP)]


def clip_strip_times(start: float, end: float) -> list[float]:
    """Nine frames over one clip, from half a second after its start to half a second before its end, so its
    opening (the hook) and its last beat are in the picture."""
    span = end - start
    if not math.isfinite(span) or span <= 0:
        return []
    inset = min(END_MARGIN_SECONDS, span / 4)
    first, last = start + inset, end - inset
    return [first + index * (last - first) / (FRAMES_PER_STRIP - 1) for index in range(FRAMES_PER_STRIP)]


def _cv2() -> Any:
    # Loaded when a strip is made: the planner imports this module for its labels, and an engine without a
    # working OpenCV must still plan with pictures off.
    import cv2
    return cv2


def fit(image: Any) -> Any:
    """The frame scaled into one FRAME_WIDTH x FRAME_HEIGHT frame, its shape kept, on black."""
    import numpy as np
    cv2 = _cv2()
    tile = np.zeros((FRAME_HEIGHT, FRAME_WIDTH, 3), dtype=np.uint8)
    height, width = image.shape[:2]
    if not height or not width:
        return tile
    scale = min(FRAME_WIDTH / width, FRAME_HEIGHT / height)
    new_w, new_h = max(1, round(width * scale)), max(1, round(height * scale))
    resized = cv2.resize(image, (new_w, new_h), interpolation=cv2.INTER_AREA)
    top, left = (FRAME_HEIGHT - new_h) // 2, (FRAME_WIDTH - new_w) // 2
    tile[top:top + new_h, left:left + new_w] = resized
    return tile


def compose(frames: list[Optional[Any]], times: list[float], relative_to: float = 0.0) -> bytes:
    """One JPEG of up to 9 frames, 3 to a row, left to right and top to bottom, each with its time (in seconds,
    minus `relative_to`) in a band above it. A frame that couldn't be read says so instead of looking like
    a black screen."""
    import numpy as np
    cv2 = _cv2()
    rows = max(1, math.ceil(len(times) / COLUMNS))
    canvas = np.zeros((rows * CELL_HEIGHT, COLUMNS * FRAME_WIDTH, 3), dtype=np.uint8)
    font = cv2.FONT_HERSHEY_SIMPLEX
    for index, at in enumerate(times):
        row, column = divmod(index, COLUMNS)
        top, left = row * CELL_HEIGHT, column * FRAME_WIDTH
        cv2.putText(canvas, clock(at - relative_to), (left + 6, top + 15), font, 0.5, (255, 255, 255), 1, cv2.LINE_AA)
        frame = frames[index] if index < len(frames) else None
        if frame is None:
            cv2.rectangle(canvas, (left, top + BAND_HEIGHT), (left + FRAME_WIDTH - 1, top + CELL_HEIGHT - 1), (90, 90, 90), 1)
            cv2.putText(canvas, 'no frame', (left + 110, top + BAND_HEIGHT + 95), font, 0.6, (160, 160, 160), 1, cv2.LINE_AA)
        else:
            canvas[top + BAND_HEIGHT:top + CELL_HEIGHT, left:left + FRAME_WIDTH] = fit(frame)
    ok, encoded = cv2.imencode('.jpg', canvas, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])
    if not ok:
        raise ValueError('strip could not be encoded')
    return encoded.tobytes()


def _read_fitted(path: str) -> Optional[Any]:
    """A sampled frame, already scaled to its frame size (a strip never needs more), or None."""
    import numpy as np
    try:
        data = np.fromfile(path, dtype=np.uint8)
        image = _cv2().imdecode(data, 1) if data.size else None
        return fit(image) if image is not None else None
    except (OSError, ValueError):
        return None


class StripMaker:
    """Makes strips from one video. One sampling runs at a time (the engine's sampler runs 4 ffmpeg at
    once), and frames are scaled down as they're read and not kept between requests."""

    def __init__(self, video_path: str, work_dir: str, duration: Optional[float] = None):
        self.video_path = video_path
        self.folder = os.path.join(work_dir, 'picture_strips')
        self.duration = duration if duration and math.isfinite(duration) and duration > 0 else None
        self._calls = 0
        self._sampling = asyncio.Lock()

    def _inside(self, start: float, end: float) -> tuple[float, float]:
        if self.duration is None:
            return max(0.0, start), end
        return max(0.0, start), min(end, self.duration - END_MARGIN_SECONDS)

    async def _frames(self, times: list[float]) -> list[Optional[Any]]:
        """The frames at these times (None where one couldn't be read), sampled together."""
        # Imported here: the sampler imports the planner, which imports this module for its labels.
        from clip_engine.services.visual_clip_sampling import sample_frames_at
        async with self._sampling:
            self._calls += 1
            frames = await sample_frames_at(self.video_path, os.path.join(self.folder, str(self._calls)), times)
            by_time = {frame.timestamp_ms: frame.file_path for frame in frames}
            return await asyncio.to_thread(
                lambda: [_read_fitted(by_time[round(at * 1000)]) if round(at * 1000) in by_time else None for at in times])

    @staticmethod
    def _packed(frames: list[Optional[Any]], times: list[float], spacing: float, relative_to: float = 0.0) -> Optional[dict]:
        if not times or not any(frame is not None for frame in frames):
            return None
        data = compose(frames, times, relative_to)
        return {'base64': base64.b64encode(data).decode(), 'mime_type': 'image/jpeg',
                'start': times[0], 'end': times[-1], 'frames': len(times), 'spacing': spacing}

    async def strips(self, start: float, end: float, max_strips: int = MAX_STRIPS_PER_REQUEST) -> list[dict]:
        """Strips over one part of the video, at most `max_strips`. Never raises."""
        try:
            start, end = self._inside(start, end)
            groups = strip_times(start, end, max_strips=max(1, max_strips))
            flat = [at for group in groups for at in group]
            if not flat:
                return []
            spacing = (end - start) / len(flat)
            frames = await self._frames(flat)
            made, offset = [], 0
            for group in groups:
                made.append(await asyncio.to_thread(self._packed, frames[offset:offset + len(group)], group, spacing))
                offset += len(group)
            return [strip for strip in made if strip]
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning('Picture strips for %s-%s s could not be made', round(start), round(end), exc_info=True)
            return []

    async def moment_strip(self, at: float, before: float, after: float) -> Optional[dict]:
        """A close-up of one moment (docs/CLIP_PICKING_PLAN.md Phase 3): 9 frames from `before` seconds ahead
        of it to `after` seconds past it, timed in video seconds. Never raises."""
        try:
            first, last = self._inside(at - before, at + after)
            if last <= first:
                return None
            times = [first + index * (last - first) / (FRAMES_PER_STRIP - 1) for index in range(FRAMES_PER_STRIP)]
            frames = await self._frames(times)
            return await asyncio.to_thread(self._packed, frames, times, (last - first) / (FRAMES_PER_STRIP - 1))
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning('A close-up at %s s could not be made', round(at), exc_info=True)
            return None

    async def clip_strip(self, start: float, end: float) -> Optional[dict]:
        """One strip over one clip, its frames timed from the clip's start. Never raises."""
        try:
            first, last = self._inside(start, end)
            times = clip_strip_times(first, last)
            if not times:
                return None
            frames = await self._frames(times)
            return await asyncio.to_thread(self._packed, frames, times, (last - first) / FRAMES_PER_STRIP, start)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning('A clip strip for %s-%s s could not be made', round(start), round(end), exc_info=True)
            return None
