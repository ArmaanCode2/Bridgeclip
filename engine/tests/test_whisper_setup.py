"""Offline tests for the one-click Whisper setup script (downloads and the GPU test)."""

import errno
import hashlib
import io
import json
import os
import sys
import types
from types import SimpleNamespace

import pytest

from clip_engine.services import whisper_setup as setup


def events(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.strip()]


def fake_local_whisper(backend="faster-whisper", cuda=True):
    return SimpleNamespace(detect_backend=lambda: backend, _cuda_available=lambda name: cuda)


class TestCommandLine:
    def test_unknown_commands_and_models_are_refused(self, capsys):
        assert setup.main(["whisper_setup.py"]) == 1
        assert setup.main(["whisper_setup.py", "delete", "small"]) == 1
        assert setup.main(["whisper_setup.py", "download", "../../evil"]) == 1
        assert [e["reason"] for e in events(capsys)] == ["usage", "usage", "unknown_model"]

    def test_download_without_whisper_installed_says_so(self, capsys, monkeypatch):
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper(backend=None))
        assert setup.download("small") == 1
        assert events(capsys) == [{"event": "error", "reason": "missing_backend", "message": setup.MESSAGES["missing_backend"]}]


class TestErrorClassification:
    def test_download_errors(self):
        assert setup.classify_download_error(OSError(errno.ENOSPC, "No space left on device")) == "disk"
        assert setup.classify_download_error(ConnectionError("reset")) == "network"
        assert setup.classify_download_error(TimeoutError("slow")) == "network"
        assert setup.classify_download_error(type("LocalEntryNotFoundError", (Exception,), {})("offline")) == "network"
        assert setup.classify_download_error(ValueError("odd")) == "failed"

    def test_gpu_errors(self):
        assert setup.classify_gpu_error(RuntimeError("Library cublas64_12.dll is not found or cannot be loaded")) == "gpu_cublas"
        assert setup.classify_gpu_error(RuntimeError("Could not load library cudnn_ops64_9.dll")) == "gpu_cudnn"
        assert setup.classify_gpu_error(RuntimeError("CUDA failed with error out of memory")) == "gpu_memory"
        assert setup.classify_gpu_error(RuntimeError("something else")) == "gpu_failed"


