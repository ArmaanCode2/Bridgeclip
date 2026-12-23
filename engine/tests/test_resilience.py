"""
Resilience: a failed smart render falls back to the letterbox, and one failed
clip doesn't fail the whole job.
"""

import asyncio
import errno
import json
import os
from types import SimpleNamespace
import pytest

from clip_engine.services import ai_clipping_pipeline as pipeline_module
from clip_engine.services.ai_clipping_pipeline import AIClippingPipeline, ClippingJobRequest, JobStatus
from clip_engine.services.intelligence_planner import ClipPlanResponse, ClipPlanSegment
from clip_engine.services.layout_analyzer import Box, ClipLayoutPlan, LayoutType, ShotLayout
from clip_engine.services.rendering_service import RenderingError, RenderingService, RenderRequest, RenderResult
from clip_engine.services.transcription_service import TranscriptionResult, TranscriptSegment, TranscriptWord
from clip_engine.services.s3_upload_service import ClipArtifact, JobOutput


@pytest.fixture(autouse=True)
def approved_candidates_for_render_resilience(monkeypatch):
    # These tests isolate render/storage failures; coherence failures have their own fixtures.
    from unittest.mock import AsyncMock
    monkeypatch.setattr(pipeline_module.CoherenceReviewer, 'prepare', AsyncMock(return_value=True))


def test_failed_smart_render_falls_back_to_letterbox(monkeypatch, tmp_path):
    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)
    service = RenderingService()

    async def dims(_path):
        return 1920, 1080

    async def no_audio(_path):
        return False

    async def two_shot_plan(video, start, window_ms, w, h, style):
        return ClipLayoutPlan(
            shots=[ShotLayout(0, window_ms, LayoutType.TWO_SHOT,
                              people=[Box(0.2, 0.3, 0.1, 0.2), Box(0.7, 0.3, 0.1, 0.2)])],
            source_width=w, source_height=h,
        )

    graphs = []

    async def flaky_ffmpeg(**kwargs):
        graphs.append(kwargs["filter_complex"])
        if len(graphs) == 1:
            raise RenderingError("FFmpeg failed: synthetic")
        open(kwargs["output_path"], "wb").write(b"mp4")

    monkeypatch.setattr(service, "_get_video_dimensions", dims)
    monkeypatch.setattr(service, "_has_audio", no_audio)
    monkeypatch.setattr(service.layout_analyzer, "analyze", two_shot_plan)
    monkeypatch.setattr(service, "_run_ffmpeg_complex", flaky_ffmpeg)

    result = asyncio.run(service.render_clip(RenderRequest(
        video_path="in.mp4", output_path=str(tmp_path / "clip.mp4"),
        start_time_ms=10_000, end_time_ms=20_000, source_width=1920, source_height=1080,
    )))
    assert len(graphs) == 2
    assert "vstack" in graphs[0] and "vstack" not in graphs[1]
    assert result.layout_type == "fit"


@pytest.mark.parametrize("style, failed", [("auto", True), ("fit", False)])
def test_a_clip_whose_framing_could_not_be_analyzed_is_marked(monkeypatch, tmp_path, style, failed):
    """BUG-313: the whole frame then looked like smart framing's own choice."""
    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)
    service = RenderingService()

    async def dims(_path):
        return 1920, 1080

    async def no_audio(_path):
        return False

    async def broken(*_args, **_kwargs):
        raise RuntimeError("decoder gone")

    async def ffmpeg(**kwargs):
        open(kwargs["output_path"], "wb").write(b"mp4")

    monkeypatch.setattr(service, "_get_video_dimensions", dims)
    monkeypatch.setattr(service, "_has_audio", no_audio)
    monkeypatch.setattr(service.layout_analyzer, "analyze", broken)
    monkeypatch.setattr(service, "_run_ffmpeg_complex", ffmpeg)
    result = asyncio.run(service.render_clip(RenderRequest(
        video_path="in.mp4", output_path=str(tmp_path / "clip.mp4"),
        start_time_ms=0, end_time_ms=10_000, source_width=1920, source_height=1080, layout_style=style,
    )))
    assert (result.framing_failed, result.layout_type, result.render_fallback) == (failed, "fit", None)


