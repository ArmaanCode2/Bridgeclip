"""BUG-028: download failures carry a reason, so the job names the real cause."""

import asyncio
from types import SimpleNamespace

import httpx
import pytest

import clip_engine.services.video_downloader as module
from clip_engine.services.video_downloader import VideoDownloadError


@pytest.fixture
def service(monkeypatch):
    monkeypatch.setattr(module, "get_settings",
                        lambda: SimpleNamespace(local_mode=True, max_download_duration_seconds=21600))
    return module.VideoDownloaderService()


@pytest.mark.parametrize("message, reason", [
    ("ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video", "unavailable"),
    ("ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader", "unavailable"),
    ("ERROR: [youtube] abc: Join this channel to get access to members-only content", "unavailable"),
    ("ERROR: [youtube] abc: The uploader has not made this video available in your country", "unavailable"),
    ("ERROR: unable to download video data: HTTP Error 403: Forbidden", "blocked"),
    ("ERROR: [youtube] abc: Sign in to confirm you're not a bot", "blocked"),
    ("ERROR: [youtube] abc: This live event will begin in 3 hours", "live"),
    ("ERROR: [youtube] abc: Premieres in 2 days", "live"),
    ("ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.", "unavailable"),
    ("ERROR: Postprocessing: Conversion failed!", None),
    # "bot" alone is part of many words and ids; it never means the service refused.
    ("ERROR: both video and audio formats failed to merge", None),
])
def test_yt_dlp_messages_are_given_a_reason(message, reason):
    assert module.ytdlp_failure_reason(message) == reason


def test_a_source_over_20_gb_says_so():
    with pytest.raises(VideoDownloadError) as caught:
        module.VideoDownloaderService._check_source_size(21 * 1024 ** 3)
    assert caught.value.reason == "too_large"


class _RawStream(httpx.AsyncByteStream):
    def __init__(self, data: bytes):
        self._data = data
        self.reads = 0
        self.closed = False

    async def __aiter__(self):
        self.reads += 1
        yield self._data

    async def aclose(self):
        self.closed = True


