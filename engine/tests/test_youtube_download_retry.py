"""A YouTube 403 on freshly extracted media URLs is retried with a new extraction."""
import asyncio
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from clip_engine.services import video_downloader as module

URL = 'https://www.youtube.com/watch?v=qY3_rbtMtm4'
FORBIDDEN = 'ERROR: unable to download video data: HTTP Error 403: Forbidden'


@pytest.fixture
def service(monkeypatch):
    monkeypatch.setattr(module, 'get_settings', lambda: SimpleNamespace(local_mode=True, max_download_duration_seconds=21600))
    return module.VideoDownloaderService()


def fake_youtube(monkeypatch, service, failures):
    """Each yt-dlp run raises the next failure, then writes the media once they run out."""
    runs, sleeps = [], []
    monkeypatch.setattr(module, 'guarded_public_connections', nullcontext)
    monkeypatch.setattr(module, 'guarded_ytdlp_children', lambda deadline: nullcontext())
    monkeypatch.setattr(module.time, 'sleep', sleeps.append)
    metadata = module.VideoMetadata('Talk', 60, 1280, 720, 30, 'youtube', 'Channel')
    service._get_video_info = AsyncMock(return_value=metadata)
    service._get_video_metadata_ffprobe = AsyncMock(return_value=metadata)
    failures = list(failures)

    class FakeYDL:
        def __init__(self, options):
            self.options = options
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def download(self, urls):
            runs.append(self.options['format'])
            Path(self.options['outtmpl'] + '.part').write_bytes(b'partial')
            if failures:
                raise module.yt_dlp.utils.DownloadError(failures.pop(0))
            Path(self.options['outtmpl']).write_bytes(b'media')
    monkeypatch.setattr(module.yt_dlp, 'YoutubeDL', FakeYDL)
    return runs, sleeps


def oversize_youtube(monkeypatch, service, too_large_runs):
    """yt-dlp whose first runs report, through the progress hook, a file over the 20 GB limit."""
    runs = []
    monkeypatch.setattr(module, 'guarded_public_connections', nullcontext)
    monkeypatch.setattr(module, 'guarded_ytdlp_children', lambda deadline: nullcontext())
    metadata = module.VideoMetadata('Talk', 60, 1280, 720, 30, 'youtube', 'Channel')
    service._get_video_info = AsyncMock(return_value=metadata)
    service._get_video_metadata_ffprobe = AsyncMock(return_value=metadata)

    class FakeYDL:
        def __init__(self, options):
            self.options = options
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def download(self, urls):
            runs.append(self.options)
            Path(self.options['outtmpl'] + '.part').write_bytes(b'partial')
            if len(runs) <= too_large_runs:
                for hook in self.options['progress_hooks']:
                    hook({'status': 'downloading', 'downloaded_bytes': 1024, 'total_bytes': module.MAX_SOURCE_BYTES + 1})
            Path(self.options['outtmpl']).write_bytes(b'media')
    monkeypatch.setattr(module.yt_dlp, 'YoutubeDL', FakeYDL)
    return runs


def test_a_source_over_20_gb_falls_back_to_a_lower_resolution(service, monkeypatch, tmp_path):
    """BUG-037: a best format over 20 GB failed the job instead of trying the next resolution down."""
    runs = oversize_youtube(monkeypatch, service, too_large_runs=1)
    asyncio.run(service.download_video(URL, str(tmp_path)))
    assert [run['format_sort'] for run in runs] == [module.YOUTUBE_FORMAT_SORT, ['hdr:SDR', 'res:1440', 'fps']]
    assert runs[1]['format'] == runs[0]['format']
    # yt-dlp's own cap ends a run quietly with no file, so the progress hook is the one size check.
    assert all('max_filesize' not in run for run in runs)
    assert (tmp_path / 'source.mp4').read_bytes() == b'media'


def test_a_source_over_20_gb_at_every_resolution_says_so(service, monkeypatch, tmp_path):
    runs = oversize_youtube(monkeypatch, service, too_large_runs=99)
    with pytest.raises(module.VideoDownloadError) as caught:
        asyncio.run(service.download_video(URL, str(tmp_path)))
    assert caught.value.reason == 'too_large'
    assert [run['format_sort'][1] for run in runs] == ['res:2160', 'res:1440', 'res:1080', 'res:720']
    assert not list(tmp_path.iterdir())


