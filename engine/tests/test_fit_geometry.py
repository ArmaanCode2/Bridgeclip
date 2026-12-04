"""BUG-044: the fit layout keeps the source's shape, also for sources taller than the 9:16 output."""
import shutil
import subprocess

import pytest

from clip_engine.services.layout_analyzer import ClipLayoutPlan, LayoutType, ShotLayout
from clip_engine.services.layout_renderer import build_layout_graph, even, fit_rect, letterbox_geometry, shot_chain, shot_views

OUT_W, OUT_H = 1080, 1920


def fallback_shot(end_ms=1000):
    return ShotLayout(0, end_ms, LayoutType.SCREEN, source="fallback")


@pytest.mark.parametrize("src_w, src_h", [(1080, 2400), (1170, 2532), (720, 1600), (1920, 1080), (1440, 1080), (1080, 1920)])
def test_the_fit_frame_keeps_the_source_aspect_and_touches_its_limiting_side(src_w, src_h):
    x, y, w, h = fit_rect(src_w, src_h, OUT_W, OUT_H)
    assert w % 2 == 0 and h % 2 == 0
    assert (x, y) == ((OUT_W - w) // 2, (OUT_H - h) // 2)
    assert w == OUT_W or h == OUT_H
    # Within about one pixel of the source's shape on the shorter side.
    assert abs(w / h - src_w / src_h) * min(w, h) <= 2.5


@pytest.mark.parametrize("src_w, src_h", [(1920, 1080), (1440, 1080), (1080, 1350), (1080, 1920)])
def test_sources_not_taller_than_the_output_render_as_before(src_w, src_h):
    before = min(OUT_H, even(OUT_W * src_h / src_w + 1))
    assert fit_rect(src_w, src_h, OUT_W, OUT_H) == (0, (OUT_H - before) // 2, OUT_W, before)


def test_a_tall_phone_recording_is_narrowed_not_squashed():
    shot = fallback_shot()
    x, y, w, h = fit_rect(1080, 2400, OUT_W, OUT_H)
    assert (x, y, w, h) == (108, 0, 864, OUT_H)
    chain = shot_chain(0, shot, 1080, 2400, OUT_W, OUT_H)
    assert f"scale={w}:{h}:" in chain and f"overlay={x}:{y}" in chain
    assert f"scale={OUT_W}:{OUT_H}:" not in chain.split("[fi0]", 2)[-1]
    # Captions, title and the editor's views use the same frame.
    assert shot_views(shot, 0, 1080, 2400, OUT_W, OUT_H) == [((0, 0, 1080, 2400), (x, y, w, h))]
    assert letterbox_geometry(1080, 2400, OUT_W, OUT_H) == (OUT_H, 0)


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs FFmpeg")
def test_the_tall_fit_graph_renders_at_the_output_size(tmp_path):
    plan = ClipLayoutPlan(shots=[fallback_shot(1000)], source_width=1080, source_height=2400)
    graph = build_layout_graph(plan, OUT_W, OUT_H, with_audio=False, fps="10")
    out = tmp_path / "frame.png"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1080x2400:d=1:r=10",
                    "-filter_complex", graph, "-map", "[base]", "-frames:v", "1", str(out)], check=True, timeout=60)
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(out)],
                           capture_output=True, text=True, check=True, timeout=30)
    assert probe.stdout.strip() == f"{OUT_W},{OUT_H}"
