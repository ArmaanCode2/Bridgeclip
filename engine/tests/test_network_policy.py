import socket
from unittest.mock import patch

from clip_engine.network_policy import _public_socket_address, public_source_url, resolve_public_destination


def _answer(address):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))]


def _answer6(address):
    return [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", (address, 443, 0, 0))]


def test_public_media_url_requires_global_resolved_destination():
    with patch("clip_engine.network_policy.socket.getaddrinfo", return_value=_answer("8.8.8.8")):
        assert public_source_url("https://video.example.com/movie.mp4")
        assert not public_source_url("file:///etc/passwd")
        assert not public_source_url("https://user:pass@video.example.com/movie.mp4")
        assert not public_source_url("https://video.example.com:8080/movie.mp4")
    with patch("clip_engine.network_policy.socket.getaddrinfo", return_value=_answer("127.0.0.1")):
        assert not public_source_url("https://video.example.com/movie.mp4")
    assert not public_source_url("http://localhost/private")


def test_nat64_and_mapped_non_public_ipv6_destinations_are_rejected():
    import pytest

    blocked = (
        "64:ff9b::127.0.0.1",
        "64:ff9b::169.254.169.254",
        "64:ff9b::10.0.0.1",
        "64:ff9b::192.168.1.1",
        "64:ff9b::0.0.0.0",
        "64:ff9b::224.0.0.1",
        "64:ff9b::192.88.99.1",
        "64:ff9b:1::127.0.0.1",
        "64:ff9b:1:1::10.0.0.1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
        "::ffff:8.8.8.8",
        "::ffff:224.0.0.1",
        "::ffff:192.88.99.1",
        "::127.0.0.1",
        "::8.8.8.8",
        "ff02::1",
        "fe80::1%eth0",
        "64:ff9b::8.8.8.8%eth0",
    )
    from types import SimpleNamespace
    sock = SimpleNamespace(family=socket.AF_INET6, type=socket.SOCK_STREAM, proto=0)
    for addr in blocked:
        with patch("clip_engine.network_policy.socket.getaddrinfo", return_value=_answer6(addr)):
            with pytest.raises(ValueError):
                resolve_public_destination("https://video.example.com/movie.mp4")
            with pytest.raises(OSError):
                _public_socket_address(sock, ("video.example.com", 443))
        with pytest.raises(OSError):
            _public_socket_address(sock, (addr, 443, 0, 0))
    scoped = [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700:4700::1111", 443, 0, 2))]
    with patch("clip_engine.network_policy.socket.getaddrinfo", return_value=scoped):
        with pytest.raises(ValueError):
            resolve_public_destination("https://video.example.com/movie.mp4")
        with pytest.raises(OSError):
            _public_socket_address(sock, ("video.example.com", 443))
    with pytest.raises(OSError):
        _public_socket_address(sock, ("2606:4700:4700::1111", 443, 0, 2))
    for addr in ("64:ff9b::8.8.8.8", "2606:4700:4700::1111"):
        with patch("clip_engine.network_policy.socket.getaddrinfo", return_value=_answer6(addr)):
            assert public_source_url("https://video.example.com/movie.mp4")
            assert _public_socket_address(sock, ("video.example.com", 443))[0] == addr
        assert _public_socket_address(sock, (addr, 443, 0, 0))[0] == addr


def test_youtube_detection_uses_hostname_not_text_in_path():
    from types import SimpleNamespace
    from unittest.mock import patch
    from clip_engine.services.video_downloader import VideoDownloaderService

    settings = SimpleNamespace(local_mode=False, get_proxy_list=lambda: [])
    with patch("clip_engine.services.video_downloader.get_settings", return_value=settings):
        downloader = VideoDownloaderService()
        assert downloader.detect_source_type("https://www.youtube.com/watch?v=test") == "youtube"
        assert downloader.detect_source_type("https://evil.example/youtube.com/watch") == "direct_url"


def test_desktop_bucket_urls_are_not_signed_with_ambient_aws_credentials():
    from types import SimpleNamespace
    from unittest.mock import patch
    from clip_engine.services.video_downloader import VideoDownloaderService

    for local_mode, expected in ((True, "direct_url"), (False, "s3")):
        settings = SimpleNamespace(local_mode=local_mode, get_proxy_list=lambda: [])
        with patch("clip_engine.services.video_downloader.get_settings", return_value=settings):
            downloader = VideoDownloaderService()
            for url in ("https://attacker-bucket.s3.amazonaws.com/video.mp4",
                        "https://s3.us-east-1.amazonaws.com/attacker-bucket/video.mp4"):
                assert downloader.detect_source_type(url) == expected, (local_mode, url)


def test_the_app_and_the_engine_accept_the_same_ports():
    """BUG-317: src/main/network-policy.ts reads the same list, so a refused link is explained before the job starts."""
    import json
    from pathlib import Path

    ports = json.loads((Path(__file__).parents[2] / "tests/fixtures/source-ports.json").read_text(encoding="utf-8"))
    with patch("clip_engine.network_policy.socket.getaddrinfo", return_value=_answer("8.8.8.8")):
        assert ports["accepted"] and all(public_source_url(url) for url in ports["accepted"])
        assert ports["refused"] and not any(public_source_url(url) for url in ports["refused"])