class TestFasterWhisperDownload:
    def install_fake_hub(self, monkeypatch, cache, files, fail=None, content=None, use_blob=False):
        """A huggingface_hub that 'downloads' by writing files into the cache folder."""
        calls = []

        class Api:
            def model_info(self, repo, files_metadata=False, revision=None):
                siblings = [SimpleNamespace(rfilename=name, size=size) for name, size in files.items()]
                siblings.append(SimpleNamespace(rfilename="README.md", size=999_999))  # not a model file
                return SimpleNamespace(siblings=siblings, sha=revision or "abc123")

        def snapshot_download(repo, allow_patterns=None, **kwargs):
            calls.append((repo, allow_patterns, kwargs))
            if fail:
                raise fail
            rev = kwargs.get("revision") or "abc123"
            repo_dir = cache / ("models--" + repo.replace("/", "--"))
            snapshot = repo_dir / "snapshots" / rev
            snapshot.mkdir(parents=True, exist_ok=True)
            for name, size in files.items():
                data = content[name] if content and name in content else b"x" * size
                if use_blob and name == "model.bin":
                    blob = repo_dir / "blobs" / "badblob"
                    blob.parent.mkdir(parents=True, exist_ok=True)
                    blob.write_bytes(data)
                    try:
                        (snapshot / name).symlink_to(blob)
                    except OSError:
                        (snapshot / name).write_bytes(data)
                else:
                    (snapshot / name).write_bytes(data)
            return str(snapshot)

        hub = types.ModuleType("huggingface_hub")
        hub.HfApi = Api
        hub.snapshot_download = snapshot_download
        constants = types.ModuleType("huggingface_hub.constants")
        constants.HF_HUB_CACHE = str(cache)
        monkeypatch.setitem(sys.modules, "huggingface_hub", hub)
        monkeypatch.setitem(sys.modules, "huggingface_hub.constants", constants)
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper())
        return calls

    def test_downloads_only_the_model_files_and_reports_bytes(self, tmp_path, capsys, monkeypatch):
        files = {"model.bin": 3000, "config.json": 10, "tokenizer.json": 20, "vocabulary.txt": 30}
        pin = {"revision": "536b0662742c02347bc0e980a01041f333bce120", "files": {k: hashlib.sha256(b"x" * v).hexdigest() for k, v in files.items()}}
        monkeypatch.setitem(setup.FASTER_WHISPER_PINS, "small", pin)
        calls = self.install_fake_hub(monkeypatch, tmp_path, files)
        assert setup.download("small") == 0
        out = events(capsys)
        total = sum(files.values())
        assert out[0] == {"event": "progress", "done": 0, "total": total}
        assert out[-2] == {"event": "progress", "done": total, "total": total}
        assert out[-1] == {"event": "done", "backend": "faster-whisper"}
        repo, patterns, kwargs = calls[0]
        assert repo == "Systran/faster-whisper-small"
        assert patterns == setup.FASTER_WHISPER_FILES
        assert kwargs["revision"] == pin["revision"]
        refs_main = tmp_path / "models--Systran--faster-whisper-small" / "refs" / "main"
        assert refs_main.read_text(encoding="utf-8").strip() == pin["revision"]

    def test_turbo_comes_from_the_repo_faster_whisper_uses(self, tmp_path, capsys, monkeypatch):
        pin = {"revision": setup.FASTER_WHISPER_PINS["turbo"]["revision"], "files": {"model.bin": hashlib.sha256(b"x" * 5).hexdigest()}}
        monkeypatch.setitem(setup.FASTER_WHISPER_PINS, "turbo", pin)
        calls = self.install_fake_hub(monkeypatch, tmp_path, {"model.bin": 5})
        assert setup.download("turbo") == 0
        assert calls[0][0] == "mobiuslabsgmbh/faster-whisper-large-v3-turbo"
        assert calls[0][2]["revision"] == pin["revision"]

    def test_mismatched_checksum_removes_file_skips_refs_main_and_reports_checksum(self, tmp_path, capsys, monkeypatch):
        files = {"model.bin": 12}
        pin = {"revision": "536b0662742c02347bc0e980a01041f333bce120", "files": {"model.bin": hashlib.sha256(b"good-weights").hexdigest()}}
        monkeypatch.setitem(setup.FASTER_WHISPER_PINS, "small", pin)
        self.install_fake_hub(monkeypatch, tmp_path, files, content={"model.bin": b"corrupt-data"}, use_blob=True)
        repo_dir = tmp_path / "models--Systran--faster-whisper-small"
        blob = repo_dir / "blobs" / "badblob"
        snap_file = repo_dir / "snapshots" / pin["revision"] / "model.bin"
        real_realpath = os.path.realpath
        # Simulate HF symlinked snapshot -> blobs/ even on Windows without symlink privilege.
        monkeypatch.setattr(setup.os.path, "realpath", lambda p: str(blob) if os.path.normpath(p) == os.path.normpath(str(snap_file)) else real_realpath(p))
        assert setup.download("small") == 1
        assert events(capsys)[-1]["reason"] == "checksum"
        assert not snap_file.exists()
        assert not blob.exists()
        assert not (repo_dir / "refs" / "main").exists()

    def test_a_network_failure_is_reported_in_plain_words(self, tmp_path, capsys, monkeypatch):
        self.install_fake_hub(monkeypatch, tmp_path, {"model.bin": 5}, fail=ConnectionError("boom C:\\secret"))
        assert setup.download("small") == 1
        last = events(capsys)[-1]
        assert last["reason"] == "network" and "secret" not in last["message"]

    def test_all_pinned_revisions_and_digests_are_well_formed(self):
        import re
        assert set(setup.FASTER_WHISPER_PINS) == set(setup.FASTER_WHISPER_REPOS)
        for name, pin in setup.FASTER_WHISPER_PINS.items():
            assert re.fullmatch(r"[0-9a-f]{40}", pin["revision"]), name
            assert "model.bin" in pin["files"], name
            for filename, digest in pin["files"].items():
                assert re.fullmatch(r"[0-9a-f]{64}", digest), f"{name}/{filename}: len={len(digest)}"

    def test_checksum_cleanup_never_deletes_outside_repo_root_and_rejects_extra_model_files(self, tmp_path, capsys, monkeypatch):
        outside = tmp_path / "outside.bin"
        outside.write_bytes(b"keep-me")
        pin = {"revision": "536b0662742c02347bc0e980a01041f333bce120", "files": {"model.bin": hashlib.sha256(b"x" * 5).hexdigest()}}
        monkeypatch.setitem(setup.FASTER_WHISPER_PINS, "small", pin)
        self.install_fake_hub(monkeypatch, tmp_path, {"model.bin": 5}, content={"model.bin": b"wrong"})
        snap_file = tmp_path / "models--Systran--faster-whisper-small" / "snapshots" / pin["revision"] / "model.bin"
        real_realpath = os.path.realpath
        monkeypatch.setattr(setup.os.path, "realpath", lambda p: str(outside) if os.path.normpath(p) == os.path.normpath(str(snap_file)) else real_realpath(p))
        assert setup.download("small") == 1
        assert events(capsys)[-1]["reason"] == "checksum"
        assert outside.read_bytes() == b"keep-me"

        monkeypatch.setattr(setup.os.path, "realpath", real_realpath)
        self.install_fake_hub(monkeypatch, tmp_path, {"model.bin": 5, "vocabulary.extra": 3})
        assert setup.download("small") == 1
        assert events(capsys)[-1]["reason"] == "checksum"
        repo_root = tmp_path / "models--Systran--faster-whisper-small"
        assert not (repo_root / "snapshots" / pin["revision"] / "vocabulary.extra").exists()
        assert not (repo_root / "refs" / "main").exists()


