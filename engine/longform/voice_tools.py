"""
Whisper checks for Long-form's voice task, run with BridgeClip's engine Python.

    voice_tools.py probe [--model small.en]
        Loads the model from the local cache only. Prints {"ok": true} or {"error": ...}.
    voice_tools.py check <wav> <text-file> [--model small.en] [--language en] [--threads N]
        Transcribes one paragraph and compares it with its text.
        Prints {"heard", "match", "heardWords", "textWords", "seconds"}.
    voice_tools.py align <narration.wav> <paragraphs.json> <out words.json> [--model small.en] [--language en] [--threads N]
        paragraphs.json: [{"id": "p01", "start": 0.0, "end": 9.84, "words": ["An", "octopus", ...]}].
        Transcribes the whole narration once and lines the transcript up with the script's own
        words, paragraph by paragraph. The script gives the text, the transcript only the times.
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
    segments, info = model.transcribe(read_wav(path), language=language, word_timestamps=words, beam_size=5,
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
    segments, info = transcribe(model, args.wav, language_arg(args.language))
    heard = " ".join(segment.text.strip() for segment in segments).strip()
    ratio, a, b = check_ratio(text, heard)
    # "match" is null when the line could not be compared (BUG-120); the app shows it as not checked.
    print(json.dumps({"heard": heard, "match": None if ratio is None else round(ratio, 3), "heardWords": len(b), "textWords": len(a),
                      "seconds": round(float(info.duration), 2)}, ensure_ascii=False), flush=True)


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


def command_align(args):
    with open(args.paragraphs, encoding="utf-8") as handle:
        paragraphs = json.load(handle)
    if not isinstance(paragraphs, list) or not paragraphs:
        fail("paragraphs.json has no paragraphs")
    model = load_model(args.model, args.threads)
    segments, info = transcribe(model, args.wav, language_arg(args.language), words=True)
    heard = []
    for segment in segments:
        for word in segment.words or []:
            text = word.word.strip()
            if text:
                heard.append({"w": text, "start": float(word.start), "end": float(word.end)})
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
    totals = {"exact": 0, "fuzzy": 0, "unmatched": 0}
    fuzzy_pairs, missed = [], []
    for p in paragraphs:
        words = p["words"]
        lo, hi = float(p["start"]), float(p["end"])
        times, kinds = align_paragraph(words, buckets[p["id"]])
        for index, kind in enumerate(kinds):
            if kind is None:
                if nothing_to_hear(words[index]):
                    continue  # a word made only of symbols has nothing to hear; it keeps a time between its neighbours
                # A word in another script has no token to match: it counts as unmatched, not as nothing (BUG-120).
                totals["unmatched"] += 1
                missed.append([words[index], p["id"]])
            else:
                totals[kind] += 1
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
        "unmatched": totals["unmatched"],
        "unmatchedShare": round(totals["unmatched"] / total, 4) if total else 0.0,
        "fuzzyWords": fuzzy_pairs[:50],
        "missed": missed[:50],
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
    args = parser.parse_args()
    {"probe": command_probe, "check": command_check, "align": command_align}[args.command](args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
