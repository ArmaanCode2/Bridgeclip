"""A source of up to ten hours can be clipped: local files and links alike (raised from six hours)."""

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

import clip_engine.services.video_downloader as module
from clip_engine.config import Settings
from clip_engine.services.video_downloader import VideoDownloadError

TEN_HOURS = 10 * 60 * 60


def test_the_engine_allows_ten_hours():
    settings = Settings()
    assert settings.max_video_duration_seconds == TEN_HOURS
    assert settings.max_download_duration_seconds == TEN_HOURS


@pytest.mark.parametrize("seconds, allowed", [(TEN_HOURS, True), (TEN_HOURS + 1, False), (6 * 60 * 60 + 1, True)])
def test_a_local_file_up_to_ten_hours_is_used_and_a_longer_one_is_refused(monkeypatch, tmp_path, seconds, allowed):
    # As the desktop app runs the engine: local mode, so a path is a local file (never cloud storage).
    monkeypatch.setattr(module, "get_settings", lambda: Settings(local_mode=True))
    service = module.VideoDownloaderService()
    source = tmp_path / "long.mp4"
    source.write_bytes(b"video")

    async def local(path):
        return SimpleNamespace(video_path=path, metadata=SimpleNamespace(duration_seconds=seconds))

    monkeypatch.setattr(service, "_use_local_file", local)
    if allowed:
        result = asyncio.run(service.download_video(str(source), str(tmp_path / "out")))
        assert result.metadata.duration_seconds == seconds
    else:
        with pytest.raises(VideoDownloadError) as caught:
            asyncio.run(service.download_video(str(source), str(tmp_path / "out")))
        assert caught.value.reason == "too_long"


@pytest.mark.parametrize("seconds, allowed", [(TEN_HOURS, True), (7 * 60 * 60, True), (TEN_HOURS + 2, False)])
def test_transcription_reads_audio_up_to_ten_hours(monkeypatch, seconds, allowed):
    """The whole source's audio goes through one length check before it is cut into parts."""
    from clip_engine.services import transcription_service as stt
    monkeypatch.setattr(stt, "run_media", lambda *args, **kwargs: SimpleNamespace(stdout=f"{seconds}.0\n"))
    if allowed:
        assert stt.TranscriptionService._audio_duration("audio.wav") == seconds
    else:
        with pytest.raises(stt.TranscriptionError) as caught:
            stt.TranscriptionService._audio_duration("audio.wav")
        assert caught.value.reason == "audio_duration_unknown"


def test_the_twitch_message_names_the_ten_hour_limit():
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
    import bridge_runner
    failure = bridge_runner.describe_failure("Twitch VOD duration is invalid or too long")
    assert "ten hour" in failure["message"] and "six" not in failure["message"]
    assert "under ten hours" in failure["hint"]
