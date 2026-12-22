"""BUG-058: a file name starting with "-" is a file, not an option, and a render leaves no working files."""

import asyncio
import os
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from clip_engine.config import CaptionStyle
from clip_engine.services import camera_scan, manual_editor
from clip_engine.services.clip_editor import TimeMap
from clip_engine.services.layout_analyzer import ClipLayoutPlan, LayoutType, ShotLayout
from clip_engine.services.rendering_service import RenderingError, RenderingService, RenderRequest
from clip_engine.services.transcription_service import NoAudioTrackError, TranscriptionService, TranscriptSegment, TranscriptWord
from clip_engine.services.video_downloader import VideoDownloaderService


@pytest.fixture(scope="module")
def dashed(tmp_path_factory):
    """A folder with -clip.mp4 (H.264, AAC), -silent.mp4 (no audio) and -sound.wav, one second each."""
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("needs ffmpeg and ffprobe")
    folder = tmp_path_factory.mktemp("dashed")
    picture = ["-f", "lavfi", "-i", "testsrc=size=64x48:rate=25:duration=1"]
    sound = ["-f", "lavfi", "-i", "sine=sample_rate=48000:duration=1"]
    for args in ([*picture, *sound, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "./-clip.mp4"],
                 [*picture, "-c:v", "libx264", "-pix_fmt", "yuv420p", "./-silent.mp4"], [*sound, "./-sound.wav"]):
        subprocess.run(["ffmpeg", "-v", "error", "-y", *args], cwd=folder, check=True)
    return folder


def test_every_probe_reads_a_file_whose_name_starts_with_a_dash(dashed, monkeypatch):
    monkeypatch.chdir(dashed)
    renderer = RenderingService.__new__(RenderingService)
    assert asyncio.run(renderer._has_audio("-clip.mp4")) is True
    assert asyncio.run(renderer._has_audio("-silent.mp4")) is False
    assert asyncio.run(renderer._probe_fps("-clip.mp4")) == "25"
    assert asyncio.run(renderer._get_video_dimensions("-clip.mp4")) == (64, 48)
    assert camera_scan.probe_frame_rate("-clip.mp4") == 25
    assert manual_editor.source_info("-clip.mp4")["width"] == 64
    assert VideoDownloaderService.__new__(VideoDownloaderService)._run_ffprobe_sync("-clip.mp4")[0] == 0
    assert TranscriptionService._audio_duration("-sound.wav") == pytest.approx(1, abs=.05)
    asyncio.run(renderer._validate_output_timing("-clip.mp4", 1000, "25", True))


def test_a_silent_video_whose_name_starts_with_a_dash_is_known_to_be_silent(dashed, monkeypatch, tmp_path):
    monkeypatch.chdir(dashed)
    service = TranscriptionService.__new__(TranscriptionService)
    with pytest.raises(NoAudioTrackError):
        asyncio.run(service._extract_audio_from_video("-silent.mp4", str(tmp_path / "audio.wav")))


def test_the_hdr_probe_names_its_input(monkeypatch):
    """No HDR sample is made here, and a failed probe reads as SDR, so the command itself is checked."""
    from clip_engine.services import rendering_service
    seen = []
    monkeypatch.setattr(rendering_service, "run_media", lambda cmd, **_: seen.append(cmd) or SimpleNamespace(returncode=0, stdout=b"{}"))
    asyncio.run(RenderingService.__new__(RenderingService)._source_hdr("-clip.mp4"))
    assert seen[0][seen[0].index("-clip.mp4") - 1] == "-i"


def renderer_with(run_ffmpeg):
    """A real renderer whose FFmpeg step is `run_ffmpeg(output, overlay images)`."""
    service = RenderingService()

    async def run(**kwargs):
        result = run_ffmpeg(kwargs["output_path"], kwargs["extra_inputs"] or [])
        if asyncio.iscoroutine(result):
            await result
    service._run_ffmpeg_complex = run

    async def has_audio(_path):
        return False
    service._has_audio = has_audio
    return service


async def render_edit(service, folder, name="clip.mp4"):
    words = [TranscriptWord(word="Hello", start_time_ms=100, end_time_ms=900), TranscriptWord(word="there", start_time_ms=1000, end_time_ms=1900)]
    request = RenderRequest(
        str(folder / "source.mp4"), str(folder / name), 0, 4000, 640, 360, title_text="A title", caption_style=CaptionStyle(),
        banner_platform="youtube", banner_channel_url="youtube.com/@me",
        transcript_segments=[TranscriptSegment(text="Hello there", start_time_ms=100, end_time_ms=1900, words=words)])
    plan = ClipLayoutPlan([ShotLayout(0, 4000, LayoutType.TALKING_HEAD)], 640, 360)
    await service._render_edit(request, plan, TimeMap([(0, 4000)]), 0, 4000, 1080, 1920, False)


def everything_in(folder):
    return sorted(str(path.relative_to(folder)) for path in folder.rglob("*"))


def test_a_render_leaves_only_the_clip(tmp_path):
    during = []

    def ffmpeg(output, images):
        during.append(everything_in(tmp_path))
        assert len(images) == 2 and all(os.path.isfile(image) for image in images)
        open(output, "wb").close()

    asyncio.run(render_edit(renderer_with(ffmpeg), tmp_path))
    assert sum(name.endswith(".ass") for name in during[0]) == 1, "captions were written for FFmpeg to read"
    assert everything_in(tmp_path) == ["clip.mp4"]


def test_a_render_that_fails_leaves_nothing(tmp_path):
    def ffmpeg(_output, _images):
        raise RenderingError("FFmpeg failed")

    with pytest.raises(RenderingError, match="FFmpeg failed"):
        asyncio.run(render_edit(renderer_with(ffmpeg), tmp_path))
    assert everything_in(tmp_path) == []

    # Before FFmpeg, too: the captions are on disk when the overlays are drawn.
    service = renderer_with(ffmpeg)

    def overlays(*_args):
        raise ValueError("overlay bug")
    service._overlays = overlays
    with pytest.raises(ValueError, match="overlay bug"):
        asyncio.run(render_edit(service, tmp_path))
    assert everything_in(tmp_path) == []


def test_two_renders_of_the_same_moment_in_one_folder_never_share_files(tmp_path):
    """Both once wrote clip-0-4000.ass, title-0-4000.png and banner-0-4000.png, and the first to end removed them."""
    images_of = {}

    async def both():
        both_encoding, first_done = asyncio.Event(), asyncio.Event()

        async def ffmpeg(output, images):
            images_of[os.path.basename(output)] = set(images)
            if len(images_of) == 2:
                both_encoding.set()
            await both_encoding.wait()
            if output.endswith("second.mp4"):
                await first_done.wait()
                assert all(os.path.isfile(image) for image in images), "the other render took this one's files away"
            open(output, "wb").close()

        async def first():
            await render_edit(renderer_with(ffmpeg), tmp_path, "first.mp4")
            first_done.set()
        await asyncio.wait_for(asyncio.gather(first(), render_edit(renderer_with(ffmpeg), tmp_path, "second.mp4")), 20)

    asyncio.run(both())
    assert not images_of["first.mp4"] & images_of["second.mp4"]
    assert everything_in(tmp_path) == ["first.mp4", "second.mp4"]
