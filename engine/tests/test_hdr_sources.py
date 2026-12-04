"""BUG-046: an HDR source (PQ or HLG, BT.2020) is converted to SDR BT.709 before the clip is drawn and encoded."""
import asyncio
import shutil
import subprocess

import pytest

from clip_engine.services import rendering_service as module
from clip_engine.services.rendering_service import RenderingService, RenderRequest
from tests.test_render_fallback import render, request_for, service  # noqa: F401  (fixture)


def ffmpeg_filters() -> str:
    if shutil.which("ffmpeg") is None:
        return ""
    return subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=30).stdout


CAN_CONVERT = all(f" {name} " in ffmpeg_filters() for name in ("zscale", "tonemap"))
GREY = "color=c=0x808080:s=320x240:d=1:r=10"
TO_HLG = "zscale=tin=bt709:pin=bt709:min=bt709:t=arib-std-b67:p=bt2020:m=bt2020nc:r=tv,format=yuv420p10le"


def make_source(path, hdr: bool, partly_tagged: bool = False) -> None:
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", GREY]
    if hdr and partly_tagged:
        # Only the transfer curve is tagged, as in many phone and capture files.
        cmd += ["-vf", TO_HLG + ",setparams=color_primaries=unknown:colorspace=unknown", "-color_trc", "arib-std-b67"]
    elif hdr:
        cmd += ["-vf", TO_HLG, "-color_trc", "arib-std-b67", "-color_primaries", "bt2020", "-colorspace", "bt2020nc"]
    subprocess.run(cmd + ["-c:v", "ffv1", str(path)], check=True, timeout=60)


def tags(path) -> str:
    return subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                           "stream=color_transfer,color_primaries,color_space", "-of", "csv=p=0", str(path)],
                          capture_output=True, text=True, check=True, timeout=30).stdout.strip()


def render_source(source, output) -> None:
    request = RenderRequest(video_path=str(source), output_path=str(output), start_time_ms=0, end_time_ms=1000,
                            source_width=320, source_height=240, layout_style="fit", pacing="natural", include_audio=False)
    asyncio.run(RenderingService().render_clip(request))


def centre_luma(path, crop="crop=8:8:536:956") -> int:
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", f"format=gray,{crop},scale=1:1",
                          "-frames:v", "1", "-f", "rawvideo", "-"], capture_output=True, check=True, timeout=60).stdout
    return raw[0]


@pytest.mark.skipif(not CAN_CONVERT, reason="this FFmpeg has no zscale/tonemap")
def test_an_hlg_source_renders_with_sdr_tones_and_bt709_tags(tmp_path):
    sdr, hlg = tmp_path / "sdr.mkv", tmp_path / "hlg.mkv"
    make_source(sdr, hdr=False)
    make_source(hlg, hdr=True)
    render_source(sdr, tmp_path / "from-sdr.mp4")
    render_source(hlg, tmp_path / "from-hlg.mp4")
    # Unconverted, HLG's mid-grey lands about 40 levels darker than SDR's.
    assert abs(centre_luma(tmp_path / "from-hlg.mp4") - centre_luma(tmp_path / "from-sdr.mp4")) <= 6
    assert tags(tmp_path / "from-hlg.mp4") == "bt709,bt709,bt709"


@pytest.mark.skipif(not CAN_CONVERT, reason="this FFmpeg has no zscale/tonemap")
def test_an_hdr_source_with_only_its_transfer_tagged_still_renders(tmp_path):
    """zscale finds no path from an unknown colour space; untagged primaries and matrix default to BT.2020."""
    sdr, partly = tmp_path / "sdr.mkv", tmp_path / "partly.mkv"
    make_source(sdr, hdr=False)
    make_source(partly, hdr=True, partly_tagged=True)
    assert tags(partly) == "unknown,arib-std-b67,unknown"
    render_source(sdr, tmp_path / "from-sdr.mp4")
    render_source(partly, tmp_path / "from-partly.mp4")
    assert abs(centre_luma(tmp_path / "from-partly.mp4") - centre_luma(tmp_path / "from-sdr.mp4")) <= 6


@pytest.mark.skipif(not CAN_CONVERT, reason="this FFmpeg has no zscale/tonemap")
def test_the_editor_preview_of_an_hdr_source_is_converted_too(tmp_path):
    sdr, hlg = tmp_path / "sdr.mkv", tmp_path / "hlg.mkv"
    make_source(sdr, hdr=False)
    make_source(hlg, hdr=True)
    for source in (sdr, hlg):
        asyncio.run(RenderingService().capture_framing_source(str(source), str(tmp_path / f"{source.stem}-preview.mp4")))
    centre = "crop=8:8:156:116"
    assert abs(centre_luma(tmp_path / "hlg-preview.mp4", centre) - centre_luma(tmp_path / "sdr-preview.mp4", centre)) <= 6
    assert tags(tmp_path / "hlg-preview.mp4") == "bt709,bt709,bt709"


def test_without_the_filters_an_hdr_source_still_renders_and_says_why(service, monkeypatch, tmp_path, caplog):  # noqa: F811
    async def hdr(_path):
        return "color_trc=arib-std-b67:color_primaries=bt2020:colorspace=bt2020nc"
    monkeypatch.setattr(service, "_source_hdr", hdr)
    monkeypatch.setattr(module.RenderingService, "_sdr_filters", staticmethod(lambda: False))
    plans = []

    async def render_edit(request, plan, time_map, *args):
        plans.append(plan.source_hdr)
        with open(request.output_path, "wb") as f:
            f.write(b"\0" * 1024)

    monkeypatch.setattr(service, "_render_edit", render_edit)
    render(service, request_for(tmp_path))
    assert plans == [""]
    assert "HDR source" in caplog.text


def test_an_sdr_source_gets_no_conversion(service, monkeypatch, tmp_path):  # noqa: F811
    async def sdr(_path):
        return ""
    monkeypatch.setattr(service, "_source_hdr", sdr)
    plans = []

    async def render_edit(request, plan, time_map, *args):
        plans.append(plan.source_hdr)
        with open(request.output_path, "wb") as f:
            f.write(b"\0" * 1024)

    monkeypatch.setattr(service, "_render_edit", render_edit)
    render(service, request_for(tmp_path))
    assert plans == [""]
