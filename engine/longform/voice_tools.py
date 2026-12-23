"""
Whisper checks for Long-form's voice task, run with BridgeClip's engine Python.

    voice_tools.py probe [--model small.en]
        Loads the model from the local cache only. Prints {"ok": true} or {"error": ...}.
    voice_tools.py check <wav> <text-file> [--model small.en] [--language en] [--threads N]
        Transcribes one paragraph and compares it with its text.
        Prints {"heard", "match", "heardWords", "textWords", "seconds"}, and "speech": [start, end]
        when the words could be found in the sound.
    voice_tools.py extent <takes.json> [--model small.en] [--language en] [--threads N]
        takes.json: [{"id": "p01", "wav": "...", "words": ["An", "octopus", ...]}].
        Where the first word starts and the last word ends in each take, so a stray sound or a hiss
        around the words can be cut. Prints {"takes": [{"id", "start", "end"} or {"id", "error"}]}.
    voice_tools.py align <narration.wav> <paragraphs.json> <out words.json> [--model small.en] [--language en] [--threads N]
        paragraphs.json: [{"id": "p01", "start": 0.0, "end": 9.84, "words": ["An", "octopus", ...]}].
        Lines the script's own words up with the sound, paragraph by paragraph. The transcript of the
        whole narration says which words were heard, and gives the times where that can't be done.
        Writes [{"w", "start", "end", "p"}] with every script word once, in order, no overlaps,
        and prints a summary.

CPU, int8, local files only: nothing is downloaded. Standard library, faster-whisper and numpy.
"""

import argparse
import difflib
import importlib.util
import json
import os
import re
import sys
import unicodedata

# Script words a paragraph's first word may not start before: the join keeps 0.05 s of lead.
FIRST_WORD_LEAD = 0.04
MIN_WORD = 0.02
SNAP_STEP = 0.01
SNAP_DB = -42.0

# Whisper reads 30 s of sound at a time; a longer paragraph is lined up in parts.
WINDOW_SECONDS = 28.0
PART_SECONDS = 24.0
# Measured on two real narrations whose word times were corrected by hand (262 words): starts within
# 0.01 s for half of the words, 0.07 s for nine in ten and 0.21 s for the worst one.
PAUSE_UNDER_SPEECH_DB = 14.0
PAUSE_STEPS = 12
RISE_DB = 8.0
RISE_STEPS = 15
# Lined-up times that sit this far from the transcript's belong to other sound.
TRUST_SECONDS = 0.35

_ONES = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
         "sixteen seventeen eighteen nineteen").split()
_TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
_ORDINAL = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth",
            "nine": "ninth", "twelve": "twelfth"}


def fail(message, code=2):
    print(json.dumps({"error": message}), flush=True)
    sys.exit(code)