class TestStoppedInstall:
    """A copy whose files are all there but were never checked must not be used: an install can be stopped (the
    app closed, the PC off) after the download put the files in place and before their checksums were read."""

    SIZES = {"model.bin": 5, "config.json": 6, "tokenizer.json": 7, "vocabulary.txt": 8}

    def prepare(self, monkeypatch, cache, **options):
        from clip_engine.services import local_whisper
        pin = {"revision": setup.FASTER_WHISPER_PINS["small"]["revision"], "files": {k: hashlib.sha256(b"x" * v).hexdigest() for k, v in self.SIZES.items()}}
        monkeypatch.setitem(setup.FASTER_WHISPER_PINS, "small", pin)
        monkeypatch.setitem(local_whisper.PINS.PINS, "small", pin)
        TestFasterWhisperDownload().install_fake_hub(monkeypatch, cache, self.SIZES, **options)
        repo = cache / "models--Systran--faster-whisper-small"
        return local_whisper.installed_model, repo, str(repo / "snapshots" / pin["revision"])

    def stop_during_the_checks(self, monkeypatch):
        """Ends the install as the app does: nothing after this point runs."""
        with monkeypatch.context() as patch:
            def stopped(_path):
                raise KeyboardInterrupt
            patch.setattr(setup, "_sha256", stopped)
            with pytest.raises(KeyboardInterrupt):
                setup.download("small")

    def test_a_copy_stopped_before_its_checks_is_not_used_until_an_install_finishes(self, tmp_path, monkeypatch):
        installed, repo, pinned = self.prepare(monkeypatch, tmp_path)
        self.stop_during_the_checks(monkeypatch)
        assert sorted(os.listdir(pinned)) == sorted(self.SIZES), "every file is in place"
        assert installed("small") is None
        assert setup.download("small") == 0
        assert installed("small") == pinned
        assert sorted(os.listdir(repo)) == ["refs", "snapshots"], "nothing of the install is left"

    def test_an_older_copy_still_works_beside_a_stopped_install(self, tmp_path, monkeypatch):
        installed, repo, _pinned = self.prepare(monkeypatch, tmp_path)
        older = repo / "snapshots" / ("a" * 40)
        older.mkdir(parents=True)
        for name in self.SIZES:
            (older / name).write_bytes(b"older")
        self.stop_during_the_checks(monkeypatch)
        assert installed("small") == str(older)
        # Also when "main" names the unchecked copy.
        (repo / "refs").mkdir(exist_ok=True)
        (repo / "refs" / "main").write_text(setup.FASTER_WHISPER_PINS["small"]["revision"])
        assert installed("small") == str(older)

    def test_a_copy_that_failed_its_checks_is_not_used(self, tmp_path, monkeypatch):
        """With a file it should not have, every wanted file is still there, but none of them was checked."""
        installed, _repo, _pinned = self.prepare(monkeypatch, tmp_path, content={"model.bin": b"wrong"})
        sizes = {**self.SIZES, "vocabulary.extra": 3}
        TestFasterWhisperDownload().install_fake_hub(monkeypatch, tmp_path, sizes, content={"model.bin": b"wrong"})
        assert setup.download("small") == 1
        assert installed("small") is None

    def test_installing_again_over_a_good_copy_never_takes_it_away(self, tmp_path, monkeypatch):
        installed, _repo, pinned = self.prepare(monkeypatch, tmp_path)
        assert setup.download("small") == 0
        self.stop_during_the_checks(monkeypatch)
        assert installed("small") == pinned
        self.prepare(monkeypatch, tmp_path, fail=ConnectionError("offline"))
        assert setup.download("small") == 1
        assert installed("small") == pinned

    def test_an_install_that_cannot_be_marked_does_not_start(self, tmp_path, monkeypatch):
        self.prepare(monkeypatch, tmp_path)
        calls = TestFasterWhisperDownload().install_fake_hub(monkeypatch, tmp_path, self.SIZES)
        (tmp_path / "models--Systran--faster-whisper-small").write_bytes(b"in the way")
        assert setup.download("small") == 1
        assert calls == []