@pytest.mark.parametrize("debug_capture, analysis_failed", [(False, False), (True, False), (False, True)])
def test_one_failed_clip_does_not_fail_the_job(monkeypatch, tmp_path, debug_capture, analysis_failed):
    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "local_mode", True)
    monkeypatch.setattr(settings, "local_output_dir", str(tmp_path / "out"))

    pipeline = AIClippingPipeline()
    pipeline.local_mode = True

    async def download(url, output_dir):
        meta = SimpleNamespace(title="Test", duration_seconds=300.0, width=1920, height=1080)
        source = os.path.join(output_dir, "source.mp4")
        with open(source, "wb") as f:
            f.write(b"source")
        return SimpleNamespace(video_path=source, metadata=meta, file_size_bytes=1)

    async def transcribe(video_path, work_dir, keyterms=None, **_range):
        words = [TranscriptWord("hi", 0, 500)]
        return TranscriptionResult(segments=[TranscriptSegment(0, 500, "hi", words=words)], full_text="hi")

    async def plan(**kwargs):
        segments = [ClipPlanSegment(i * 60_000, i * 60_000 + 30_000, 0.9 - i * 0.1) for i in range(3)]
        return ClipPlanResponse(segments=segments, total_clips=3)

    async def render(request: RenderRequest):
        if request.start_time_ms == 60_000:
            raise RenderingError("FFmpeg failed: synthetic")
        open(request.output_path, "wb").write(b"mp4")
        assert request.debug_capture is debug_capture
        trace_path = None
        if debug_capture:
            trace_path = request.output_path + ".framing.json"
            with open(trace_path, "w") as f:
                json.dump({"source": {}, "window": {"requested_start_ms": request.start_time_ms}}, f)
        if request.start_time_ms == 0:
            return RenderResult(output_path=request.output_path, file_size_bytes=3,
                                duration_ms=28_000, layout_type="talking_head", framing_trace_path=trace_path,
                                framing_failed=analysis_failed)
        return RenderResult(output_path=request.output_path, file_size_bytes=3, duration_ms=27_000,
                            layout_type="fit", render_fallback="letterbox", framing_trace_path=trace_path)

    preview_calls = []
    async def preview(source, target, *, progress, duration_ms):
        assert duration_ms == 300000
        progress(0)
        progress(100)
        assert os.path.isfile(source)  # captured before work-directory cleanup
        preview_calls.append(target)
        with open(target, "wb") as f:
            f.write(b"preview")

    monkeypatch.setattr(pipeline.video_downloader, "download_video", download)
    monkeypatch.setattr(pipeline.transcription_service, "transcribe", transcribe)
    monkeypatch.setattr(pipeline.intelligence_planner, "plan_clips", plan)
    monkeypatch.setattr(pipeline.rendering_service, "render_clip", render)
    monkeypatch.setattr(pipeline.rendering_service, "capture_framing_source", preview)
    monkeypatch.setattr(settings.__class__, "temp_directory", property(lambda self: str(tmp_path / "work")))
    completed_outputs = []
    counts = []
    def progress(*args, **kwargs):
        if kwargs.get("output"):
            completed_outputs.append(kwargs["output"])
        if "clips_completed" in kwargs:
            counts.append((kwargs["clips_completed"], kwargs["total_clips"]))
    monkeypatch.setattr(pipeline, "_update_progress", progress)

    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url="local.mp4", job_id="job1", debug_capture=debug_capture)))

    assert result.status == JobStatus.COMPLETED, result.error
    assert not (tmp_path / "work" / "job1").exists()
    assert len(preview_calls) == int(debug_capture)
    if debug_capture:
        for index, source_start in [(0, 0), (1, 120_000)]:
            saved = json.loads((tmp_path / "out" / "job1" / f"clip_{index:02d}.framing.json").read_text())
            assert saved["clip_index"] == index
            assert saved["source"] == {"duration_ms": 300_000, "preview_status": "available"}
            assert saved["window"]["requested_start_ms"] == source_start
        assert (tmp_path / "out" / "job1" / "framing-source.mp4").read_bytes() == b"preview"
    assert (tmp_path / "out" / "job1" / "job_output.json").exists()
    clips = result.output.clips
    assert [c.clip_index for c in clips] == [0, 1]
    # Durations follow the surviving clips (clip 3 became output #2).
    assert [c.duration_ms for c in clips] == [28_000, 27_000]
    assert result.output.metrics["failed_clip_count"] == 1
    assert result.output.metrics["rejected_clip_count"] == 0
    # The page of the running job counts the clips that were made, not the attempts (BUG-204).
    assert max(done for done, _ in counts) == 2 and counts[-1] == (2, 3)
    [failed] = result.output.metrics["failed_clips"]
    assert set(failed) == {"title", "reason"} and failed["reason"] in ("render", "other")
    # Layout records are renumbered with their clips, and the fallback reaches the clip.
    layouts = result.output.metrics["clip_layouts"]
    assert [(c["clip_index"], c["layout_type"]) for c in layouts] == [(0, "talking_head"), (1, "fit")]
    assert [c.render_fallback for c in clips] == [None, "letterbox"]
    assert completed_outputs[0]["clips"][1]["render_fallback"] == "letterbox"
    assert result.output.metrics["requested_settings"]["layout_style"] == "auto"
    assert [c["framing_status"] for c in layouts] == ["analysis_failed" if analysis_failed else "smart", "fallback"]
    json.dumps(result.output.metrics)  # metrics stay JSON-serializable


