"""BUG-007: a portrait phone video stored landscape with a rotation must be measured as it is shown.

ffprobe reports the stored width and height; FFmpeg turns each frame by the rotation when it
decodes, so every size BridgeClip computes from must be the displayed one.
"""

import asyncio
import os
import shutil
import struct
import subprocess
from pathlib import Path

import pytest

from clip_engine.services import manual_editor as editor
from clip_engine.services.media_process import display_dimensions, stream_rotation
from clip_engine.services.rendering_service import RenderingService
from clip_engine.services.video_downloader import VideoDownloaderService

ENGINE_BIN = Path(__file__).resolve().parents[2] / "engine-bin"


def test_rotation_comes_from_the_display_matrix_or_the_older_rotate_tag():
    assert stream_rotation({"side_data_list": [{"side_data_type": "Display Matrix", "rotation": -90}]}) == -90
    assert stream_rotation({"tags": {"rotate": "270"}}) == 270
    assert stream_rotation({"side_data_list": [{"rotation": "odd"}], "tags": {}}) == 0
    assert stream_rotation({}) == 0


@pytest.mark.parametrize("stream, shown", [
    ({"width": 1920, "height": 1080, "side_data_list": [{"rotation": 90}]}, (1080, 1920)),
    ({"width": 1920, "height": 1080, "side_data_list": [{"rotation": -90}]}, (1080, 1920)),
    ({"width": 1920, "height": 1080, "tags": {"rotate": "270"}}, (1080, 1920)),
    ({"width": 1920, "height": 1080, "side_data_list": [{"rotation": 180}]}, (1920, 1080)),
    ({"width": 1920, "height": 1080}, (1920, 1080)),
])
def test_a_quarter_turn_swaps_width_and_height(stream, shown):
    assert display_dimensions(stream) == shown


def _tool(name):
    exe = ENGINE_BIN / (f"{name}.exe" if os.name == "nt" else name)
    return str(exe) if exe.exists() else shutil.which(name)


@pytest.fixture
def rotated_video(tmp_path, monkeypatch):
    ffmpeg, ffprobe = _tool("ffmpeg"), _tool("ffprobe")
    if not ffmpeg or not ffprobe:
        pytest.skip("needs ffmpeg and ffprobe")
    # The engine runs the tools by name; put the bundled ones first.
    monkeypatch.setenv("PATH", str(Path(ffprobe).parent) + os.pathsep + os.environ.get("PATH", ""))
    plain, rotated = tmp_path / "plain.mp4", tmp_path / "rotated.mp4"
    subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10",
                    "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-pix_fmt", "yuv420p", "-shortest", str(plain)], check=True)
    # Stored 320x180 with a 90 degree display matrix: shown 180 wide and 320 tall, like a phone's portrait video.
    subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-display_rotation", "90", "-i", str(plain), "-c", "copy", str(rotated)], check=True)
    return rotated, ffmpeg


def test_every_size_probe_reports_the_shown_size_and_decoded_frames_match_it(rotated_video, tmp_path):
    path, ffmpeg = rotated_video
    renderer = RenderingService.__new__(RenderingService)
    assert asyncio.run(renderer._get_video_dimensions(str(path))) == (180, 320)

    downloader = VideoDownloaderService.__new__(VideoDownloaderService)
    metadata = asyncio.run(downloader._get_video_metadata_ffprobe(str(path)))
    assert (metadata.width, metadata.height) == (180, 320)

    info = editor.source_info(path)
    assert (info["width"], info["height"]) == (180, 320)
    assert abs(info["rotation"]) == 90

    # FFmpeg turns the frames when decoding, so a decoded frame has exactly the shown size.
    frame = tmp_path / "frame.png"
    subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(path), "-frames:v", "1", str(frame)], check=True)
    width, height = struct.unpack(">II", frame.read_bytes()[16:24])
    assert (width, height) == (180, 320)