class TestOpenaiWhisperDownload:
    def install(self, monkeypatch, tmp_path, payload, digest=None):
        digest = digest or hashlib.sha256(payload).hexdigest()
        whisper = types.ModuleType("whisper")
        whisper._MODELS = {"tiny": f"https://openaipublic.azureedge.net/main/whisper/models/{digest}/tiny.pt"}
        monkeypatch.setitem(sys.modules, "whisper", whisper)
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper(backend="openai-whisper"))
        monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path))

        class Response(io.BytesIO):
            headers = {"Content-Length": str(len(payload))}

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        opened = []
        monkeypatch.setattr(setup.urllib.request, "urlopen", lambda url, timeout: opened.append(url) or Response(payload))
        return opened

    def test_downloads_checks_the_checksum_and_moves_the_file_into_place(self, tmp_path, capsys, monkeypatch):
        payload = b"model" * 1000
        opened = self.install(monkeypatch, tmp_path, payload)
        assert setup.download("tiny") == 0
        target = tmp_path / "whisper" / "tiny.pt"
        assert target.read_bytes() == payload and not (tmp_path / "whisper" / "tiny.pt.part").exists()
        assert events(capsys)[-1] == {"event": "done", "backend": "openai-whisper"}
        # Already there and intact: nothing is downloaded again.
        assert setup.download("tiny") == 0 and len(opened) == 1

    def test_a_download_cut_off_part_way_leaves_no_part_file(self, tmp_path, capsys, monkeypatch):
        """BUG-035: a failed or stopped download left a multi-gigabyte .part that nothing listed or removed."""
        payload = b"model" * 1000
        self.install(monkeypatch, tmp_path, payload)

        class Dropped(io.BytesIO):
            headers = {"Content-Length": str(len(payload))}
            def __enter__(self): return self
            def __exit__(self, *exc): return False
            def read(self, size=-1):
                if self.tell() >= 1000:
                    raise ConnectionResetError("connection reset by peer")
                return super().read(min(size, 1000) if size and size > 0 else 1000)

        monkeypatch.setattr(setup.urllib.request, "urlopen", lambda url, timeout: Dropped(payload))
        assert setup.download("tiny") == 1
        assert events(capsys)[-1]["reason"] == "network"
        assert list((tmp_path / "whisper").iterdir()) == []

    def test_a_part_file_left_by_a_stopped_run_is_removed_by_the_next(self, tmp_path, capsys, monkeypatch):
        """A stop ends the process at once, so the next run clears what it left, even when it can't connect."""
        self.install(monkeypatch, tmp_path, b"model")
        stale = tmp_path / "whisper" / "tiny.pt.part"
        stale.parent.mkdir(parents=True, exist_ok=True)
        stale.write_bytes(b"x" * 4096)

        def unreachable(url, timeout):
            raise setup.urllib.error.URLError("no route to host")

        monkeypatch.setattr(setup.urllib.request, "urlopen", unreachable)
        assert setup.download("tiny") == 1
        assert not stale.exists()

    def test_a_damaged_download_is_thrown_away(self, tmp_path, capsys, monkeypatch):
        self.install(monkeypatch, tmp_path, b"corrupted", digest="0" * 64)
        assert setup.download("tiny") == 1
        assert events(capsys)[-1]["reason"] == "checksum"
        assert list((tmp_path / "whisper").iterdir()) == []