def test_failed_clips_are_counted_apart_and_get_a_plain_reason():
    # BUG-204: a failed clip was counted as rendered, and one the review turned down as failed.
    from clip_engine.services.ai_clipping_pipeline import render_count, render_failure_reason
    from clip_engine.services.rendering_service import RenderingError, RenderTimeoutError
    assert render_count(3, 10) == "3 of 10 clips made"
    assert render_count(7, 10, 3) == "7 of 10 clips made, 3 failed"
    assert render_count(4, 10, 4, 2) == "4 of 10 clips made, 4 failed, 2 left out by the review"
    assert render_count(1, 1) == "1 of 1 clip made"
    assert render_failure_reason(RenderingError("av_write: No space left on device")) == "disk_full"
    assert render_failure_reason(OSError(28, "full")) == "disk_full"
    assert render_failure_reason(RenderTimeoutError("x")) == "timeout"
    assert render_failure_reason(RenderingError("Conversion failed!")) == "render"
    assert render_failure_reason(KeyError("x")) == "other"
    # When not one clip was made, the app says why with these.
    from clip_engine.error_policy import safe_processing_error
    assert safe_processing_error(RenderTimeoutError("x")) == "Video render took too long"


def test_saved_local_clips_complete_when_final_bookkeeping_fails(monkeypatch, tmp_path):
    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "local_mode", True)
    monkeypatch.setattr(settings, "local_output_dir", str(tmp_path / "out"))
    monkeypatch.setattr(settings.__class__, "temp_directory", property(lambda self: str(tmp_path / "work")))
    pipeline = AIClippingPipeline()
    pipeline.local_mode = True

    async def download(url, output_dir):
        meta = SimpleNamespace(title="Test", duration_seconds=30.0, width=1920, height=1080)
        return SimpleNamespace(video_path=str(tmp_path / "source.mp4"), metadata=meta, file_size_bytes=1)

    async def transcribe(video_path, work_dir, keyterms=None, **_range):
        words = [TranscriptWord("hi", 0, 500)]
        return TranscriptionResult(segments=[TranscriptSegment(0, 500, "hi", words=words)], full_text="hi")

    async def plan(**kwargs):
        segments = [ClipPlanSegment(0, 20_000, 0.8)]
        return ClipPlanResponse(segments=segments, total_clips=1)

    async def render(request):
        open(request.output_path, "wb").write(b"mp4")
        return RenderResult(output_path=request.output_path, file_size_bytes=3, duration_ms=20_000)

    def memory(stage, job_id):
        if stage == "before_manifest_upload":
            raise RuntimeError("synthetic final bookkeeping failure")
        return {"rss": 0.0}

    monkeypatch.setattr(pipeline.video_downloader, "download_video", download)
    monkeypatch.setattr(pipeline.transcription_service, "transcribe", transcribe)
    monkeypatch.setattr(pipeline.intelligence_planner, "plan_clips", plan)
    monkeypatch.setattr(pipeline.rendering_service, "render_clip", render)
    monkeypatch.setattr(pipeline_module, "log_memory_usage", memory)

    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url="local.mp4", job_id="job1")))
    manifest = json.loads((tmp_path / "out" / "job1" / "job_output.json").read_text())
    assert result.status == JobStatus.COMPLETED
    assert result.output.total_clips == 1
    assert manifest["total_clips"] == 1
    assert (tmp_path / "out" / "job1" / "clip_00.mp4").read_bytes() == b"mp4"


