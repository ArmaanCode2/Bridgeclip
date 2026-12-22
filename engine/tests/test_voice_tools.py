"""BUG-120: narration that is not in Latin letters.

The word tokens keep a-z and 0-9 only, so a script line in Devanagari, Cyrillic or Chinese has few or
no tokens. The check used to score "no tokens on either side" as a perfect match, and the aligner
skipped such words as "only symbols". Both now say what happened: the paragraph was not compared, and
its words were not matched. English lines, and lines in accented Latin letters, are scored as before.
"""

import sys
from types import SimpleNamespace

import pytest

from longform import voice_tools

HINDI = "नमस्ते दुनिया"  # "namaste duniya"
RUSSIAN = "привет мир"  # "privet mir"


def test_a_line_in_another_script_is_not_compared_instead_of_scoring_100_percent():
    for line in (HINDI, RUSSIAN):
        assert voice_tools.subtokens(line.split()[0]) == []
        assert voice_tools.check_ratio(line, "something else entirely")[0] is None
        assert voice_tools.check_ratio(line, line)[0] is None
        assert voice_tools.check_ratio(line, "")[0] is None


def test_a_mostly_non_latin_line_with_a_number_or_a_name_is_still_not_compared():
    # A few Latin tokens in a Hindi line would be scored against everything that was heard.
    assert voice_tools.check_ratio(HINDI + " 2024 में NASA", "namaste duniya")[0] is None


def test_text_written_without_spaces_is_not_scored_on_the_few_latin_tokens_in_it():
    # One "word" here is a whole clause. A digit or a name inside it gives it a token, and the line
    # would be scored on those tokens alone: 100% for a garbled take, or 0% for a good one.
    japanese = (
        "東京は2024年にオリンピックを開催しました。"
        " NASAも参加しました。"
    )
    assert voice_tools.check_ratio(japanese, "東京は2024年に何か NASA")[0] is None
    chinese = "我们在2024年去了北京。"
    assert voice_tools.check_ratio(chinese, "2024")[0] is None
    thai = "สวัสดีครับ ปี 2024"
    assert voice_tools.check_ratio(thai, "2024")[0] is None


def test_english_lines_are_scored_as_before():
    exact, script, heard = voice_tools.check_ratio("The cat sat on 3 mats.", "the cat sat on three mats")
    assert exact == 1.0
    assert script == heard == ["the", "cat", "sat", "on", "three", "mats"]
    assert voice_tools.check_ratio("The cat sat on the mat", "a dog ran off")[0] < 0.5
    # One word in another alphabet does not switch the check off for an English line.
    ratio = voice_tools.check_ratio("The value of π is known", "the value of pi is known")[0]
    assert ratio is not None and 0.8 < ratio < 1.0
    # Nothing to say and nothing heard is still a match; so is a line of symbols only.
    assert voice_tools.check_ratio("", "")[0] == 1.0
    assert voice_tools.check_ratio("— …", "")[0] == 1.0


def test_accented_latin_text_is_scored_as_before():
    # Accented letters are dropped on both sides alike, so these lines compare as they always did.
    assert voice_tools.check_ratio("À bientôt", "à bientôt")[0] == 1.0
    assert voice_tools.check_ratio("Il va à Paris", "il va à paris")[0] == 1.0
    assert voice_tools.check_ratio("à é", "")[0] == 1.0


def test_a_word_in_another_script_is_something_to_hear():
    for word in ("नमस्ते", "привет", "π", "東京", "cat", "3"):
        assert voice_tools.nothing_to_hear(word) is False, word
    # Symbols, and Latin words the tokens drop on both sides alike, are skipped as before.
    for word in ("—", "…", "...", "“”", "", "à", "é", "À"):
        assert voice_tools.nothing_to_hear(word) is True, word


