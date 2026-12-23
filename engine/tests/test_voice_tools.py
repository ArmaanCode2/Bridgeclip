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


# ---- Word times from the sound --------------------------------------------------------------------------

RATE = 16000


def sound(*parts):
    """Parts of (seconds, dB) as one steady tone each."""
    import numpy as np

    out = []
    for seconds, level in parts:
        t = np.arange(int(seconds * RATE)) / RATE
        out.append(np.sqrt(2) * 10 ** (level / 20) * np.sin(2 * np.pi * 220 * t))
    return np.concatenate(out).astype("float32")


class FakeAligner(voice_tools.Aligner):
    """Answers with the given spans, moved by where the piece of sound starts; keeps what was asked."""

    def __init__(self, spans):
        super().__init__(None, "en")
        self.answer = spans
        self.asked = []

    def spans(self, samples, words):
        self.asked.append((round(len(samples) / RATE, 2), list(words)))
        return self.answer(samples, words) if callable(self.answer) else self.answer


def test_a_number_whisper_writes_as_one_word_gives_every_script_word_its_own_time():
    words = ["about", "seven", "hundred", "and", "fifty", "billion", "dollars"]
    heard = [{"w": "about", "start": 0.1, "end": 0.5}, {"w": "$750", "start": 0.5, "end": 1.4}, {"w": "billion", "start": 1.4, "end": 2.0}]
    spans = [[0.1, 0.5], [0.5, 0.8], [0.8, 1.05], [1.05, 1.15], [1.15, 1.4], [1.4, 2.0], [2.0, 2.6]]
    times = voice_tools.paragraph_times(FakeAligner(spans), sound((2.8, -14)), words, 0.0, 2.8, heard)
    assert all(end - start >= 0.09 for start, end in times), times
    assert [round(start, 2) for start, _ in times] == [0.1, 0.5, 0.8, 1.05, 1.15, 1.4, 2.0]


def test_a_stray_sound_and_a_hiss_before_the_first_word_are_not_its_start():
    # 0.2 s of stray sound, 0.5 s of hiss louder than a clean room, then the word and the rest.
    samples = sound((0.2, -19), (0.5, -36), (0.3, -12), (0.4, -13), (0.3, -40))
    times = FakeAligner([[0.0, 1.0], [1.0, 1.4]]).words(samples, ["What", "if"])
    assert abs(times[0][0] - 0.7) <= 0.03
    # The last word ends with its sound, not with the file.
    assert abs(times[1][1] - 1.4) <= 0.05


class FakeModel:
    """find_alignment and transcribe with set answers; the sound itself is only measured."""

    def __init__(self, pieces, hears=()):
        self.model = self
        self.pieces = [{"word": word, "start": start, "end": end} for word, start, end in pieces]
        self.hears, self.heard = list(hears), []

    def feature_extractor(self, samples):
        import numpy as np

        return np.zeros((80, int(len(samples) / RATE * 100)))

    def encode(self, features):
        return features

    def find_alignment(self, tokenizer, tokens, features, frames):
        return [self.pieces]

    def transcribe(self, samples, **options):
        self.heard.append(round(len(samples) / RATE, 2))
        text = self.hears.pop(0)
        words = [SimpleNamespace(word=f" {word}", start=i * 0.3, end=i * 0.3 + 0.3) for i, word in enumerate(text.split())]
        return [SimpleNamespace(words=words, text=text)], SimpleNamespace(language="en")


def real_aligner(monkeypatch, model):
    audio = SimpleNamespace(pad_or_trim=lambda features: features)
    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(audio=audio))
    monkeypatch.setitem(sys.modules, "faster_whisper.audio", audio)
    aligner = voice_tools.Aligner(model, "en")
    aligner.tokenizer = lambda samples: SimpleNamespace(encode=lambda text: [1, 2, 3])
    return aligner


def test_the_pause_after_a_comma_is_not_part_of_the_word_before_it(monkeypatch):
    # "Today, one shop": the comma's time covers the pause and the first sound of "one".
    samples = sound((0.5, -12), (0.6, -60), (0.9, -12))
    model = FakeModel([(" Today", 0.0, 0.5), (",", 0.5, 1.2), (" one", 1.2, 1.5), (" shop", 1.5, 2.0)])
    aligner = real_aligner(monkeypatch, model)
    times = aligner.words(samples, ["Today,", "one", "shop"])
    assert times[0][0] == 0.0, "the first word is not moved behind its own pause"
    assert abs(times[0][1] - 0.5) <= 0.01
    assert voice_tools.take_extent(model, aligner, samples, ["Today,", "one", "shop"])[0] == 0.0
    assert model.heard == [], "nothing but silence is cut, so nothing is heard again"


def test_a_pause_inside_a_number_is_not_before_it(monkeypatch):
    samples = sound((0.6, -12), (0.4, -60), (1.0, -12))
    pieces = [(" 2", 0.0, 0.4), (",", 0.4, 0.6), ("500", 0.6, 1.3), (",", 1.3, 1.4), ("000", 1.4, 1.6), (" people", 1.6, 2.0)]
    times = real_aligner(monkeypatch, FakeModel(pieces)).words(samples, ["2,500,000", "people"])
    assert times[0] == [0.0, 1.6]


