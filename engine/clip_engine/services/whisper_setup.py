"""
One-click setup for built-in Whisper, run by the desktop app with the engine's Python.

    python whisper_setup.py download <model>
    python whisper_setup.py gpu-test <model>
    python whisper_setup.py transcribe <model> <device> <language> <wav>...

``download`` fetches a model into the cache the engine reads from (the
Hugging Face hub cache for faster-whisper, ``~/.cache/whisper`` for
openai-whisper), so the first clip job does not stall on a silent download.
``gpu-test`` loads an installed model on the GPU and runs it on one second of
silence, which is the only reliable way to know that the CUDA libraries work.

Output is one JSON object per line on stdout:

    {"event": "progress", "done": <bytes>, "total": <bytes>}
    {"event": "done"}
    {"event": "error", "reason": "<code>", "message": "<plain words>"}

Messages are fixed strings, so no path or library error text reaches the app.
The app stops a download by ending this process; a partial Hugging Face
download resumes next time, a partial openai-whisper file is discarded.

This file imports nothing from the engine package, like local_whisper.py,
which it loads from its own folder.
"""

import errno
import fnmatch
import hashlib
import importlib.util
import json
import os
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable, Optional

# Predictable byte-by-byte downloads, and nothing written to the console.
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

# faster-whisper's own model table (faster_whisper/utils.py), for the models the app lists.
FASTER_WHISPER_REPOS = {
    "tiny.en": "Systran/faster-whisper-tiny.en",
    "tiny": "Systran/faster-whisper-tiny",
    "base.en": "Systran/faster-whisper-base.en",
    "base": "Systran/faster-whisper-base",
    "small.en": "Systran/faster-whisper-small.en",
    "small": "Systran/faster-whisper-small",
    "medium.en": "Systran/faster-whisper-medium.en",
    "medium": "Systran/faster-whisper-medium",
    "large-v3": "Systran/faster-whisper-large-v3",
    "turbo": "mobiuslabsgmbh/faster-whisper-large-v3-turbo",
}
# The files faster_whisper.utils.download_model asks for.
FASTER_WHISPER_FILES = ["config.json", "preprocessor_config.json", "model.bin", "tokenizer.json", "vocabulary.*"]
# Pinned Hugging Face commit SHAs and SHA-256 digests (fetched read-only from HF API on 2026-12-21).
FASTER_WHISPER_PINS = {
    "tiny.en": {
        "revision": "0d3d19a32d3338f10357c0889762bd8d64bbdeba",
        "files": {
            "config.json": "14b1b421a90349bc551b881461426b561a874049cb9e4c4864f2ca384f6a7cc5",
            "model.bin": "1a5afae06a4db91c975c9a9d78be5cc110ee4ea022ad57d55492e4550e936b2a",
            "tokenizer.json": "929c5252409436dce1b38a75d1abbcb5e132d170d8e324e4e04ed915fa2d22df",
            "vocabulary.txt": "ff77588746d3a2595d32ab5b69ffd7b95ce2441ac57533cb66fc3eb575a115cf",
        },
    },
    "tiny": {
        "revision": "d90ca5fe260221311c53c58e660288d3deb8d356",
        "files": {
            "config.json": "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8",
            "model.bin": "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    },
    "base.en": {
        "revision": "3d3d5dee26484f91867d81cb899cfcf72b96be6c",
        "files": {
            "config.json": "f3bc3821e9fc76a27bae538e11ae5b677dcdd352b4600429ce7951d398569aeb",
            "model.bin": "2a166925539a16005f14ff328359f9b9adb9dc4fb631bb3b227526862e93e2ef",
            "tokenizer.json": "929c5252409436dce1b38a75d1abbcb5e132d170d8e324e4e04ed915fa2d22df",
            "vocabulary.txt": "ff77588746d3a2595d32ab5b69ffd7b95ce2441ac57533cb66fc3eb575a115cf",
        },
    },
    "base": {
        "revision": "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66",
        "files": {
            "config.json": "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a",
            "model.bin": "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    },
    "small.en": {
        "revision": "d1d751a5f8271d482d14ca55d9e2deeebbae577f",
        "files": {
            "config.json": "666a9605530ac1f61fa8177f3702b4dacec9966749e42610839fcc32661d5fae",
            "model.bin": "62b2a45b05ee59acb4a5341b33ee35e041395d378d418a18acfe4c9e768ee37a",
            "tokenizer.json": "929c5252409436dce1b38a75d1abbcb5e132d170d8e324e4e04ed915fa2d22df",
            "vocabulary.txt": "ff77588746d3a2595d32ab5b69ffd7b95ce2441ac57533cb66fc3eb575a115cf",
        },
    },
    "small": {
        "revision": "536b0662742c02347bc0e980a01041f333bce120",
        "files": {
            "config.json": "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828",
            "model.bin": "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    },
    "medium.en": {
        "revision": "a29b04bd15381511a9af671baec01072039215e3",
        "files": {
            "config.json": "4a1848ebabe7938d9797c15a2e8e4ce1d36e6fd4a43d096ae5955257c67c7962",
            "model.bin": "11b220779aea4c6f3ce9d2549c8a95ea869ed84066864b999531ef53e594fe5b",
            "tokenizer.json": "929c5252409436dce1b38a75d1abbcb5e132d170d8e324e4e04ed915fa2d22df",
            "vocabulary.txt": "ff77588746d3a2595d32ab5b69ffd7b95ce2441ac57533cb66fc3eb575a115cf",
        },
    },
    "medium": {
        "revision": "08e178d48790749d25932bbc082711ddcfdfbc4f",
        "files": {
            "config.json": "3622a2ddc41ec0e0fd4e68c13c6830f03b90c38d89aaad184de02c8c642cf807",
            "model.bin": "9b45e1009dcc4ab601eff815b61d80e60ce3fd8c74c1a14f4a282258286b51ae",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    },
    "large-v3": {
        "revision": "edaa852ec7e145841d8ffdb056a99866b5f0a478",
        "files": {
            "config.json": "a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9",
            "model.bin": "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1",
            "preprocessor_config.json": "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711",
            "tokenizer.json": "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca",
            "vocabulary.json": "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1",
        },
    },
    "turbo": {
        "revision": "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
        "files": {
            "config.json": "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e",
            "model.bin": "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da",
            "preprocessor_config.json": "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711",
            "tokenizer.json": "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd",
            "vocabulary.json": "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1",
        },
    },
}

PROGRESS_INTERVAL_SECONDS = 0.5
CHUNK_BYTES = 1024 * 1024

MESSAGES = {
    "usage": "Unknown setup command.",
    "unknown_model": "Choose a model from the list.",
    "missing_backend": "Whisper is not installed for BridgeClip's Python.",
    "network": "Could not download the model. Check your internet connection and try again.",
    "disk": "There is not enough free disk space for this model.",
    "checksum": "The download was damaged. Try again.",
    "failed": "Could not download the model.",
    "not_installed": "Install the model before testing the GPU.",
    "gpu_unavailable": "No NVIDIA GPU with CUDA was found.",
    "gpu_cublas": "The GPU libraries are missing (cuBLAS). Use Enable GPU to install them.",
    "gpu_cudnn": "The GPU libraries are missing (cuDNN). Use Enable GPU to install them.",
    "gpu_memory": "The model does not fit in your video memory. Pick a smaller model or use CPU.",
    "gpu_failed": "Whisper could not run on the GPU.",
    "transcribe_model": "The Whisper model could not be loaded. Install it in Settings.",
    "transcribe_failed": "Local Whisper could not transcribe the audio.",
    "transcribe_not_installed": "The Whisper model is not installed. Install it in Settings.",
}


def emit(event: str, **fields: Any) -> None:
    print(json.dumps({"event": event, **fields}), flush=True)


def fail(reason: str) -> int:
    emit("error", reason=reason, message=MESSAGES.get(reason, MESSAGES["failed"]))
    return 1


def load_local_whisper() -> Any:
    path = Path(__file__).with_name("local_whisper.py")
    spec = importlib.util.spec_from_file_location("bridgeclip_local_whisper", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def classify_download_error(exc: BaseException) -> str:
    if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
        return "disk"
    name = type(exc).__name__.lower()
    text = str(exc).lower()
    if any(word in name for word in ("connect", "timeout", "http", "network", "offline", "localentrynotfound", "urlerror")):
        return "network"
    if "no space" in text:
        return "disk"
    return "failed"


def _regular_file_bytes(folder: str) -> int:
    """Bytes in the regular files directly inside a folder; links are not counted."""
    total = 0
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                if entry.is_file(follow_symlinks=False):
                    # os.stat, not entry.stat: on Windows the directory listing keeps a stale
                    # size for a file that is still being written.
                    total += os.stat(entry.path, follow_symlinks=False).st_size
    except OSError:
        pass
    return total


def _watch(measure: Callable[[], int], total: int) -> Callable[[], None]:
    """Reports progress twice a second until the returned function is called."""
    stop = threading.Event()

    def run() -> None:
        last = -1
        while not stop.wait(PROGRESS_INTERVAL_SECONDS):
            done = min(total, measure()) if total else measure()
            if done != last:
                emit("progress", done=done, total=total)
                last = done

    thread = threading.Thread(target=run, daemon=True)
    thread.start()

    def finish() -> None:
        stop.set()
        thread.join(timeout=2)

    return finish


def download_faster_whisper(name: str) -> int:
    from huggingface_hub import HfApi, snapshot_download
    from huggingface_hub.constants import HF_HUB_CACHE

    repo = FASTER_WHISPER_REPOS[name]
    pin = FASTER_WHISPER_PINS[name]
    revision = pin["revision"]
    info = HfApi().model_info(repo, revision=revision, files_metadata=True)
    wanted = [s for s in info.siblings or [] if any(fnmatch.fnmatch(s.rfilename, p) for p in FASTER_WHISPER_FILES)]
    total = sum(int(s.size or 0) for s in wanted)
    folder = os.path.join(HF_HUB_CACHE, "models--" + repo.replace("/", "--"))
    # Downloads land in blobs/ (as .incomplete files first). Where Windows cannot make links,
    # finished files move on into the snapshot folder, so both are measured.
    measure = lambda: _regular_file_bytes(os.path.join(folder, "blobs")) + \
        _regular_file_bytes(os.path.join(folder, "snapshots", revision))
    emit("progress", done=min(total, measure()), total=total)
    finish = _watch(measure, total)
    try:
        snapshot_dir = snapshot_download(repo, revision=revision, allow_patterns=FASTER_WHISPER_FILES)
    finally:
        finish()
    snapshot_dir = snapshot_dir or os.path.join(folder, "snapshots", revision)
    repo_root = os.path.realpath(folder)

    def remove_bad(path: str) -> None:
        target = os.path.realpath(path)
        try:
            _remove(path)
        except OSError:
            pass
        try:
            if os.path.commonpath([repo_root, target]) == repo_root:
                _remove(target)
        except (OSError, ValueError):
            pass

    for entry in os.listdir(snapshot_dir):
        if any(fnmatch.fnmatch(entry, p) for p in FASTER_WHISPER_FILES) and entry not in pin["files"]:
            remove_bad(os.path.join(snapshot_dir, entry))
            return fail("checksum")
    for rel_name, expected_sha256 in pin["files"].items():
        path = os.path.join(snapshot_dir, rel_name)
        if not os.path.isfile(path) or _sha256(path) != expected_sha256:
            remove_bad(path)
            return fail("checksum")
    # Record refs/main atomically only after verification, so faster-whisper finds the pinned model offline.
    refs_dir = os.path.join(folder, "refs")
    os.makedirs(refs_dir, exist_ok=True)
    refs_main = os.path.join(refs_dir, "main")
    refs_tmp = refs_main + f".{os.getpid()}.tmp"
    try:
        with open(refs_tmp, "w", encoding="utf-8") as handle:
            handle.write(revision)
        os.replace(refs_tmp, refs_main)
    except BaseException:
        _remove(refs_tmp)
        raise
    emit("progress", done=total, total=total)
    return 0


def openai_whisper_root() -> str:
    # The folder whisper.load_model downloads to by default.
    default = os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(os.getenv("XDG_CACHE_HOME", default), "whisper")


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(CHUNK_BYTES), b""):
            digest.update(block)
    return digest.hexdigest()


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def download_openai_whisper(name: str) -> int:
    import whisper

    url = whisper._MODELS["turbo" if name == "turbo" else name]
    expected = url.split("/")[-2]
    root = openai_whisper_root()
    os.makedirs(root, exist_ok=True)
    target = os.path.join(root, os.path.basename(url))
    if os.path.isfile(target) and _sha256(target) == expected:
        size = os.path.getsize(target)
        emit("progress", done=size, total=size)
        return 0
    partial = target + ".part"
    # The download starts again from nothing, so an earlier run's .part (a stop ends that process at once,
    # with no chance to clean up) is only gigabytes of waste; so is this run's when it fails (BUG-035).
    _remove(partial)
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            total = int(response.headers.get("Content-Length") or 0)
            done = 0
            last_report = 0.0
            with open(partial, "wb") as output:
                while True:
                    block = response.read(CHUNK_BYTES)
                    if not block:
                        break
                    output.write(block)
                    done += len(block)
                    now = time.monotonic()
                    if now - last_report >= PROGRESS_INTERVAL_SECONDS:
                        emit("progress", done=done, total=total)
                        last_report = now
    except BaseException:
        _remove(partial)
        raise
    if _sha256(partial) != expected:
        os.remove(partial)
        return fail("checksum")
    os.replace(partial, target)
    emit("progress", done=done, total=total or done)
    return 0


def download(name: str) -> int:
    local_whisper = load_local_whisper()
    if name not in FASTER_WHISPER_REPOS:
        return fail("unknown_model")
    backend = local_whisper.detect_backend()
    if backend is None:
        return fail("missing_backend")
    try:
        code = download_faster_whisper(name) if backend == "faster-whisper" else download_openai_whisper(name)
    except Exception as exc:  # noqa: BLE001 - every failure becomes one fixed message
        return fail(classify_download_error(exc))
    if code == 0:
        emit("done", backend=backend)
    return code


def classify_gpu_error(exc: BaseException) -> str:
    text = f"{type(exc).__name__} {exc}".lower()
    if "out of memory" in text:
        return "gpu_memory"
    if "cublas" in text:
        return "gpu_cublas"
    if "cudnn" in text:
        return "gpu_cudnn"
    return "gpu_failed"


def gpu_test(name: str, run: Optional[Callable[[Any, str, str], None]] = None) -> int:
    local_whisper = load_local_whisper()
    if name not in FASTER_WHISPER_REPOS:
        return fail("unknown_model")
    backend = local_whisper.detect_backend()
    if backend is None:
        return fail("missing_backend")
    if not local_whisper._cuda_available(backend):
        return fail("gpu_unavailable")
    try:
        (run or _run_on_gpu)(local_whisper, backend, name)
    except FileNotFoundError:
        return fail("not_installed")
    except Exception as exc:  # noqa: BLE001 - every failure becomes one fixed message
        return fail(classify_gpu_error(exc))
    emit("done", backend=backend)
    return 0


def _run_on_gpu(local_whisper: Any, backend: str, name: str) -> None:
    """Loads the model on the GPU and transcribes 30 seconds of silence the way a job does.

    30 seconds is one full Whisper window, and beam size, word timestamps and float16
    match a clip job, so the memory it needs is close to a real run.
    """
    import numpy as np

    silence = np.zeros(16000 * 30, dtype=np.float32)
    if backend == "faster-whisper":
        from faster_whisper import WhisperModel

        model_id = "large-v3-turbo" if name == "turbo" else name
        try:
            model = WhisperModel(model_id, device="cuda", compute_type="float16", local_files_only=True)
        except Exception as exc:
            # A model that is not downloaded surfaces as the hub's LocalEntryNotFoundError.
            if type(exc).__name__ == "LocalEntryNotFoundError":
                raise FileNotFoundError(name) from None
            raise
        segments, _ = model.transcribe(silence, beam_size=5, word_timestamps=True, vad_filter=False,
                                       condition_on_previous_text=False, language="en")
        list(segments)
        return
    import whisper

    if not os.path.isfile(os.path.join(openai_whisper_root(), os.path.basename(whisper._MODELS[name]))):
        raise FileNotFoundError(name)
    model = whisper.load_model(name, device="cuda")
    model.transcribe(silence, fp16=True, verbose=None, condition_on_previous_text=False)


TRANSCRIBE_REASONS = {
    "local_whisper_missing": "missing_backend",
    "local_whisper_model": "transcribe_model",
    "local_whisper_gpu": "gpu_failed",
}


def model_installed(local_whisper: Any, name: str) -> bool:
    """Whether the engine's Whisper already has this model, so using it downloads nothing."""
    backend = local_whisper.detect_backend()
    try:
        if backend == "faster-whisper":
            from huggingface_hub import try_to_load_from_cache

            return isinstance(try_to_load_from_cache(FASTER_WHISPER_REPOS[name], "model.bin"), str)
        if backend == "openai-whisper":
            import whisper

            return os.path.isfile(os.path.join(openai_whisper_root(), os.path.basename(whisper._MODELS[name])))
    except Exception:  # noqa: BLE001 - an unreadable cache counts as not installed
        return False
    return False


def transcribe(model: str, device: str, language: str, paths: list[str],
               run: Optional[Callable[..., dict]] = None, installed: Optional[Callable[[str], bool]] = None) -> int:
    """Transcribes short WAV files (16 kHz mono PCM) for the app, one text line per file.

    Used for writing titles and captions, so only the text is returned. The model
    loads once and stays loaded for every file.
    """
    local_whisper = load_local_whisper()
    if model not in FASTER_WHISPER_REPOS:
        return fail("unknown_model")
    if device not in ("auto", "cpu", "gpu"):
        return fail("usage")
    if local_whisper.detect_backend() is None:
        return fail("missing_backend")
    # Titles and captions never trigger a silent multi-gigabyte download.
    if not (installed or (lambda name: model_installed(local_whisper, name)))(model):
        return fail("transcribe_not_installed")
    chosen_language = None if language in ("", "auto") else language
    if model.endswith(".en"):
        chosen_language = "en"
    for index, path in enumerate(paths):
        try:
            result = (run or local_whisper._run_builtin)(path, chosen_language, None, model, None, device)
        except Exception as exc:  # noqa: BLE001 - every failure becomes one fixed message
            return fail(TRANSCRIBE_REASONS.get(getattr(exc, "reason", ""), "transcribe_failed"))
        emit("text", index=index, text=str(result.get("text") or ""))
    emit("done")
    return 0


def main(argv: list[str]) -> int:
    if len(argv) >= 6 and argv[1] == "transcribe":
        return transcribe(argv[2], argv[3], argv[4], argv[5:])
    if len(argv) != 3 or argv[1] not in ("download", "gpu-test"):
        return fail("usage")
    return download(argv[2]) if argv[1] == "download" else gpu_test(argv[2])


if __name__ == "__main__":
    sys.exit(main(sys.argv))