def test_read_wav_rejects_bad_headers_tiny_resample_and_resamples_in_blocks(tmp_path):
    import io
    import json
    import struct
    import wave
    import numpy as np
    import pytest

    def make_wav_bytes(channels=1, width=2, rate=48000, frames=b""):
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(channels)
            wf.setsampwidth(width)
            wf.setframerate(rate)
            wf.writeframes(frames)
        return buf.getvalue()

    def expect_fail(path):
        captured = io.StringIO()
        import sys
        old = sys.stdout
        sys.stdout = captured
        try:
            with pytest.raises(SystemExit) as exc:
                voice_tools.read_wav(str(path), rate=16000)
            assert exc.value.code == 2
        finally:
            sys.stdout = old
        assert json.loads(captured.getvalue())["error"]

    # Sample rate 0 in raw WAV header.
    bad_rate = bytearray(make_wav_bytes(rate=48000, frames=b"\x00\x00" * 10))
    struct.pack_into("<I", bad_rate, 24, 0)
    struct.pack_into("<I", bad_rate, 28, 0)
    p_rate = tmp_path / "rate0.wav"
    p_rate.write_bytes(bytes(bad_rate))
    expect_fail(p_rate)

    # 1-sample 48 kHz WAV -> target 0 when downsampling to 16 kHz.
    p_one = tmp_path / "one.wav"
    p_one.write_bytes(make_wav_bytes(rate=48000, frames=b"\x00\x10"))
    expect_fail(p_one)

    # Truncated 3-byte PCM payload (not divisible by 3).
    bad_trunc = tmp_path / "trunc.wav"
    raw = bytearray(make_wav_bytes(width=3, rate=16000, frames=b"\x00\x00\x00\x00\x00\x00"))
    bad_trunc.write_bytes(bytes(raw[:-1]))
    expect_fail(bad_trunc)

    # Crafted absurd sample rate rejected before allocating huge FFT/buffers.
    bad_hi_rate = bytearray(make_wav_bytes(rate=48000, frames=b"\x00\x00" * 10))
    struct.pack_into("<I", bad_hi_rate, 24, 300_000_000)
    struct.pack_into("<I", bad_hi_rate, 28, 600_000_000)
    p_hi = tmp_path / "hi_rate.wav"
    p_hi.write_bytes(bytes(bad_hi_rate))
    expect_fail(p_hi)

    # Oversized frame count header rejected before readframes allocates.
    huge_hdr = bytearray(make_wav_bytes(rate=48000, frames=b"\x00\x00" * 10))
    struct.pack_into("<I", huge_hdr, 40, 0x70000000)
    struct.pack_into("<I", huge_hdr, 4, 0x70000024)
    p_huge = tmp_path / "huge.wav"
    p_huge.write_bytes(bytes(huge_hdr))
    expect_fail(p_huge)

    # Multi-block resample (12s 440Hz sine at 48 kHz -> 16 kHz) preserves length and frequency.
    sr = 48000
    t = np.arange(sr * 12, dtype=np.float32) / sr
    sig = (0.5 * np.sin(2 * np.pi * 440.0 * t) * 32767.0).astype("<i2").tobytes()
    p_sine = tmp_path / "sine12.wav"
    p_sine.write_bytes(make_wav_bytes(rate=sr, frames=sig))
    out = voice_tools.read_wav(str(p_sine), rate=16000)
    assert abs(len(out) - 16000 * 12) <= 2
    spec = np.abs(np.fft.rfft(out[16000:32000]))
    peak_hz = np.argmax(spec)
    assert abs(peak_hz - 440) <= 2

    # Non-integer tail ratio (44100 -> 16000 with +1 sample) keeps phase continuous across blocks.
    sr2 = 44100
    t2 = np.arange(sr2 * 2 + 1, dtype=np.float64) / sr2
    sig2 = (0.5 * np.sin(2 * np.pi * 1000.0 * t2) * 32767.0).astype("<i2").tobytes()
    p_sine2 = tmp_path / "sine44100.wav"
    p_sine2.write_bytes(make_wav_bytes(rate=sr2, frames=sig2))
    out2 = voice_tools.read_wav(str(p_sine2), rate=16000)
    t_out2 = np.arange(len(out2), dtype=np.float64) / 16000.0
    expected2 = 0.5 * np.sin(2 * np.pi * 1000.0 * t_out2)
    assert np.max(np.abs(out2[1000:-1000] - expected2[1000:-1000])) < 0.01

    # Coprime sample rate (48001 -> 16000) stays phase-continuous across block boundaries.
    sr3 = 48001
    t3 = np.arange(sr3 * 2 + 1, dtype=np.float64) / sr3
    sig3 = (0.5 * np.sin(2 * np.pi * 1000.0 * t3) * 32767.0).astype("<i2").tobytes()
    p_sine3 = tmp_path / "sine48001.wav"
    p_sine3.write_bytes(make_wav_bytes(rate=sr3, frames=sig3))
    out3 = voice_tools.read_wav(str(p_sine3), rate=16000)
    t_out3 = np.arange(len(out3), dtype=np.float64) / 16000.0
    expected3 = 0.5 * np.sin(2 * np.pi * 1000.0 * t_out3)
    assert np.max(np.abs(out3[1000:-1000] - expected3[1000:-1000])) < 0.01

    # Anti-aliasing check: 10 kHz sine at 48 kHz must be attenuated when downsampling to 16 kHz.
    sig_alias = (0.5 * np.sin(2 * np.pi * 10000.0 * (np.arange(48000, dtype=np.float64) / 48000.0)) * 32767.0).astype("<i2").tobytes()
    p_alias = tmp_path / "alias.wav"
    p_alias.write_bytes(make_wav_bytes(rate=48000, frames=sig_alias))
    out_alias = voice_tools.read_wav(str(p_alias), rate=16000)
    assert float(np.max(np.abs(out_alias[1000:-1000]))) < 0.01

    # Invalid target rates (tiny, bool, nan) must fail cleanly instead of allocating huge tap matrices.
    for bad_rate in (1, True, float("nan")):
        with pytest.raises(SystemExit):
            voice_tools.read_wav(str(p_alias), rate=bad_rate)


def test_voice_checks_load_the_same_installed_copy_as_clip_jobs(tmp_path, monkeypatch, capsys):
    """BUG-044: loading by name followed the cache's "main", and could fetch a missing tokenizer."""
    constants = pytest.importorskip("huggingface_hub.constants")
    monkeypatch.setattr(constants, "HF_HUB_CACHE", str(tmp_path))
    loaded = []

    class FakeWhisperModel:
        def __init__(self, model, **options):
            loaded.append((model, options))

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=FakeWhisperModel))
    from clip_engine.services import local_whisper
    pin = local_whisper.PINS.PINS["small.en"]
    repo = tmp_path / "models--Systran--faster-whisper-small.en"
    for revision in (pin["revision"], "f" * 40):
        (repo / "snapshots" / revision).mkdir(parents=True)
        for file in pin["files"]:
            (repo / "snapshots" / revision / file).write_bytes(b"x")
    (repo / "refs").mkdir()
    (repo / "refs" / "main").write_text("f" * 40)

    voice_tools.load_model("small.en", 2)
    assert loaded == [(str(repo / "snapshots" / pin["revision"]), {"device": "cpu", "compute_type": "int8", "cpu_threads": 2})]
    with pytest.raises(SystemExit):
        voice_tools.load_model("tiny")
    assert "Whisper tiny is not in the local model cache" in capsys.readouterr().out
    assert len(loaded) == 1