def test_a_cut_that_would_lose_a_word_is_not_made(monkeypatch):
    # The words were placed wrongly: the start is behind the first spoken word.
    samples = sound((0.5, -12), (0.5, -60), (1.0, -12))
    pieces = [(" Why", 0.95, 1.2), (" because", 1.2, 1.5), (" nobody", 1.5, 2.0)]
    words = ["Why?", "Because", "nobody"]
    model = FakeModel(pieces, ["why because nobody", "because nobody"])
    assert voice_tools.take_extent(model, real_aligner(monkeypatch, model), samples, words) is None
    # A stray sound before the first word: the same words are heard without it, so it goes.
    model = FakeModel(pieces, ["oh why because nobody", "why because nobody"])
    start, _ = voice_tools.take_extent(model, real_aligner(monkeypatch, model), samples, words)
    assert abs(start - 1.0) <= 0.06
    # Half a number is not the number.
    model = FakeModel([(" 2,500,000", 0.95, 1.5), (" people", 1.5, 2.0)], ["2,500,000 people", "500,000 people"])
    assert voice_tools.take_extent(model, real_aligner(monkeypatch, model), samples, ["2,500,000", "people"]) is None
    # A script Whisper's words can't be compared with: a short sound may go, half a second of speech may not.
    model = FakeModel(pieces, ["\u0915\u094d\u092f\u094b\u0902"])
    long = sound((0.8, -12), (0.15, -60), (1.05, -12))
    assert voice_tools.take_extent(model, real_aligner(monkeypatch, model), long, words) is None


def test_a_pause_belongs_to_no_word_and_a_word_without_one_keeps_its_start():
    samples = sound((0.5, -12), (0.4, -60), (0.5, -12), (0.5, -13))
    times = FakeAligner([[0.0, 0.5], [0.5, 1.4], [1.4, 1.9]]).words(samples, ["wait", "there", "now"])
    assert times[0][0] == 0.0
    assert abs(times[1][0] - 0.9) <= 0.03
    assert abs(times[2][0] - 1.4) <= 0.01


def test_times_far_from_the_transcript_are_not_trusted():
    heard = [{"w": "one", "start": 0.0, "end": 0.4}, {"w": "more", "start": 0.4, "end": 0.9}]
    aligner = FakeAligner([[1.0, 1.5], [1.5, 2.0]])
    assert aligner.words(sound((2.2, -12)), ["one", "more"], heard) is None
    assert voice_tools.paragraph_times(aligner, sound((2.2, -12)), ["one", "more"], 0.0, 2.2, heard) is None


def test_a_long_paragraph_is_lined_up_in_parts_cut_at_a_sentence():
    words = [f"word{i}" + ("." if i in (9, 19) else "") for i in range(40)]
    heard = [{"w": word, "start": float(i), "end": i + 0.9} for i, word in enumerate(words)]

    def answer(samples, part):
        return [[float(i), i + 0.9] for i in range(len(part))]

    aligner = FakeAligner(answer)
    times = aligner.words(sound((40.5, -12)), words, heard)
    assert all(seconds <= 28.2 for seconds, _ in aligner.asked)
    assert aligner.asked[0][1][-1] == "word19."
    assert [len(part) for _, part in aligner.asked] == [20, 20]
    assert len(times) == 40 and all(b[0] >= a[0] for a, b in zip(times, times[1:]))
    # Without a transcript there is no safe place to cut.
    assert FakeAligner(answer).words(sound((40.5, -12)), words) is None


def test_symbols_between_words_and_a_failed_lookup():
    aligner = FakeAligner([[0.0, 0.5], [0.5, 1.0]])
    times = voice_tools.paragraph_times(aligner, sound((1.1, -12)), ["cats", "—", "dogs"], 0.0, 1.1, [])
    assert aligner.asked[0][1] == ["cats", "dogs"]
    assert times[0][1] <= times[1][0] <= times[1][1] <= times[2][0] + 1e-9

    def broken(samples, words):
        raise RuntimeError("no memory")

    assert voice_tools.paragraph_times(FakeAligner(broken), sound((1.1, -12)), ["cats"], 0.0, 1.1, []) is None


def test_a_first_word_whisper_never_recognised_is_not_cut_away(monkeypatch):
    # BUG-260. "Xochitl, she wrote it": the name is heard as nothing known, with the cut and without it.
    samples = sound((0.5, -12), (0.5, -60), (1.0, -12))
    pieces = [(" Xochitl", 0.95, 1.1), (",", 1.1, 1.15), (" she", 1.15, 1.4), (" wrote", 1.4, 1.7), (" it", 1.7, 2.0)]
    words = ["Xochitl,", "she", "wrote", "it."]
    model = FakeModel(pieces, ["ooh she wrote it", "she wrote it"])
    assert voice_tools.take_extent(model, real_aligner(monkeypatch, model), samples, words) is None
    # Recognised, or with only silence before it, it is cut as before.
    model = FakeModel(pieces, ["xochitl she wrote it", "xochitl she wrote it"])
    assert voice_tools.take_extent(model, real_aligner(monkeypatch, model), samples, words) is not None
    # The same for a last word.
    ends = [(" She", 0.0, 0.3), (" met", 0.3, 0.6), (" Xochitl", 0.6, 0.9)]
    model = FakeModel(ends, ["she met", "she met"])
    assert voice_tools.take_extent(model, real_aligner(monkeypatch, model), sound((0.9, -12), (0.6, -60), (0.5, -12)), ["She", "met", "Xochitl."]) is None


def test_a_percent_sign_is_part_of_the_spoken_number(monkeypatch):
    # Whisper's words give "%" a piece of its own; "percent" is said during it.
    pieces = [(" 96", 0.0, 0.6), ("%", 0.6, 1.1), (" of", 1.1, 1.3), (" it", 1.3, 1.6)]
    times = real_aligner(monkeypatch, FakeModel(pieces)).words(sound((1.6, -12)), ["96%", "of", "it"])
    assert abs(times[0][1] - 1.1) <= 0.01