class TestGpuTest:
    def test_a_working_gpu(self, capsys, monkeypatch):
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper())
        ran = []
        assert setup.gpu_test("small", run=lambda lw, backend, name: ran.append((backend, name))) == 0
        assert ran == [("faster-whisper", "small")]
        assert events(capsys) == [{"event": "done", "backend": "faster-whisper"}]

    @pytest.mark.parametrize("error, reason", [
        (RuntimeError("Library cublas64_12.dll is not found"), "gpu_cublas"),
        (RuntimeError("Could not locate cudnn_ops64_9.dll"), "gpu_cudnn"),
        (RuntimeError("CUDA failed with error out of memory"), "gpu_memory"),
        (FileNotFoundError("small"), "not_installed"),
        (RuntimeError("unexpected"), "gpu_failed"),
    ])
    def test_each_failure_has_its_own_message(self, capsys, monkeypatch, error, reason):
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper())

        def run(lw, backend, name):
            raise error

        assert setup.gpu_test("small", run=run) == 1
        assert events(capsys)[-1]["reason"] == reason

    def test_it_tests_the_installed_copy_and_never_downloads(self, capsys, monkeypatch):
        pytest.importorskip("numpy")
        loaded = []

        class FakeWhisperModel:
            def __init__(self, model, device, compute_type):
                loaded.append((model, device, compute_type))

            def transcribe(self, audio, **options):
                return iter(()), None

        monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=FakeWhisperModel))
        whisper = fake_local_whisper()
        whisper.installed_model = {"small": "/cache/pinned"}.get
        monkeypatch.setattr(setup, "load_local_whisper", lambda: whisper)
        assert setup.gpu_test("small") == 0
        assert loaded == [("/cache/pinned", "cuda", "float16")]
        assert setup.gpu_test("tiny") == 1
        assert events(capsys)[-1]["reason"] == "not_installed" and len(loaded) == 1

    def test_no_cuda_device_is_reported_before_loading_anything(self, capsys, monkeypatch):
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper(cuda=False))
        assert setup.gpu_test("small", run=lambda *a: pytest.fail("should not run")) == 1
        assert events(capsys)[-1]["reason"] == "gpu_unavailable"


class TestTranscribe:
    def test_installed_means_the_copy_a_job_would_load(self):
        whisper = fake_local_whisper()
        whisper.installed_model = {"small": "/cache/pinned"}.get
        assert setup.model_installed(whisper, "small") is True
        assert setup.model_installed(whisper, "tiny") is False

    def test_each_file_gets_its_text_and_english_only_models_get_english(self, capsys, monkeypatch):
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper())
        seen = []

        def run(path, language, prompt, model, progress, device):
            seen.append((path, language, model, device))
            return {"text": f"words from {path}"}

        assert setup.transcribe("small.en", "gpu", "hi", ["a.wav", "b.wav"], run=run, installed=lambda name: True) == 0
        assert events(capsys) == [{"event": "text", "index": 0, "text": "words from a.wav"},
                                  {"event": "text", "index": 1, "text": "words from b.wav"}, {"event": "done"}]
        assert seen == [("a.wav", "en", "small.en", "gpu"), ("b.wav", "en", "small.en", "gpu")]

    def test_auto_language_and_failures(self, capsys, monkeypatch):
        monkeypatch.setattr(setup, "load_local_whisper", lambda: fake_local_whisper())
        languages = []
        assert setup.transcribe("small", "cpu", "auto", ["a.wav"], run=lambda p, lang, *a: languages.append(lang) or {"text": ""},
                                installed=lambda name: True) == 0
        assert languages == [None]
        capsys.readouterr()

        class Missing(Exception):
            reason = "local_whisper_missing"

        def broken(*args):
            raise Missing("not installed")

        assert setup.transcribe("small", "cpu", "auto", ["a.wav"], run=broken, installed=lambda name: True) == 1
        assert events(capsys)[-1]["reason"] == "missing_backend"
        # A model that is not downloaded is never fetched silently for captions.
        assert setup.transcribe("small", "cpu", "auto", ["a.wav"], run=lambda *a: pytest.fail("should not run"),
                                installed=lambda name: False) == 1
        assert events(capsys)[-1]["reason"] == "transcribe_not_installed"
        assert setup.transcribe("bogus", "cpu", "auto", ["a.wav"]) == 1
        assert events(capsys)[-1]["reason"] == "unknown_model"
        assert setup.main(["whisper_setup.py", "transcribe", "small", "cpu", "auto"]) == 1, "no files"
