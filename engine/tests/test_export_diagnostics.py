"""BUG-047: an export's own diagnostics must not kill it or hide what failed.

The encoder is stood in for by Python child processes, run through the real _run_cmd and media_process.
"""
import asyncio
import sys

import pytest

from clip_engine.services import media_process as media
from clip_engine.services import rendering_service as module
from clip_engine.services.rendering_service import RenderingError, RenderingService, RenderTimeoutError
from tests.test_render_fallback import render, request_for, service  # noqa: F401  (fixture)


def python(script, *extra):
    return [sys.executable, "-c", script, *extra]


def svc():
    return RenderingService.__new__(RenderingService)


def test_a_long_successful_encode_is_not_killed_for_its_log(tmp_path):
    """Two megabytes of warnings on a render that succeeds: the old 1 MB cap killed it part-way."""
    done = tmp_path / "done"
    script = f"import sys; sys.stderr.write('warning: frame\\n' * 150_000); open({str(done)!r}, 'w').write('ok')"
    asyncio.run(svc()._run_cmd(python(script)))
    assert done.read_text() == "ok", "the process ran to the end"


def test_the_kept_log_is_its_last_part():
    with media.media_process(python("import sys; sys.stderr.write('a' * 2_000_000 + 'END')"), max_stderr=1000, keep_tail=True) as (process, stderr):
        process.stdout.read()
    assert len(stderr) == 1000 and bytes(stderr).endswith(b"END")
    # Without keep_tail a flood still stops a tool (probes keep their hard cap).
    with pytest.raises(media.MediaProcessError):
        with media.media_process(python("import sys; sys.stderr.write('a' * 2_000_000)"), max_stderr=1000) as (process, _):
            process.stdout.read()


def test_a_failure_with_bytes_that_are_not_utf8_is_still_a_rendering_error():
    script = "import sys; sys.stderr.buffer.write(b'Error: tag \\xff\\xfe broke\\n'); sys.exit(1)"
    with pytest.raises(RenderingError, match="broke"):
        asyncio.run(svc()._run_cmd(python(script)))


def test_an_nvenc_failure_among_bad_bytes_still_retries_on_the_cpu():
    service = svc()
    service._gpu_encoder = "h264_nvenc"
    built = []

    def build():
        built.append(service._gpu_encoder)
        if service._gpu_encoder:
            return python("import sys; sys.stderr.buffer.write(b'\\xff OpenEncodeSessionEx failed: out of memory (10)\\n'); sys.exit(1)", "h264_nvenc")
        return python("pass")

    asyncio.run(service._run_encode(build))
    assert built == ["h264_nvenc", None]


def test_a_tool_error_from_the_encode_is_a_rendering_error(monkeypatch):
    def flooded(cmd, **kwargs):
        raise media.MediaProcessError("Media diagnostics exceeded the size limit")
    monkeypatch.setattr(module, "run_media", flooded)
    with pytest.raises(RenderingError):
        asyncio.run(svc()._run_cmd(["ffmpeg", "-i", "x"]))


def test_a_timed_out_encode_does_not_run_down_the_ladder(service, monkeypatch, tmp_path):  # noqa: F811
    def slow(cmd, **kwargs):
        raise media.MediaTimeoutError("Media processing exceeded its time limit")
    monkeypatch.setattr(module, "run_media", slow)
    with pytest.raises(RenderTimeoutError):
        asyncio.run(svc()._run_cmd(["ffmpeg", "-i", "x"]))

    calls = []

    async def render_edit(request, plan, time_map, *args):
        calls.append(plan.is_letterbox_only)
        raise RenderTimeoutError("FFmpeg ran past its time limit")

    monkeypatch.setattr(service, "_render_edit", render_edit)
    with pytest.raises(RenderTimeoutError):
        render(service, request_for(tmp_path))
    assert calls == [False], "two more full-length attempts would hit the same limit"


def test_exports_log_warnings_only(service):  # noqa: F811
    cmd = service._export_command("in.mp4", "out.mp4", 0, 1, "[0:v]null[out]", None, None, "30", (1080, 1920))
    assert cmd[cmd.index("-v") + 1] == "warning"