def offline(monkeypatch, handler):
    """Direct links go to `handler` instead of the network, past the public-address check."""
    monkeypatch.setattr(module, "resolve_public_destination", lambda url: SimpleNamespace(
        url=url, host_header="example.com", hostname="example.com"))
    real = httpx.AsyncClient

    def wrapped(request):
        res = handler(request)
        if not res.is_stream_consumed:
            return res
        return httpx.Response(res.status_code, headers=res.headers, stream=_RawStream(res.content))

    class Offline(real):
        def __init__(self, **kwargs):
            kwargs.pop("transport", None)
            super().__init__(transport=httpx.MockTransport(wrapped), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", Offline)


def test_a_direct_link_that_answers_404_is_a_link_error(service, monkeypatch, tmp_path):
    offline(monkeypatch, lambda request: httpx.Response(404))
    with pytest.raises(VideoDownloadError) as caught:
        asyncio.run(service._download_direct_url("https://example.com/video.mp4", str(tmp_path / "source.mp4")))
    assert caught.value.reason == "link_error"
    assert not (tmp_path / "source.mp4").exists()


def test_a_direct_link_that_cannot_be_reached_says_so(service, monkeypatch, tmp_path):
    def refuse(request):
        raise httpx.ConnectError("connection refused", request=request)
    offline(monkeypatch, refuse)
    with pytest.raises(VideoDownloadError) as caught:
        asyncio.run(service._download_direct_url("https://example.com/video.mp4", str(tmp_path / "source.mp4")))
    assert caught.value.reason == "unreachable"


@pytest.mark.parametrize("url, title", [
    ("https://example.com/videos/My%20talk.mp4?token=abc", "My talk"),
    ("https://example.com/download", "download"),
    ("https://example.com/", "Video link"),
    ("https://example.com/%0A%1B.mp4", "Video link"),
    ("https://example.com/" + "a" * 400 + ".mp4", "a" * 200),
])
def test_a_direct_link_is_titled_from_its_address_not_the_work_folder(service, monkeypatch, tmp_path, url, title):
    """BUG-038: ffprobe's filename (the engine's temporary path) became the title in the Library and Jobs."""
    offline(monkeypatch, lambda request: httpx.Response(200, content=b"video bytes"))

    async def probe(path):
        # ffprobe reports the file it read: the work folder's copy.
        return module.VideoMetadata(title=path, duration_seconds=30.0, width=1920, height=1080, fps=30.0,
                                    format_id="mp4", extractor="ffprobe")

    monkeypatch.setattr(service, "_get_video_metadata_ffprobe", probe)
    result = asyncio.run(service._download_direct_url(url, str(tmp_path / "source.mp4")))
    assert result.metadata.title == title
    assert str(tmp_path) not in result.metadata.title


class FakeYoutubeDL:
    """yt-dlp's YoutubeDL with a fixed answer: an info dict, or an exception to raise."""
    answer = None

    def __init__(self, _opts):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def extract_info(self, _url, download=False):
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


def video_info(service, monkeypatch, answer):
    monkeypatch.setattr(FakeYoutubeDL, "answer", answer)
    monkeypatch.setattr(module.yt_dlp, "YoutubeDL", FakeYoutubeDL)
    with pytest.raises(VideoDownloadError) as caught:
        asyncio.run(service._get_video_info("https://www.youtube.com/watch?v=abcdefghijk"))
    return caught.value.reason


def test_the_engine_names_a_playlist_a_live_stream_and_a_private_video(service, monkeypatch):
    assert video_info(service, monkeypatch, {"_type": "playlist", "entries": []}) == "playlist"
    assert video_info(service, monkeypatch, {"_type": "video", "is_live": True, "duration": 120}) == "live"
    assert video_info(service, monkeypatch, module.yt_dlp.utils.DownloadError("ERROR: [youtube] abc: Private video")) == "unavailable"
    assert video_info(service, monkeypatch, module.yt_dlp.utils.DownloadError("ERROR: [youtube] abc: Sign in to confirm you're not a bot")) == "blocked"
    assert video_info(service, monkeypatch, module.yt_dlp.utils.DownloadError("ERROR: both formats were rejected")) is None


@pytest.mark.parametrize("seconds, reason", [(30_000, "too_long"), (0, "live")])
def test_the_engine_names_a_video_too_long_or_not_finished_before_downloading(service, monkeypatch, tmp_path, seconds, reason):
    async def info(_url, deadline=None):
        return SimpleNamespace(duration_seconds=seconds)
    monkeypatch.setattr(service, "_get_video_info", info)
    with pytest.raises(VideoDownloadError) as caught:
        asyncio.run(service._download_from_youtube("https://www.youtube.com/watch?v=abcdefghijk", str(tmp_path / "source.mp4"), str(tmp_path), None))
    assert caught.value.reason == reason


def test_a_local_file_that_is_not_a_video_or_is_gone_says_which(service, tmp_path):
    garbage = tmp_path / "notes.mp4"
    garbage.write_bytes(b"this is not a video at all")
    with pytest.raises(VideoDownloadError) as caught:
        asyncio.run(service._use_local_file(str(garbage)))
    assert caught.value.reason == "unreadable"
    with pytest.raises(VideoDownloadError) as caught:
        asyncio.run(service._use_local_file(str(tmp_path / "moved-away.mp4")))
    assert caught.value.reason == "local_missing"


def test_direct_download_requests_identity_uses_aiter_raw_and_checks_compression(service, monkeypatch, tmp_path):
    seen_headers = []
    stream = _RawStream(b"fake gzip")

    def handler(request):
        seen_headers.append(request.headers.get("accept-encoding"))
        return httpx.Response(200, stream=stream, headers={"content-encoding": "gzip"})

    offline(monkeypatch, handler)
    with pytest.raises(VideoDownloadError, match="compressed"):
        asyncio.run(service._download_direct_url("https://example.com/video.mp4", str(tmp_path / "source.mp4")))
    assert seen_headers == ["identity"]
    assert stream.reads == 0 and stream.closed
    assert not (tmp_path / "source.mp4").exists()


def test_direct_download_follows_gzipped_redirect_and_reports_gzipped_404(service, monkeypatch, tmp_path):
    mode = {"missing": False}

    def redirect_handler(request):
        if mode["missing"]:
            return httpx.Response(404, stream=_RawStream(b""), headers={"content-encoding": "gzip"})
        if request.url.path == "/start":
            return httpx.Response(302, stream=_RawStream(b""), headers={"location": "/target", "content-encoding": "gzip"})
        return httpx.Response(200, content=b"video bytes")

    offline(monkeypatch, redirect_handler)

    async def probe(path):
        return module.VideoMetadata(title=path, duration_seconds=1.0, width=640, height=360, fps=30.0,
                                    format_id="mp4", extractor="ffprobe")

    monkeypatch.setattr(service, "_get_video_metadata_ffprobe", probe)
    result = asyncio.run(service._download_direct_url("https://example.com/start", str(tmp_path / "source.mp4")))
    assert result.file_size_bytes == len(b"video bytes")

    mode["missing"] = True
    with pytest.raises(VideoDownloadError) as caught:
        asyncio.run(service._download_direct_url("https://example.com/missing", str(tmp_path / "missing.mp4")))
    assert caught.value.reason == "link_error"


@pytest.mark.parametrize("length", ["", "-1", "+10", "1_000", "abc", "   ", "9" * 5000])
def test_direct_download_rejects_invalid_content_length(service, monkeypatch, tmp_path, length):
    offline(monkeypatch, lambda request: httpx.Response(200, stream=_RawStream(b"ok"), headers={"content-length": length}))
    with pytest.raises(VideoDownloadError, match="Invalid source size"):
        asyncio.run(service._download_direct_url("https://example.com/video.mp4", str(tmp_path / "source.mp4")))


def test_direct_download_checks_free_space_for_large_chunk_without_content_length(service, monkeypatch, tmp_path):
    calls = []

    def check(directory, remaining):
        calls.append(remaining)
        if remaining >= 64 * 1024 * 1024:
            raise VideoDownloadError("No space left on device for this video")

    monkeypatch.setattr(service, "_check_free_space", check)
    offline(monkeypatch, lambda request: httpx.Response(200, stream=_RawStream(b"x" * (65 * 1024 * 1024))))
    with pytest.raises(VideoDownloadError, match="No space left"):
        asyncio.run(service._download_direct_url("https://example.com/big.mp4", str(tmp_path / "source.mp4")))
    assert calls == [0, 65 * 1024 * 1024]
    assert not (tmp_path / "source.mp4").exists()


def test_direct_download_checks_free_space_before_writing(service, monkeypatch, tmp_path):
    calls = []

    def refuse_space(directory, remaining):
        calls.append((directory, remaining))
        raise VideoDownloadError("No space left on device for this video")

    monkeypatch.setattr(service, "_check_free_space", refuse_space)
    offline(monkeypatch, lambda request: httpx.Response(200, stream=_RawStream(b"bytes"), headers={"content-length": "5"}))
    with pytest.raises(VideoDownloadError, match="No space left"):
        asyncio.run(service._download_direct_url("https://example.com/video.mp4", str(tmp_path / "source.mp4")))
    assert calls == [(str(tmp_path), 5)]
    assert not (tmp_path / "source.mp4").exists()


def test_direct_download_uses_aiter_raw_not_aiter_bytes(service, monkeypatch, tmp_path):
    def fail_aiter_bytes(self, *args, **kwargs):
        raise AssertionError("aiter_bytes must not be used")

    monkeypatch.setattr(httpx.Response, "aiter_bytes", fail_aiter_bytes)
    offline(monkeypatch, lambda request: httpx.Response(200, stream=_RawStream(b"video bytes")))

    async def probe(path):
        return module.VideoMetadata(title=path, duration_seconds=1.0, width=640, height=360, fps=30.0,
                                    format_id="mp4", extractor="ffprobe")

    monkeypatch.setattr(service, "_get_video_metadata_ffprobe", probe)
    result = asyncio.run(service._download_direct_url("https://example.com/v.mp4", str(tmp_path / "source.mp4")))
    assert result.file_size_bytes == len(b"video bytes")
