"""Minimal environment for local media tools processing untrusted input."""

import os
import subprocess
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from fractions import Fraction
from typing import Iterator

from yt_dlp.utils import Popen as YtDlpPopen


MEDIA_INPUT_OPTIONS = [
    "-protocol_whitelist", "file,pipe,fd",
    "-format_whitelist", "mov,matroska,webm,avi,flv,mpegts",
]
PROBE_TIMEOUT_SECONDS = 30
# How long a tool that refused to be killed may take to end by itself.
KILL_WAIT_SECONDS = 5
MEDIA_TIMEOUT_SECONDS = 2 * 60 * 60
MAX_TOOL_OUTPUT_BYTES = 1024 * 1024
MAX_VIDEO_EDGE = 16384
MAX_VIDEO_PIXELS = 64 * 1024 * 1024
MAX_VIDEO_ASPECT = 32


class MediaProcessError(subprocess.SubprocessError):
    """A media tool failed or exceeded its resource budget."""


class MediaTimeoutError(MediaProcessError):
    """A media tool ran past its time limit."""


def stream_rotation(stream: dict) -> float:
    """A video stream's rotation in degrees from ffprobe JSON: the display matrix, else the older rotate tag."""
    for side in stream.get("side_data_list") or []:
        if isinstance(side, dict) and side.get("rotation") is not None:
            try:
                return float(side["rotation"])
            except (TypeError, ValueError):
                break
    try:
        return float((stream.get("tags") or {}).get("rotate") or 0)
    except (TypeError, ValueError):
        return 0.0


def pixel_shape(stream: dict) -> Fraction:
    """How wide one stored pixel is shown for its height: 4/3 in a 1440x1080 camcorder or TV file.

    1 when the file doesn't say, says something impossible, or is within 2% of square, as some
    encoders write for a size they rounded.
    """
    try:
        shape = Fraction(str(stream.get("sample_aspect_ratio") or "1").replace(":", "/"))
    except (ValueError, ZeroDivisionError):
        return Fraction(1)
    return shape if Fraction(1, 4) <= shape <= 4 and abs(shape - 1) > Fraction(1, 50) else Fraction(1)


def display_dimensions(stream: dict, square: bool = True) -> tuple[int, int]:
    """Width and height as the video is shown.

    ffprobe reports the stored size, while FFmpeg turns each frame by the stream's rotation
    when decoding (a phone's portrait video is often stored landscape with a 90 degree
    rotation), so a quarter turn swaps the two. Pixels that aren't square make the picture
    wider or taller than its stored size (BUG-288); without ``square`` it is the size of the
    frames FFmpeg decodes. Never smaller than stored, so nothing is lost.
    """
    width, height = int(stream.get("width") or 0), int(stream.get("height") or 0)
    shape = pixel_shape(stream) if square else Fraction(1)
    if shape > 1:
        width = round(width * shape / 2) * 2
    elif shape < 1:
        height = round(height / shape / 2) * 2
    if round(abs(stream_rotation(stream))) % 180 == 90:
        return height, width
    return width, height


def validate_video_dimensions(width: int, height: int) -> None:
    if (width <= 0 or height <= 0 or max(width, height) > MAX_VIDEO_EDGE
            or width * height > MAX_VIDEO_PIXELS
            or max(width, height) > min(width, height) * MAX_VIDEO_ASPECT):
        raise ValueError("Video dimensions exceed supported limits")