def test_local_manifest_write_is_atomic_and_preserves_previous_result(monkeypatch, tmp_path):
    pipeline = AIClippingPipeline.__new__(AIClippingPipeline)
    pipeline.settings = SimpleNamespace(local_output_dir=str(tmp_path))
    manifest = tmp_path / "job1" / "job_output.json"

    pipeline._save_local_json("job1", "job_output", {"job_id": "first"})
    assert json.loads(manifest.read_text())["job_id"] == "first"
    assert not list(manifest.parent.glob(".job_output.*.tmp"))

    def fail_after_partial_write(data, stream, **kwargs):
        stream.write('{"partial":')
        raise RuntimeError("synthetic write failure")

    monkeypatch.setattr(pipeline_module.json, "dump", fail_after_partial_write)
    try:
        pipeline._save_local_json("job1", "job_output", {"job_id": "second"})
    except RuntimeError:
        pass
    else:
        assert False, "Expected JSON write failure"

    assert json.loads(manifest.read_text())["job_id"] == "first"
    assert not list(manifest.parent.glob(".job_output.*.tmp"))


def test_local_clips_link_on_same_volume_and_copy_across_volumes(monkeypatch, tmp_path):
    pipeline = AIClippingPipeline.__new__(AIClippingPipeline)
    pipeline.settings = SimpleNamespace(local_output_dir=str(tmp_path / "out"))
    segment = ClipPlanSegment(0, 1000, 0.8)
    source = tmp_path / "rendered.mp4"
    source.write_bytes(b"rendered clip")

    pipeline._save_clips_locally("linked", [(str(source), segment)])
    linked = tmp_path / "out" / "linked" / "clip_00.mp4"
    assert os.stat(source).st_ino == os.stat(linked).st_ino
    source.unlink()
    assert linked.read_bytes() == b"rendered clip"

    source.write_bytes(b"copied clip")

    def cross_volume(_source, _destination):
        raise OSError(errno.EXDEV, "Different filesystem")

    monkeypatch.setattr(pipeline_module.os, "link", cross_volume)
    pipeline._save_clips_locally("copied", [(str(source), segment)])
    copied = tmp_path / "out" / "copied" / "clip_00.mp4"
    assert copied.read_bytes() == b"copied clip"
    assert os.stat(source).st_ino != os.stat(copied).st_ino