def cardinal(n):
    """Whole numbers as spoken words (a list), up to the billions."""
    if n < 20:
        return [_ONES[n]]
    if n < 100:
        return [_TENS[n // 10]] + ([_ONES[n % 10]] if n % 10 else [])
    for size, name in ((10 ** 9, "billion"), (10 ** 6, "million"), (1000, "thousand"), (100, "hundred")):
        if n >= size:
            rest = n % size
            return cardinal(n // size) + [name] + (cardinal(rest) if rest else [])
    return [str(n)]


def number_words(text):
    """Digits as a narrator would say them: years in pairs, decimals with "point", ordinals."""
    match = re.fullmatch(r"(\d+)(st|nd|rd|th)", text)
    if match:
        words = cardinal(int(match.group(1)))
        last = words[-1]
        if last in _ORDINAL:
            words[-1] = _ORDINAL[last]
        elif last.endswith("y"):
            words[-1] = last[:-1] + "ieth"
        else:
            words[-1] = last + "th"
        return words
    if "." in text:
        whole, _, frac = text.partition(".")
        return (cardinal(int(whole)) if whole else ["zero"]) + ["point"] + [_ONES[int(d)] for d in frac]
    n = int(text)
    if len(text) == 4 and (1100 <= n <= 1999 or 2010 <= n <= 2099):
        high, low = divmod(n, 100)
        if low == 0:
            return cardinal(high) + ["hundred"]
        return cardinal(high) + (["oh"] + cardinal(low) if low < 10 else cardinal(low))
    return cardinal(n)


def subtokens(word):
    """One script or heard word as the plain tokens compared: lower case, no punctuation or
    apostrophes, hyphenated parts apart, numbers and symbols spelled out."""
    text = word.lower().replace("’", "'").replace("‘", "'")
    text = text.replace("%", " percent ").replace("&", " and ").replace("+", " plus ")
    out = []
    for part in re.split(r"[\s\-‐-―/]+", text):
        part = re.sub(r"(?<=\d),(?=\d{3})", "", part)
        number = re.fullmatch(r"[^\w]*(\d+(?:\.\d+)?|\d+(?:st|nd|rd|th))[^\w]*", part)
        if number:
            out.extend(number_words(number.group(1)))
            continue
        clean = re.sub(r"[^a-z0-9]", "", part)
        if clean:
            out.append(clean)
    return out


def in_another_script(word):
    """True when most of the word's letters are not Latin ones (Devanagari, Cyrillic, Greek, Han, Thai...).
    The a-z tokens can't stand for such a word. In text written without spaces the "word" is a whole
    clause, and a digit or a name inside it must not make it look comparable."""
    letters = [char for char in word if char.isalpha()]
    other = sum(1 for char in letters if not (char.isascii() or unicodedata.name(char, "").startswith("LATIN")))
    return other * 2 > len(letters)


def nothing_to_hear(word):
    """True for a word the aligner has nothing to match and need not count: symbols only, or a Latin
    word the tokens drop on both sides alike (the French "à"). A word in another script is spoken,
    even though subtokens (a-z and 0-9 only) makes no token of it."""
    return not subtokens(word) and not in_another_script(word)


def check_ratio(text, heard):
    """How closely the heard text matches the script line, with both token lists: 0 to 1, or None when
    the line can't be compared. subtokens keeps a-z and 0-9, so a line in another script has few or no
    tokens; scoring that as a perfect match hid garbled takes (BUG-120). "Can't compare" means at least
    half of the line's spoken words are in another script. One such word in an English line leaves the
    line scored as before, and so does any line in accented Latin letters."""
    script = text.split()
    a = flatten(script)[0]
    b = flatten(heard.split())[0]
    spoken = [word for word in script if not nothing_to_hear(word)]
    foreign = [word for word in spoken if in_another_script(word)]
    if foreign and len(foreign) * 2 >= len(spoken):
        return None, a, b
    ratio = difflib.SequenceMatcher(None, a, b, autojunk=False).ratio() if a or b else 1.0
    return ratio, a, b


def flatten(words):
    """Sub-tokens of a word list, each with the index of the word it came from."""
    tokens, owners = [], []
    for index, word in enumerate(words):
        for token in subtokens(word):
            tokens.append(token)
            owners.append(index)
    return tokens, owners


MIN_WAV_RATE = 1000
MAX_WAV_RATE = 384000
MAX_WAV_BYTES = 600 * 1024 * 1024
MAX_WAV_SECONDS = 2 * 60 * 60
RESAMPLE_BLOCK_OUT = 16384
RESAMPLE_HALF_TAPS = 24
RESAMPLE_MAX_PHASES = 1024
RESAMPLE_TABLE_BYTES = 8 * 1024 * 1024


def _resample_sinc(samples, source_rate, rate):
    """Pure-numpy polyphase Blackman windowed-sinc resampling in bounded blocks."""
    import math

    import numpy as np
    from numpy.lib.stride_tricks import sliding_window_view

    total_in = len(samples)
    total_out = int(round(total_in * rate / source_rate))
    if total_out < 2:
        return None
    ratio = rate / source_rate
    cutoff = min(1.0, ratio) * 0.92
    support = int(math.ceil(RESAMPLE_HALF_TAPS / cutoff))
    taps = np.arange(-support, support + 1, dtype=np.float64)
    taps_i = taps.astype(np.int64)
    n_taps = len(taps)

    g = math.gcd(rate, source_rate)
    exact_up = rate // g
    max_phases = max(1, min(RESAMPLE_MAX_PHASES, RESAMPLE_TABLE_BYTES // (n_taps * 4)))
    if exact_up <= max_phases:
        n_phases = exact_up
        exact = True
    else:
        n_phases = max_phases
        exact = False

    fracs = np.arange(n_phases, dtype=np.float64)[:, None] / n_phases
    delta = taps[None, :] - fracs
    u = delta / (support + 1.0)
    window = np.where(np.abs(u) < 1.0, 0.42 + 0.5 * np.cos(np.pi * u) + 0.08 * np.cos(2.0 * np.pi * u), 0.0)
    table = np.sinc(delta * cutoff) * window
    norm = table.sum(axis=1, keepdims=True)
    table = np.where(np.abs(norm) > 1e-12, table / np.where(np.abs(norm) > 1e-12, norm, 1.0), 0.0).astype(np.float32)

    out = np.empty(total_out, dtype=np.float32)
    if exact and exact_up == 1:
        down = source_rate // rate
        kernel = table[0]
        block_out = max(1, min(32768, 2_000_000 // n_taps))
        for out_start in range(0, total_out, block_out):
            out_end = min(total_out, out_start + block_out)
            c0 = out_start * down
            c1 = (out_end - 1) * down
            if c0 - support >= 0 and c1 + support < total_in:
                seg = samples[c0 - support : c1 + support + 1]
                out[out_start:out_end] = sliding_window_view(seg, n_taps)[::down] @ kernel
            else:
                idx = np.arange(out_start, out_end, dtype=np.int64)[:, None] * down + taps_i[None, :]
                in_bounds = (idx >= 0) & (idx < total_in)
                w = kernel[None, :] * in_bounds
                wn = w.sum(axis=1, keepdims=True)
                w = np.where(np.abs(wn) > 1e-12, w / np.where(np.abs(wn) > 1e-12, wn, 1.0), 0.0)
                out[out_start:out_end] = np.einsum("ij,ij->i", samples[np.clip(idx, 0, total_in - 1)], w)
        return out

    step = source_rate / rate
    block_out = max(1, min(RESAMPLE_BLOCK_OUT, 1_500_000 // n_taps))
    for out_start in range(0, total_out, block_out):
        out_end = min(total_out, out_start + block_out)
        if exact:
            idx_out = np.arange(out_start, out_end, dtype=np.int64)
            numer = idx_out * source_rate
            center = numer // rate
            phase = (numer % rate) // g
        else:
            pos = np.arange(out_start, out_end, dtype=np.float64) * step
            center = np.floor(pos).astype(np.int64)
            phase = np.rint((pos - center) * n_phases).astype(np.int64)
            carry = phase >= n_phases
            center = center + carry
            phase = np.where(carry, 0, phase)
        weights = table[phase]
        raw_idx = center[:, None] + taps_i[None, :]
        if center[0] - support >= 0 and center[-1] + support < total_in:
            out[out_start:out_end] = np.einsum("ij,ij->i", samples[raw_idx], weights)
        else:
            in_bounds = (raw_idx >= 0) & (raw_idx < total_in)
            w = weights * in_bounds
            wn = w.sum(axis=1, keepdims=True)
            w = np.where(np.abs(wn) > 1e-12, w / np.where(np.abs(wn) > 1e-12, wn, 1.0), 0.0)
            out[out_start:out_end] = np.einsum("ij,ij->i", samples[np.clip(raw_idx, 0, total_in - 1)], w)
    return out


def read_wav(path, rate=16000):
    """Mono float32 samples at `rate` from a PCM WAV. faster-whisper's own decoder (PyAV) is not
    used: the engine's PyAV build refuses the arguments faster-whisper passes it."""
    import wave

    import numpy as np

    if type(rate) is not int or rate < MIN_WAV_RATE or rate > MAX_WAV_RATE:
        fail("Invalid target sample rate.")
    try:
        with wave.open(path, "rb") as handle:
            width, channels, source_rate, frame_count = (
                handle.getsampwidth(), handle.getnchannels(), handle.getframerate(), handle.getnframes()
            )
            if width not in (2, 3, 4):
                fail(f"{os.path.basename(path)} uses {width * 8}-bit samples; only 16, 24 and 32-bit PCM are read.")
            if channels <= 0 or source_rate < MIN_WAV_RATE or source_rate > MAX_WAV_RATE or frame_count < 0:
                fail(f"{os.path.basename(path)} has an invalid WAV header.")
            byte_count = frame_count * channels * width
            if byte_count > MAX_WAV_BYTES or (frame_count / source_rate) > MAX_WAV_SECONDS:
                fail(f"{os.path.basename(path)} is too large or too long to read safely.")
            raw = handle.readframes(frame_count)
    except (OSError, EOFError, wave.Error) as error:
        fail(f"Could not read {os.path.basename(path)} as a PCM WAV ({error}).")
    frame_bytes = channels * width
    if len(raw) % frame_bytes != 0:
        fail(f"{os.path.basename(path)} appears truncated.")
    if width == 2:
        samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif width == 4:
        samples = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    else:
        bytes3 = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
        joined = (bytes3[:, 0].astype(np.int32) | (bytes3[:, 1].astype(np.int32) << 8) | (bytes3[:, 2].astype(np.int32) << 16))
        samples = (np.where(joined >= 1 << 23, joined - (1 << 24), joined)).astype(np.float32) / 8388608.0
    if channels > 1:
        samples = samples[: len(samples) // channels * channels].reshape(-1, channels).mean(axis=1)
    if source_rate != rate and len(samples):
        # Band-limited resampling in bounded blocks with exact phase continuity.
        resampled = _resample_sinc(samples, source_rate, rate)
        if resampled is None:
            fail(f"{os.path.basename(path)} is too short to resample.")
        samples = resampled
    return np.ascontiguousarray(samples, dtype=np.float32)


def installed_model(name):
    """The folder clip jobs load this model from, or None. The engine's local_whisper.py knows the pinned
    versions; it is loaded by path because this script runs outside the engine package."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "clip_engine", "services", "local_whisper.py")
    spec = importlib.util.spec_from_file_location("bridgeclip_local_whisper", os.path.normpath(path))
    local_whisper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(local_whisper)
    return local_whisper.installed_model(name)


def load_model(name, threads=0):
    try:
        from faster_whisper import WhisperModel
    except Exception as error:  # noqa: BLE001 - any import failure means the same thing here
        fail(f"faster-whisper could not be imported: {error}")
    threads = threads or max(1, (os.cpu_count() or 2) // 2)
    try:
        folder = installed_model(name)
        if folder is None:
            raise FileNotFoundError(name)
        return WhisperModel(folder, device="cpu", compute_type="int8", cpu_threads=threads)
    except Exception as error:  # noqa: BLE001
        fail(f"Whisper {name} is not in the local model cache ({error.__class__.__name__}).")


def transcribe(model, path, language, words=False):
    """Segments (read to the end) and info. Timestamps are seconds from the file's start."""
    return transcribe_samples(model, read_wav(path), language, words)


def transcribe_samples(model, samples, language, words=False):
    segments, info = model.transcribe(samples, language=language, word_timestamps=words, beam_size=5,
                                      condition_on_previous_text=False, vad_filter=False)
    segments = list(segments)
    return segments, info


def language_arg(value):
    return None if value in ("", "auto") else value


def command_probe(args):
    load_model(args.model)
    print(json.dumps({"ok": True, "model": args.model}), flush=True)


def command_check(args):
    with open(args.text, encoding="utf-8") as handle:
        text = handle.read()
    model = load_model(args.model, args.threads)
    samples = read_wav(args.wav)
    segments, info = transcribe_samples(model, samples, language_arg(args.language))
    heard = " ".join(segment.text.strip() for segment in segments).strip()
    ratio, a, b = check_ratio(text, heard)
    speech = None
    try:
        # Only a take that was understood: words that were not said can't be found in it.
        if ratio is not None and ratio >= 0.8:
            speech = take_extent(model, Aligner(model, language_arg(args.language) or getattr(info, "language", None)), samples, text.split())
    except Exception:  # noqa: BLE001 - the check itself is done; the pace is then measured by loudness
        speech = None
    # "match" is null when the line could not be compared (BUG-120); the app shows it as not checked.
    print(json.dumps({"heard": heard, "match": None if ratio is None else round(ratio, 3), "heardWords": len(b), "textWords": len(a),
                      "seconds": round(float(info.duration), 2),
                      "speech": [round(value, 3) for value in speech] if speech else None}, ensure_ascii=False), flush=True)


def char_ratio(a, b):
    return difflib.SequenceMatcher(None, a, b, autojunk=False).ratio()


def align_paragraph(script_words, heard):
    """Per script word: (start, end, kind) from the heard words, or None when nothing matched."""
    a, a_owner = flatten(script_words)
    b_tokens = []
    b_owner = []
    for index, word in enumerate(heard):
        for token in subtokens(word["w"]):
            b_tokens.append(token)
            b_owner.append(index)
    pairs = []  # (script token index, heard token index, kind)
    matcher = difflib.SequenceMatcher(None, a, b_tokens, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            pairs.extend((i1 + k, j1 + k, "exact") for k in range(i2 - i1))
        elif tag == "replace":
            if i2 - i1 == j2 - j1:
                pairs.extend((i1 + k, j1 + k, "fuzzy") for k in range(i2 - i1) if char_ratio(a[i1 + k], b_tokens[j1 + k]) >= 0.6)
            else:
                next_j = j1
                for i in range(i1, i2):
                    best, best_j = 0.0, None
                    for j in range(next_j, j2):
                        ratio = char_ratio(a[i], b_tokens[j])
                        if ratio > best:
                            best, best_j = ratio, j
                    if best_j is not None and best >= 0.7:
                        pairs.append((i, best_j, "fuzzy"))
                        next_j = best_j + 1
    times = [None] * len(script_words)
    kinds = [None] * len(script_words)
    for i, j, kind in pairs:
        owner = a_owner[i]
        word = heard[b_owner[j]]
        if times[owner] is None:
            times[owner] = [word["start"], word["end"]]
            kinds[owner] = kind
        else:
            times[owner][0] = min(times[owner][0], word["start"])
            times[owner][1] = max(times[owner][1], word["end"])
            if kind == "fuzzy":
                kinds[owner] = "fuzzy"
    # A word made only of symbols has no tokens; it rides on its neighbours.
    return times, kinds


def fill_gaps(times, lo, hi):
    """Unmatched words share the time between the matched words around them."""
    n = len(times)
    i = 0
    while i < n:
        if times[i] is not None:
            i += 1
            continue
        j = i
        while j < n and times[j] is None:
            j += 1
        start = times[i - 1][1] if i > 0 else lo
        end = times[j][0] if j < n else hi
        if end < start:
            end = start
        step = (end - start) / (j - i)
        for k in range(i, j):
            times[k] = [start + (k - i) * step, start + (k - i + 1) * step]
        i = j
    return times


def sound_frames(path):
    """Per 10 ms frame: whether 30 ms of sound starts there (as the sample's refine step)."""
    import numpy as np

    rate = 16000
    samples = read_wav(path, rate)
    size = int(rate * SNAP_STEP)
    count = len(samples) // size
    frames = samples[: count * size].reshape(count, size)
    db = 20 * np.log10(np.sqrt((frames ** 2).mean(axis=1) + 1e-12) + 1e-12)
    on = db > SNAP_DB
    run = np.zeros(len(on), dtype=bool)
    if len(on) > 2:
        run[:-2] = on[:-2] & on[1:-1] & on[2:]
    return run, len(samples) / rate


def snap(start, end, run):
    """Moves a word's edges in to the real sound inside it, when there is enough of it."""
    import numpy as np

    i0 = int(start / SNAP_STEP)
    i1 = int(np.ceil(end / SNAP_STEP))
    inside = np.where(run[i0:i1])[0]
    if len(inside) == 0:
        return start, end
    new_start = max(start, (i0 + inside[0]) * SNAP_STEP)
    new_end = min(end, (i0 + inside[-1] + 3) * SNAP_STEP)
    if new_end - new_start < 0.04:
        return start, end
    return new_start, new_end


def sound_levels(samples, rate=16000):
    """Loudness in dB per 10 ms, smoothed over 30 ms."""
    import numpy as np

    size = int(rate * SNAP_STEP)
    count = len(samples) // size
    if count == 0:
        return np.full(1, -100.0)
    power = (samples[: count * size].reshape(count, size).astype(np.float64) ** 2).mean(axis=1)
    if count >= 3:
        power = np.convolve(power, np.ones(3) / 3, "same")
    return 10 * np.log10(power + 1e-10)


def speech_level(levels):
    """The usual level of the voice: louder than three quarters of the 10 ms steps."""
    import numpy as np

    return float(np.percentile(levels, 75)) if len(levels) else -100.0


def sound_start(levels, start, end, quiet):
    """Where a word's own sound starts. Whisper counts a pause as part of the word after it, so the
    start moves past the last real pause before `end`, then back over a soft first letter."""
    import numpy as np

    first = max(0, int(round(start / SNAP_STEP)))
    last = min(int(round(end / SNAP_STEP)), len(levels))
    if last - first < 4:
        return start
    below = levels[first:last] < quiet
    pause = None
    i = 0
    while i < len(below):
        j = i
        while j < len(below) and below[j]:
            j += 1
        if j - i >= PAUSE_STEPS and len(below) - j >= 4:
            pause = (i, j)
        i = max(j, i + 1)
    if pause is None:
        return start
    i, j = pause
    floor = float(np.percentile(levels[first + i:first + j], 30))
    k = j
    while k > i + 1 and j - k < RISE_STEPS and levels[first + k - 1] > floor + RISE_DB:
        k -= 1
    return (first + k) * SNAP_STEP


def sound_end(levels, end, quiet, limit):
    """Where the last word's sound dies away: 50 ms under `quiet`, at most 0.4 s after its end."""
    at = max(0, int(round(end / SNAP_STEP)))
    stop = min(len(levels), int(round(min(limit, end + 0.4) / SNAP_STEP)))
    under = 0
    for i in range(at, stop):
        under = under + 1 if levels[i] < quiet else 0
        if under == 5:
            return max(end, (i - 4) * SNAP_STEP)
    return max(end, stop * SNAP_STEP)


class Aligner:
    """Finds known words in the sound with Whisper's own attention. The script's words go in, so words
    that Whisper writes as one ("$750 billion") still get a time each."""

    def __init__(self, model, language):
        self.model = model
        self.language = language
        self.tokenizers = {}

    def tokenizer(self, samples):
        from faster_whisper.tokenizer import Tokenizer

        if not self.model.model.is_multilingual:
            language = None
        else:
            language = self.language
            if language is None:
                language = self.language = self.model.detect_language(samples)[0]
        if language not in self.tokenizers:
            multilingual = language is not None
            self.tokenizers[language] = Tokenizer(
                self.model.hf_tokenizer, multilingual, task="transcribe" if multilingual else None, language=language)
        return self.tokenizers[language]

    def spans(self, samples, words):
        """[start, end, opening] per word in at most 30 s of sound, or None when the words don't come back one by
        one. `opening` ends the word's first unbroken letters: a pause before it can only be before the word, one
        after it is inside ("2,500,000")."""
        from faster_whisper.audio import pad_or_trim

        if not words or len(samples) < 1600:
            return None
        tokenizer = self.tokenizer(samples)
        features = self.model.feature_extractor(samples)
        frames = min(features.shape[-1], 3000)
        tokens = tokenizer.encode(" " + " ".join(words))
        # Whisper's text window is 448 tokens, with room for its own marks.
        if not tokens or len(tokens) > 400:
            return None
        found = self.model.find_alignment(tokenizer, [tokens], self.model.encode(pad_or_trim(features)), frames)
        out, unbroken = [], False
        for piece in found[0] if found else []:
            text, end = piece["word"].strip(), float(piece["end"])
            if piece["word"].startswith(" ") or not out:
                out.append([float(piece["start"]), end, end])
                unbroken = text.isalpha() or not any(letter.isalnum() for letter in text)
            elif "%" in text or any(letter.isalnum() for letter in text):
                # "%" is a piece of its own, and spoken: without it "96%" ended before "percent".
                out[-1][1] = max(out[-1][1], end)
                unbroken = unbroken and text.isalpha()
                if unbroken:
                    out[-1][2] = out[-1][1]
            else:
                # A comma or a full stop is the pause after the word, not the word: with it, "Today, one shop"
                # was taken to start after its pause, and "Today" was cut out of the narration.
                unbroken = False
        return out if len(out) == len(words) else None

    def words(self, samples, words, heard=None):
        """[start, end] per word of one paragraph's sound, starts moved to where the sound begins; None
        when it can't be done. `heard` (the transcript's words, in the same time) splits a long paragraph
        and is what the result is checked against."""
        import numpy as np

        seconds = len(samples) / 16000
        times, kinds = align_paragraph(words, heard) if heard is not None else (None, None)
        if seconds <= WINDOW_SECONDS:
            spans = self.spans(samples, words)
        else:
            spans = self.long_spans(samples, words, times, kinds, seconds)
        if spans is None:
            return None
        if kinds is not None:
            off = [abs(spans[i][1] - times[i][1]) for i, kind in enumerate(kinds) if kind == "exact"]
            if off and float(np.median(off)) > TRUST_SECONDS:
                return None
        levels = sound_levels(samples)
        quiet = speech_level(levels) - PAUSE_UNDER_SPEECH_DB
        previous = 0.0
        out = []
        for start, end, *opening in spans:
            begin = sound_start(levels, max(start, previous), opening[0] if opening else end, quiet)
            out.append([begin, max(end, begin)])
            previous = out[-1][1]
        out[-1][1] = min(seconds, sound_end(levels, out[-1][1], quiet, seconds))
        return out

    def long_spans(self, samples, words, times, kinds, seconds):
        if times is None:
            return None
        out = []
        first, begin = 0, 0.0
        while first < len(words):
            if seconds - begin <= WINDOW_SECONDS:
                cut, until = len(words), seconds
            else:
                best = None
                for i in range(first, len(words) - 1):
                    if kinds[i] != "exact" or kinds[i + 1] != "exact":
                        continue
                    length = times[i][1] - begin
                    if length > PART_SECONDS:
                        break
                    if length < 4:
                        continue
                    # The end of a sentence, then of a clause, then the longest part.
                    rank = (2 if words[i][-1:] in ".?!…" else 1 if words[i][-1:] in ",;:—" else 0, length)
                    if best is None or rank > best[0]:
                        best = (rank, i + 1, times[i][1])
                if best is None:
                    return None
                cut, until = best[1], best[2]
            # A little sound past the cut, so the last word's end is not clipped.
            spans = self.spans(samples[int(begin * 16000):int(min(seconds, until + 0.15) * 16000)], words[first:cut])
            if spans is None:
                return None
            out.extend([time + begin for time in span] for span in spans)
            first, begin = cut, until
        return out


def heard_words(segments):
    heard = []
    for segment in segments:
        for word in segment.words or []:
            text = word.word.strip()
            if text:
                heard.append({"w": text, "start": float(word.start), "end": float(word.end)})
    return heard


def take_extent(model, aligner, samples, words, heard=None):
    """(start, end) of the spoken words in one take, or None."""
    spoken = [word for word in words if not nothing_to_hear(word)]
    if not spoken:
        return None
    if heard is None and len(samples) / 16000 > WINDOW_SECONDS:
        segments, _ = transcribe_samples(model, samples, aligner.language, words=True)
        heard = heard_words(segments)
    times = aligner.words(samples, spoken, heard)
    if not times:
        return None
    start, end = times[0][0], times[-1][1]
    return (start, end) if cut_is_safe(model, aligner, samples, spoken, start, end) else None


# Sound this long outside the words is worth a second look before it is cut away.
CUT_SECONDS = 0.06
# More than this is never cut when the transcript can't say whether a word was in it.
UNSURE_SECONDS = 0.6


def cut_is_safe(model, aligner, samples, words, start, end):
    """Whether cutting to start..end loses no word: the cut take is heard again, and the first and last words of the
    whole one must still be there. The narration is cut after its check, so nothing later would notice."""
    levels = sound_levels(samples)
    loud = levels >= speech_level(levels) - PAUSE_UNDER_SPEECH_DB
    first, last = int(round(start / SNAP_STEP)), int(round(end / SNAP_STEP))
    before, after = int(loud[:first].sum()) * SNAP_STEP, int(loud[last:].sum()) * SNAP_STEP
    lost = before + after
    if lost < CUT_SECONDS:
        return True

    tokens, owner = flatten(words)

    def matched(sound):
        """How much of each word was heard: its plain tokens, and one for a word that only sounds like it. A number is
        several tokens, so "500,000" is less than "2,500,000"."""
        segments, _ = transcribe_samples(model, sound, aligner.language, words=True)
        heard = heard_words(segments)
        found = [int(kind is not None) for kind in align_paragraph(words, heard)[1]]
        spoken = [token for word in heard for token in subtokens(word["w"])]
        for block in difflib.SequenceMatcher(None, tokens, spoken, autojunk=False).get_matching_blocks():
            for index in range(block.a, block.a + block.size):
                found[owner[index]] += 1
        return found

    whole = matched(samples)
    if not any(whole):
        return lost < UNSURE_SECONDS
    # A first or last word Whisper never recognised, an unusual name say, isn't missed in the cut take either:
    # the sound before or after the found words may be that very word, so it stays (BUG-260).
    if (not whole[0] and before >= CUT_SECONDS) or (not whole[-1] and after >= CUT_SECONDS):
        return False
    kept = matched(samples[int(max(0.0, start - 0.05) * 16000):int((end + 0.12) * 16000)])
    edges = {0, 1, len(words) - 2, len(words) - 1} & set(range(len(words)))
    return all(kept[index] >= whole[index] for index in edges)


def command_extent(args):
    with open(args.takes, encoding="utf-8") as handle:
        takes = json.load(handle)
    if not isinstance(takes, list) or not takes:
        fail("takes.json has no takes")
    model = load_model(args.model, args.threads)
    aligner = Aligner(model, language_arg(args.language))
    out = []
    for take in takes:
        try:
            found = take_extent(model, aligner, read_wav(take["wav"]), take["words"])
        except SystemExit:
            raise
        except Exception as error:  # noqa: BLE001 - one take that can't be read must not lose the others
            out.append({"id": take["id"], "error": f"{error.__class__.__name__}: {error}"[:300]})
            continue
        out.append({"id": take["id"], "start": round(found[0], 3), "end": round(found[1], 3)} if found
                   else {"id": take["id"], "error": "the words could not be found in the sound"})
    print(json.dumps({"takes": out}), flush=True)


def paragraph_times(aligner, samples, words, lo, hi, heard):
    """The paragraph's words lined up with its own sound, in the narration's time, or None."""
    if any(nothing_to_hear(word) for word in words):
        spoken = [index for index, word in enumerate(words) if not nothing_to_hear(word)]
    else:
        spoken = list(range(len(words)))
    if not spoken:
        return None
    # The join leaves silence around a paragraph, so a little more sound on both sides is safe.
    begin = max(0.0, lo - 0.04)
    piece = samples[int(begin * 16000):int((hi + 0.04) * 16000)]
    local = [{"w": word["w"], "start": word["start"] - begin, "end": word["end"] - begin} for word in heard]
    try:
        found = aligner.words(piece, [words[index] for index in spoken], local)
    except Exception:  # noqa: BLE001 - the transcript's times are still there
        return None
    if found is None:
        return None
    times = [None] * len(words)
    for index, (start, end) in zip(spoken, found):
        times[index] = [min(max(lo, start + begin), hi), min(max(lo, end + begin), hi)]
    # The join keeps a little silence before the first word.
    first = times[spoken[0]]
    first[0] = max(first[0], min(lo + FIRST_WORD_LEAD, max(first[0], first[1] - MIN_WORD)))
    return fill_gaps(times, lo, hi)


def command_align(args):
    with open(args.paragraphs, encoding="utf-8") as handle:
        paragraphs = json.load(handle)
    if not isinstance(paragraphs, list) or not paragraphs:
        fail("paragraphs.json has no paragraphs")
    model = load_model(args.model, args.threads)
    samples = read_wav(args.wav)
    segments, info = transcribe_samples(model, samples, language_arg(args.language), words=True)
    aligner = Aligner(model, language_arg(args.language) or getattr(info, "language", None))
    heard = heard_words(segments)
    buckets = {p["id"]: [] for p in paragraphs}
    for word in heard:
        mid = (word["start"] + word["end"]) / 2

        def distance(p):
            if p["start"] - 0.05 <= mid <= p["end"] + 0.05:
                return 0.0
            return min(abs(mid - p["start"]), abs(mid - p["end"]))

        buckets[min(paragraphs, key=distance)["id"]].append(word)

    run, seconds = sound_frames(args.wav)
    out = []
    # "placed": Whisper wrote the word another way ("$750 billion"), and the sound gave its time.
    totals = {"exact": 0, "fuzzy": 0, "placed": 0, "unmatched": 0}
    fuzzy_pairs, missed, from_transcript = [], [], []
    for p in paragraphs:
        words = p["words"]
        lo, hi = float(p["start"]), float(p["end"])
        times, kinds = align_paragraph(words, buckets[p["id"]])
        unheard = []
        for index, kind in enumerate(kinds):
            if kind is None:
                if nothing_to_hear(words[index]):
                    continue  # a word made only of symbols has nothing to hear; it keeps a time between its neighbours
                # A word in another script has no token to match: it counts as unmatched, not as nothing (BUG-120).
                unheard.append([words[index], p["id"]])
            else:
                totals[kind] += 1
        found = paragraph_times(aligner, samples, words, lo, hi, buckets[p["id"]])
        if found is not None:
            times = found
            totals["placed"] += len(unheard)
        else:
            from_transcript.append(p["id"])
            totals["unmatched"] += len(unheard)
            missed.extend(unheard)
            times = fill_gaps(times, lo, hi)
            # Whisper starts the first word after a pause too early, and may run a word past the end.
            times = [[max(lo, s), min(hi, e)] for s, e in times]
            if times:
                times[0][0] = max(times[0][0], min(lo + FIRST_WORD_LEAD, hi))
            times = [list(snap(s, e, run)) if kinds[i] else [s, e] for i, (s, e) in enumerate(times)]
        # In order and never overlapping, inside the paragraph.
        previous = lo
        for pair in times:
            pair[0] = max(pair[0], previous)
            pair[1] = max(pair[1], pair[0] + MIN_WORD)
            previous = pair[1]
        following = hi
        for pair in reversed(times):
            pair[1] = min(pair[1], following)
            pair[0] = min(pair[0], pair[1])
            following = pair[0]
        for index, (start, end) in enumerate(times):
            out.append({"w": words[index], "start": round(start, 2), "end": round(end, 2), "p": p["id"]})
        for index, kind in enumerate(kinds):
            if kind == "fuzzy":
                fuzzy_pairs.append([words[index], p["id"]])
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(out, handle, indent=1, ensure_ascii=False)
    total = len(out)
    print(json.dumps({
        "words": total,
        "heardWords": len(heard),
        "exact": totals["exact"],
        "fuzzy": totals["fuzzy"],
        "placed": totals["placed"],
        "unmatched": totals["unmatched"],
        "unmatchedShare": round(totals["unmatched"] / total, 4) if total else 0.0,
        "fuzzyWords": fuzzy_pairs[:50],
        "missed": missed[:50],
        "fromTranscript": from_transcript,
        "seconds": round(seconds, 3),
        "lastWordEnd": out[-1]["end"] if out else None,
    }, ensure_ascii=False), flush=True)


def main():
    parser = argparse.ArgumentParser(description="Whisper checks for Long-form's voice task.")
    sub = parser.add_subparsers(dest="command", required=True)
    probe = sub.add_parser("probe")
    probe.add_argument("--model", default="small.en")
    check = sub.add_parser("check")
    check.add_argument("wav")
    check.add_argument("text")
    check.add_argument("--model", default="small.en")
    check.add_argument("--language", default="en")
    check.add_argument("--threads", type=int, default=0, help="CPU threads (default: physical cores)")
    align = sub.add_parser("align")
    align.add_argument("wav")
    align.add_argument("paragraphs")
    align.add_argument("out")
    align.add_argument("--model", default="small.en")
    align.add_argument("--language", default="en")
    align.add_argument("--threads", type=int, default=0, help="CPU threads (default: physical cores)")
    extent = sub.add_parser("extent")
    extent.add_argument("takes")
    extent.add_argument("--model", default="small.en")
    extent.add_argument("--language", default="en")
    extent.add_argument("--threads", type=int, default=0, help="CPU threads (default: physical cores)")
    args = parser.parse_args()
    {"probe": command_probe, "check": command_check, "align": command_align, "extent": command_extent}[args.command](args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