def test_a_youtube_fragment_that_never_arrives_fails_the_attempt(service, monkeypatch, tmp_path):
    """BUG-042: yt-dlp skips a lost fragment by default and reports success, leaving a hole in the source."""
    runs = oversize_youtube(monkeypatch, service, too_large_runs=0)
    asyncio.run(service.download_video(URL, str(tmp_path)))
    assert runs and all(run['skip_unavailable_fragments'] is False for run in runs)


LOST_FRAGMENT = ["ERROR: Got error: HTTP Error 404: Not Found. Giving up after 10 retries",
                 "ERROR: fragment 12 not found, unable to continue"]


@pytest.mark.parametrize("message", LOST_FRAGMENT)
def test_a_lost_fragment_is_retried_with_fresh_links(service, monkeypatch, tmp_path, message):
    """A fragment's link went stale mid-download (BUG-042): fresh links, not 'video unavailable'."""
    runs, sleeps = fake_youtube(monkeypatch, service, [message])
    asyncio.run(service.download_video(URL, str(tmp_path)))
    assert len(runs) == 2 and sleeps == [2]
    assert (tmp_path / 'source.mp4').read_bytes() == b'media'


@pytest.mark.parametrize("message", LOST_FRAGMENT)
def test_a_fragment_lost_on_every_try_is_not_called_unavailable(service, monkeypatch, tmp_path, message):
    runs, _ = fake_youtube(monkeypatch, service, [message] * 5)
    with pytest.raises(module.VideoDownloadError) as caught:
        asyncio.run(service.download_video(URL, str(tmp_path)))
    assert len(runs) == module.YOUTUBE_TRANSIENT_ATTEMPTS
    assert caught.value.reason is None, "the general download failure, not 'unavailable, private or removed'"


def test_one_forbidden_media_url_is_retried_with_fresh_extraction(service, monkeypatch, tmp_path):
    runs, sleeps = fake_youtube(monkeypatch, service, [FORBIDDEN])
    asyncio.run(service.download_video(URL, str(tmp_path)))
    assert runs == [module.YOUTUBE_FORMAT_SELECTORS[0]] * 2
    assert sleeps == [2]
    assert (tmp_path / 'source.mp4').read_bytes() == b'media'


def test_persistent_forbidden_fails_after_bounded_retries(service, monkeypatch, tmp_path):
    runs, sleeps = fake_youtube(monkeypatch, service, [FORBIDDEN] * 5)
    with pytest.raises(module.VideoDownloadError):
        asyncio.run(service.download_video(URL, str(tmp_path)))
    assert len(runs) == module.YOUTUBE_TRANSIENT_ATTEMPTS
    assert sleeps == [2, 5]
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize('error', ['ERROR: unable to download video data: HTTP Error 404: Not Found',
                                   'ERROR: unable to download webpage: HTTP Error 429: Too Many Requests'])
def test_missing_video_or_rate_limit_is_not_retried(service, monkeypatch, tmp_path, error):
    runs, sleeps = fake_youtube(monkeypatch, service, [error])
    with pytest.raises(module.VideoDownloadError):
        asyncio.run(service.download_video(URL, str(tmp_path)))
    assert len(runs) == 1 and sleeps == []


@pytest.mark.parametrize('message, transient', [
    (FORBIDDEN, True),
    ('ERROR: unable to download video data: HTTP Error 503: Service Unavailable', True),
    ('ERROR: unable to download video data: <urlopen error timed out>', True),
    ('Connection reset by peer', True),
    ('ERROR: unable to download video data: HTTP Error 408: Request Timeout', True),
    ('ERROR: unable to download video data: HTTP Error 404: Not Found', False),
    ('ERROR: unable to download webpage: HTTP Error 429: Too Many Requests', False),
    ('ERROR: Postprocessing: Conversion failed!', False),
])
def test_transient_classification(message, transient):
    assert module.is_transient_download_error(message) is transient