def test_a_clip_that_cannot_be_saved_leaves_the_others_listed(monkeypatch, tmp_path):
    # BUG-234: the output drive filled up at the second of three clips, and all three were thrown away.
    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "local_mode", True)
    monkeypatch.setattr(settings, "local_output_dir", str(tmp_path / "out"))
    monkeypatch.setattr(settings.__class__, "temp_directory", property(lambda self: str(tmp_path / "work")))
    pipeline = AIClippingPipeline()
    pipeline.local_mode = True

    async def download(url, output_dir):
        source = os.path.join(output_dir, "source.mp4")
        open(source, "wb").write(b"source")
        return SimpleNamespace(video_path=source, file_size_bytes=1,
                               metadata=SimpleNamespace(title="Test", duration_seconds=300.0, width=1920, height=1080))

    async def transcribe(video_path, work_dir, keyterms=None, **_range):
        return TranscriptionResult(segments=[TranscriptSegment(0, 500, "hi", words=[TranscriptWord("hi", 0, 500)])], full_text="hi")

    async def plan(**kwargs):
        return ClipPlanResponse(total_clips=3, segments=[
            ClipPlanSegment(i * 60_000, i * 60_000 + 30_000, 0.9 - i * 0.1, summary=f"Clip {i}") for i in range(3)])

    async def render(request):
        open(request.output_path, "wb").write(b"mp4")
        return RenderResult(output_path=request.output_path, file_size_bytes=3, duration_ms=request.start_time_ms + 1000, layout_type="fit")

    def other_drive(_source, _destination):
        raise OSError(errno.EXDEV, "Different filesystem")

    full = {"clip_01.mp4"}
    real_copy = pipeline_module.shutil.copy2

    def copy(source, target):
        if os.path.basename(target) in full:
            open(target, "wb").write(b"half")
            raise OSError(errno.ENOSPC, "No space left on device")
        return real_copy(source, target)

    monkeypatch.setattr(pipeline.video_downloader, "download_video", download)
    monkeypatch.setattr(pipeline.transcription_service, "transcribe", transcribe)
    monkeypatch.setattr(pipeline.intelligence_planner, "plan_clips", plan)
    monkeypatch.setattr(pipeline.rendering_service, "render_clip", render)
    monkeypatch.setattr(pipeline_module.os, "link", other_drive)
    monkeypatch.setattr(pipeline_module.shutil, "copy2", copy)

    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url="local.mp4", job_id="job1")))
    assert result.status == JobStatus.COMPLETED, result.error
    saved = json.loads((tmp_path / "out" / "job1" / "job_output.json").read_text())
    for clips, metrics in [([vars(c) for c in result.output.clips], result.output.metrics), (saved["clips"], saved["metrics"])]:
        assert [(c["clip_index"], c["summary"], c["duration_ms"]) for c in clips] == [(0, "Clip 0", 1000), (2, "Clip 2", 121_000)]
        assert metrics["failed_clips"] == [{"title": "Clip 1", "reason": "disk_full"}]
        assert (metrics["rendered_clip_count"], metrics["failed_clip_count"], metrics["planned_clip_count"]) == (2, 1, 3)
    assert [entry["clip_index"] for entry in result.output.metrics["clip_layouts"]] == [0, 2]
    assert sorted(p.name for p in (tmp_path / "out" / "job1").glob("clip_*")) == ["clip_00.mp4", "clip_02.mp4"]

    # Not one clip saved: the job fails, and says why.
    full.update({"clip_00.mp4", "clip_02.mp4"})
    failed = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url="local.mp4", job_id="job2")))
    assert failed.status == JobStatus.FAILED and "disk space" in failed.error


def test_a_full_output_drive_stops_the_job_before_anything_is_paid_for(monkeypatch, tmp_path):
    pipeline = AIClippingPipeline.__new__(AIClippingPipeline)
    pipeline.settings = SimpleNamespace(local_output_dir=str(tmp_path / "out"))
    work = tmp_path / "work"
    work.mkdir()
    free = [pipeline_module.MIN_OUTPUT_FREE_BYTES - 1]
    monkeypatch.setattr(pipeline_module.shutil, "disk_usage", lambda _path: SimpleNamespace(free=free[0]))
    # The same drive: clips are linked, so nothing is asked.
    pipeline._check_output_space(str(work))
    real_stat = os.stat
    monkeypatch.setattr(pipeline_module.os, "stat", lambda path, *a, **k: SimpleNamespace(st_dev=1 if str(path) == str(work) else 2, st_mode=real_stat(path).st_mode)
                        if str(path) in (str(work), str(tmp_path / "out")) else real_stat(path, *a, **k))
    with pytest.raises(OSError) as error:
        pipeline._check_output_space(str(work))
    assert error.value.errno == errno.ENOSPC
    free[0] += 1
    pipeline._check_output_space(str(work))
    # Review & edit keeps the video too: a file of the person's own is copied, on the same drive as well.
    video = tmp_path / "own.mp4"
    video.write_bytes(b"x" * 1000)
    same_drive = tmp_path / "out"
    for folder in (same_drive, work):
        with pytest.raises(OSError):
            pipeline._check_output_space(str(folder), str(video), True, 60)
        free[0] += 1000 + 60 * pipeline_module.PREVIEW_BYTES_PER_SECOND
        pipeline._check_output_space(str(folder), str(video), True, 60)
        free[0] = pipeline_module.MIN_OUTPUT_FREE_BYTES
    # A download on the same drive is moved, not copied, but its preview needs room too, more of it at 60 fps.
    for fps, size in ((30, 60 * pipeline_module.PREVIEW_BYTES_PER_SECOND), (60, 90 * pipeline_module.PREVIEW_BYTES_PER_SECOND)):
        free[0] = pipeline_module.MIN_OUTPUT_FREE_BYTES + size - 1
        with pytest.raises(OSError):
            pipeline._check_output_space(str(same_drive), str(video), False, 60, fps)
        free[0] += 1
        pipeline._check_output_space(str(same_drive), str(video), False, 60, fps)
