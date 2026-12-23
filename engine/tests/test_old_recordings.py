"""BUG-288: camcorder, DVD and TV files came out squeezed, with comb lines on moving parts."""
import asyncio
import json
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from clip_engine.services import rendering_service as module
from clip_engine.services.layout_analyzer import ClipLayoutPlan, LayoutType, ShotLayout
from clip_engine.services.layout_renderer import build_layout_graph
from clip_engine.services.media_process import display_dimensions
from clip_engine.services.rendering_service import RenderingService, RenderRequest

NEEDS_FFMPEG = pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="needs ffmpeg and ffprobe")


@pytest.mark.parametrize("width,height,shape,shown", [
    (1440, 1080, "4:3", (1920, 1080)),  # HDV and TV
    (720, 576, "64:45", (1024, 576)), (720, 576, "16:15", (768, 576)),  # PAL DVD, wide and 4:3
    (720, 480, "8:9", (720, 540)), (720, 480, "32:27", (854, 480)),  # NTSC DVD: never smaller than stored
    # Ordinary files, and sizes an encoder rounded, stay as they are.
    (1920, 1080, "1:1", (1920, 1080)), (1920, 1080, None, (1920, 1080)), (1280, 720, "0:1", (1280, 720)), (854, 480, "1280:1281", (854, 480)),
    (1920, 1080, "50:1", (1920, 1080)), (1920, 1080, "odd", (1920, 1080)),
])
def test_the_shown_size_counts_the_shape_of_the_pixels(width, height, shape, shown):
    stream = {"width": width, "height": height, **({"sample_aspect_ratio": shape} if shape else {})}
    assert display_dimensions(stream) == shown
    assert display_dimensions(stream, square=False) == (width, height)
    # Turned a quarter, as FFmpeg turns the frames.
    assert display_dimensions({**stream, "side_data_list": [{"rotation": 90}]}) == shown[::-1]


def fix(monkeypatch, stream, size):
    monkeypatch.setattr(module, "run_media", lambda *_, **__: SimpleNamespace(stdout=json.dumps({"streams": [stream]}).encode()))
    return asyncio.run(RenderingService.__new__(RenderingService)._picture_fix("in.mp4", *size))


def test_only_old_recordings_get_extra_filters(monkeypatch):
    camcorder = {"width": 1440, "height": 1080, "sample_aspect_ratio": "4:3", "field_order": "tt"}
    deinterlace, square = fix(monkeypatch, camcorder, (1920, 1080))
    assert deinterlace.startswith("bwdif=") and square == "scale=1920:1080:flags=lanczos,setsar=1,"
    # An editor project made before the fix has crops for the stored size: it stays as it looked.
    assert fix(monkeypatch, camcorder, (1440, 1080))[1] == ""
    for ordinary in ({"width": 1920, "height": 1080, "sample_aspect_ratio": "1:1", "field_order": "progressive"}, {"width": 1920, "height": 1080}, {}):
        assert fix(monkeypatch, ordinary, (1920, 1080)) == ("", "")

    plan = ClipLayoutPlan([ShotLayout(0, 1000, LayoutType.SCREEN)], 1920, 1080)
    before = build_layout_graph(plan, 1080, 1920)
    assert before.startswith("[0:v]fps=30:start_time=0:round=near,tpad=")
    plan.source_deinterlace, plan.source_square = deinterlace, square
    assert build_layout_graph(plan, 1080, 1920) == before.replace("[0:v]fps=30:start_time=0:round=near,", f"[0:v]{deinterlace}fps=30:start_time=0:round=near,{square}")


def bright_box(path, width, height):
    """Width and height of the bright area of the first frame."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", "format=gray", "-frames:v", "1", "-f", "rawvideo", "-"],
                         capture_output=True, check=True, timeout=60).stdout
    rows = [raw[y * width:(y + 1) * width] for y in range(height)]
    lit = [(x, y) for y, row in enumerate(rows) for x, value in enumerate(row) if value > 170]
    return max(x for x, _ in lit) - min(x for x, _ in lit) + 1, max(y for _, y in lit) - min(y for _, y in lit) + 1


@NEEDS_FFMPEG
def test_a_square_stays_square_in_the_clip_and_in_the_editor_preview(tmp_path):
    source, clip, preview = tmp_path / "tv.mp4", tmp_path / "clip.mp4", tmp_path / "preview.mp4"
    # 480x270 as shown, stored 360x270 with pixels a third wider than high, like 1440x1080 for 1920x1080.
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=480x270:r=10:d=2", "-vf",
                    "drawbox=x=190:y=85:w=100:h=100:color=white:t=fill,scale=360:270,setsar=4/3", "-c:v", "mpeg4", "-q:v", "2", str(source)],
                   check=True, timeout=60)
    renderer = RenderingService()
    assert asyncio.run(renderer._get_video_dimensions(str(source))) == (480, 270)
    asyncio.run(renderer.render_clip(RenderRequest(
        video_path=str(source), output_path=str(clip), start_time_ms=0, end_time_ms=1500, source_width=480, source_height=270,
        aspect_ratio="16:9", pacing="natural", include_audio=False, include_captions=False)))
    asyncio.run(renderer.capture_framing_source(str(source), str(preview)))
    for made in (clip, preview):
        width, height = asyncio.run(renderer._get_video_dimensions(str(made)))
        assert width / height == pytest.approx(16 / 9, abs=.02)
        across, down = bright_box(made, width, height)
        assert across / down == pytest.approx(1, abs=.04)


@NEEDS_FFMPEG
def test_an_interlaced_file_is_recognised_and_renders(tmp_path):
    source, clip = tmp_path / "interlaced.mkv", tmp_path / "clip.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=720x576:r=25:d=2", "-vf", "setfield=tff,setsar=64/45",
                    "-c:v", "mpeg2video", "-flags", "+ildct+ilme", "-q:v", "3", "-field_order", "tt", str(source)], check=True, timeout=60)
    renderer = RenderingService()
    assert asyncio.run(renderer._picture_fix(str(source), 1024, 576))[0].startswith("bwdif=")
    asyncio.run(renderer.render_clip(RenderRequest(
        video_path=str(source), output_path=str(clip), start_time_ms=0, end_time_ms=1500, source_width=1024, source_height=576,
        aspect_ratio="16:9", pacing="natural", include_audio=False, include_captions=False)))
    assert clip.stat().st_size > 1000
