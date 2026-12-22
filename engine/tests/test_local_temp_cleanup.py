"""Local jobs discard downloaded and intermediate media on every exit path."""

import asyncio

import pytest

from clip_engine.services import ai_clipping_pipeline as pipeline_module
from clip_engine.services.ai_clipping_pipeline import AIClippingPipeline, ClippingJobRequest, JobStatus


@pytest.mark.parametrize("failure", [RuntimeError("test failure"), asyncio.CancelledError()])
def test_local_work_directory_is_removed_after_failure_or_cancellation(monkeypatch, tmp_path, failure):
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "local_mode", True)
    monkeypatch.setattr(settings, "local_output_dir", str(tmp_path / "out"))
    monkeypatch.setattr(settings.__class__, "temp_directory", property(lambda self: str(tmp_path / "work")))

    pipeline = AIClippingPipeline()

    async def fail_after_download_starts(url, output_dir):
        (tmp_path / "work" / "job1" / "downloaded-source.mp4").write_bytes(b"test media")
        raise failure

    monkeypatch.setattr(pipeline.video_downloader, "download_video", fail_after_download_starts)
    request = ClippingJobRequest(video_url="https://example.com/video", job_id="job1")

    if isinstance(failure, asyncio.CancelledError):
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(pipeline.process_video(request))
    else:
        result = asyncio.run(pipeline.process_video(request))
        assert result.status == JobStatus.FAILED

    assert not (tmp_path / "work" / "job1").exists()


@pytest.mark.parametrize("closes", [True, False])
def test_a_job_closes_the_framing_connections_however_it_ends(monkeypatch, tmp_path, closes):
    """BUG-061: the layout analyzer's HTTP client was never closed. A close that fails doesn't change the job's result."""
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "local_mode", True)
    monkeypatch.setattr(settings, "local_output_dir", str(tmp_path / "out"))
    monkeypatch.setattr(settings.__class__, "temp_directory", property(lambda self: str(tmp_path / "work")))
    pipeline = AIClippingPipeline()
    analyzer = pipeline.rendering_service.layout_analyzer
    clients = []

    async def fail(url, output_dir):
        clients.append(await analyzer._get_client())
        raise RuntimeError("test failure")

    monkeypatch.setattr(pipeline.video_downloader, "download_video", fail)
    if not closes:
        async def broken():
            raise RuntimeError("close failed")
        monkeypatch.setattr(analyzer, "close", broken)
    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url="https://example.com/video", job_id="job1")))
    assert result.status == JobStatus.FAILED
    assert clients[0].is_closed is closes
    assert not (tmp_path / "work" / "job1").exists()