@contextmanager
def media_process(cmd: list[str], *, timeout: float = MEDIA_TIMEOUT_SECONDS,
                  max_stderr: int = MAX_TOOL_OUTPUT_BYTES, keep_tail: bool = False):
    """Stream stdout while bounding stderr and the lifetime of a native tool.

    keep_tail: keep only the last `max_stderr` bytes of stderr instead of stopping the tool. For an
    encode, a long log is no reason to throw the work away; only its end says what failed (BUG-047).

    Keep the inherited process group: desktop cancellation must still terminate
    the bridge and its native tools together. On a stage failure, kill/reap the
    directly launched FFmpeg/FFprobe process before returning.
    """
    if timeout <= 0 or max_stderr < 0:
        raise ValueError("Invalid media process budget")
    process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, env=media_child_env())
    timed_out = threading.Event()
    oversized = threading.Event()
    stderr = bytearray()

    def kill() -> None:
        if process.poll() is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            except PermissionError as error:
                # Windows refuses for a process that is already ending (BUG-061). One that doesn't end is an error.
                try:
                    process.wait(timeout=KILL_WAIT_SECONDS)
                except subprocess.TimeoutExpired:
                    raise error from None

    def expire() -> None:
        timed_out.set()
        kill()

    def drain_stderr() -> None:
        while chunk := process.stderr.read(65536):
            if keep_tail:
                stderr.extend(chunk)
                del stderr[:max(0, len(stderr) - max_stderr)]
                continue
            if len(chunk) > max_stderr - len(stderr):
                oversized.set()
                kill()
                return
            stderr.extend(chunk)

    timer = threading.Timer(timeout, expire)
    timer.daemon = True
    reader = threading.Thread(target=drain_stderr, daemon=True)
    timer.start()
    reader.start()
    try:
        yield process, stderr
        process.wait()
        reader.join()
        if timed_out.is_set():
            raise MediaTimeoutError("Media processing exceeded its time limit")
        if oversized.is_set():
            raise MediaProcessError("Media diagnostics exceeded the size limit")
    finally:
        kill()
        process.wait()
        reader.join()
        timer.cancel()
        process.stdout.close()
        process.stderr.close()


def run_media(cmd: list[str], *, timeout: float = MEDIA_TIMEOUT_SECONDS,
              max_output: int = MAX_TOOL_OUTPUT_BYTES, check: bool = False,
              keep_tail: bool = False) -> subprocess.CompletedProcess:
    """Capture small tool output without unbounded communicate() buffers."""
    with media_process(cmd, timeout=timeout, max_stderr=max_output, keep_tail=keep_tail) as (process, stderr):
        stdout = process.stdout.read(max_output + 1)
        if len(stdout) > max_output:
            raise MediaProcessError("Media output exceeded the size limit")
    result = subprocess.CompletedProcess(cmd, process.returncode, stdout, bytes(stderr))
    if check and result.returncode:
        raise MediaProcessError("Media processing failed")
    return result


_ALLOWED_ENV = {
    "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR",
    "USERPROFILE", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "FONTCONFIG_PATH",
    "FONTCONFIG_FILE", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
}


def media_child_env() -> dict[str, str]:
    """Keep the runtime paths media binaries need without passing provider keys."""
    return {key: value for key, value in os.environ.items() if key.upper() in _ALLOWED_ENV}


_in_media_scope: ContextVar[bool] = ContextVar("in_media_scope", default=False)
_media_deadline: ContextVar[float | None] = ContextVar("media_deadline", default=None)
_original_ytdlp_init = YtDlpPopen.__init__
_original_ytdlp_run = YtDlpPopen.run.__func__


def _guarded_ytdlp_init(self, args, *remaining, env=None, **kwargs):
    if _in_media_scope.get():
        source = media_child_env() if env is None else env
        env = {key: value for key, value in source.items() if key.upper() in _ALLOWED_ENV}
    _original_ytdlp_init(self, args, *remaining, env=env, **kwargs)


def _guarded_ytdlp_run(cls, *args, timeout=None, **kwargs):
    deadline = _media_deadline.get()
    if deadline is not None:
        remaining = max(0.001, deadline - time.monotonic())
        timeout = min(timeout, remaining) if timeout is not None else remaining
    return _original_ytdlp_run(cls, *args, timeout=timeout, **kwargs)


@contextmanager
def guarded_ytdlp_children(deadline: float | None = None) -> Iterator[None]:
    """Limit the environment inherited by yt-dlp's FFmpeg and JS children."""
    if YtDlpPopen.__init__ is not _guarded_ytdlp_init:
        YtDlpPopen.__init__ = _guarded_ytdlp_init
    if YtDlpPopen.run.__func__ is not _guarded_ytdlp_run:
        YtDlpPopen.run = classmethod(_guarded_ytdlp_run)
    token = _in_media_scope.set(True)
    deadline_token = _media_deadline.set(deadline)
    try:
        yield
    finally:
        _media_deadline.reset(deadline_token)
        _in_media_scope.reset(token)
