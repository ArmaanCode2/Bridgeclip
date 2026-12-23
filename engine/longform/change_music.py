"""Put other music under a finished video. The picture is copied, never made again, and no AI runs.

BridgeClip starts it with a job file (JSON); every path in it was checked by the app.

  change_music.py mix job.json      voice + effects + new music -> master.wav, a preview and the numbers
  change_music.py track job.json    only the music, for a video Review has not put together yet
  change_music.py export job.json   the video's picture + new sound -> a new MP4, checked before it is used

The voice and effects are the tracks the Review task kept (voice.wav, sfx.wav): they hold its repairs, which
audio/narration.wav does not. The mix follows the skill's tasks/review.md, section 2. Long videos are worked on
in blocks, so memory stays small. Prints one JSON line per step; the last one has "ok".
"""
import hashlib
import json
import os
import re
import subprocess
import sys

import numpy as np

SR = 48000
BLOCK = SR * 10
TARGET = -14.0
PEAK = -1.0
LOOK = 240  # 5 ms: how far the limiter looks each way
MIN_TRACK = SR * 3
DIP = int(0.3 * SR)  # how long the music takes to go silent for a dip, and to come back


class Problem(Exception):
    """Something to tell the person in plain words. `code` tells the app what to do about it."""

    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def say(**values):
    print(json.dumps(values, ensure_ascii=False), flush=True)


def ffmpeg(args, **kwargs):
    result = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", *args], capture_output=True, **kwargs)
    if result.returncode != 0:
        raise Problem("ffmpeg could not finish: " + result.stderr.decode("utf-8", "replace").strip()[-400:])
    return result


def raw_input(path):
    return ["-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", path]


def decode(path, out, seconds=None):
    """Any audio file as 48 kHz stereo floats on disk; only the first `seconds` when that is all the video plays."""
    ffmpeg(["-v", "error", "-y", *(["-t", f"{seconds:.3f}"] if seconds else []), "-i", path, "-map", "0:a:0", "-f", "f32le", "-ac", "2", "-ar", str(SR), out])
    return opened(out)


def opened(path):
    frames = os.path.getsize(path) // 8
    if not frames:
        raise Problem("There is no sound in " + os.path.basename(path) + ".")
    return np.memmap(path, np.float32, "r", shape=(frames, 2))


def quick(source):
    """The same two numbers in a seventh of the time: the peak is exact, the loudness a little off (0.5 dB on a few
    seconds of sound), so it is never what sets or reports the final level."""
    result = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-nostdin", *source, "-map", "0:a:0", "-af",
                             "ebur128=metadata=1:peak=true:framelog=quiet,ametadata=mode=print:file=-", "-f", "null", "-"], capture_output=True)
    text = result.stdout.decode("utf-8", "replace")
    loud, peak = re.findall(r"r128\.I=(-?[\d.]+)", text), re.findall(r"r128\.true_peaks_ch\d=([\d.]+)", text)[-2:]
    if result.returncode != 0 or not loud or not peak:
        raise Problem("The loudness could not be measured: " + result.stderr.decode("utf-8", "replace").strip()[-300:])
    top = max(float(value) for value in peak)
    return (float(loud[-1]) if float(loud[-1]) > -69 else None), (20 * float(np.log10(top)) if top > 0 else None)


def measure(source):
    """Integrated loudness and true peak. Silence is None."""
    result = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-nostdin", *source, "-map", "0:a:0", "-af",
                             "loudnorm=I=-14:TP=-1:LRA=11:print_format=json", "-f", "null", "-"], capture_output=True)
    text = result.stderr.decode("utf-8", "replace")
    if result.returncode != 0 or "{" not in text:
        raise Problem("The loudness could not be measured: " + text.strip()[-300:])
    values = json.JSONDecoder().raw_decode(text[text.rindex("{"):])[0]
    loud, peak = float(values["input_i"]), float(values["input_tp"])
    return (loud if np.isfinite(loud) else None), (peak if np.isfinite(peak) else None)


def ratio(db):
    return 10.0 ** (db / 20.0)


def rise(x):
    """0 to 1 along half a cosine; x is already 0 to 1 or outside it."""
    return 0.5 - 0.5 * np.cos(np.pi * np.clip(x, 0.0, 1.0))


# ---- the music bed ----------------------------------------------------------------------------------------


class Bed:
    """The track as long as the video needs. A short one repeats: a loop joins end to start with its step
    smoothed over 10 ms, so the beat stays; anything else crossfades into its own start."""

    def __init__(self, track, offset, need, is_loop):
        track = track[min(offset, max(0, len(track) - 1)):]
        self.looped = len(track) < need
        if self.looped:
            track = trimmed(track)
        if len(track) < MIN_TRACK:
            raise Problem("That track is under 3 seconds, too short to use as background music.")
        self.track, self.is_loop = track, is_loop
        self.join = SR // 100 if is_loop else min(2 * SR, len(track) // 4)
        self.period = len(track) if is_loop else len(track) - self.join
        self.step = np.asarray(track[-1], np.float32) - np.asarray(track[0], np.float32)

    def read(self, start, stop):
        if not self.looped:
            return np.array(self.track[start:stop], np.float32)
        out = np.empty((stop - start, 2), np.float32)
        at = start
        while at < stop:
            turn, pos = divmod(at, self.period)
            count = min(stop - at, self.period - pos)
            piece = np.array(self.track[pos:pos + count], np.float32)
            if turn and pos < self.join:
                n = min(count, self.join - pos)
                x = ((np.arange(pos, pos + n) + 0.5) / self.join)[:, None]
                if self.is_loop:
                    piece[:n] += (self.step * (1.0 - rise(x))).astype(np.float32)
                else:
                    tail = self.track[self.period + pos:self.period + pos + n]
                    piece[:n] = piece[:n] * np.sin(x * np.pi / 2) + tail * np.cos(x * np.pi / 2)
            out[at - start:at - start + count] = piece
            at += count
        return out


def trimmed(track, floor=0.001, most=SR // 5):
    """Without the near-silence an MP3 adds at its ends (at most 0.2 s each), which a repeat would make audible."""
    head = np.abs(track[:most]).max(1) > floor
    tail = np.abs(track[-most:]).max(1) > floor
    first = int(head.argmax()) if head.any() else 0
    last = int(tail[::-1].argmax()) if tail.any() else 0
    return track[first:len(track) - last]


def same_voice(video, voice, effects, music=()):
    """The kept voice and effects are the ones heard in the video. Dates can't tell (a later Review may have left the
    sound alone), so for each half second it works out how much of each is in the video, beside the music that plays
    there. The same take gives the same amount throughout; another take gives about none, and so does a sound Review
    muted later. `music`: what may be the video's music. Knowing it, a chime in the music's own key isn't mistaken for
    music, and music isn't mistaken for a chime.

    Measured twice. As steps from sample to sample a kick or a low pad in unknown music hardly counts, but neither does
    a low thud among the effects; as plain samples a thud counts in full, and loud low music is given more room."""
    size, total = SR // 2, min(len(video), len(voice))
    if abs(len(video) - len(voice)) > SR // 10 or total < size:
        return False
    rows = []
    for at in range(0, total - size + 1, size):
        kept = [np.asarray(track[at:at + size], np.float64).mean(1) for track in (voice, effects)]
        parts = kept + [padded(track, start, at, size) for track, start in music]
        heard = np.asarray(video[at:at + size], np.float64).mean(1)
        rows.append([float(np.dot(kept[0], kept[0])) / size, float(np.dot(kept[1], kept[1])) / size,
                     *amounts([np.diff(part) for part in parts], np.diff(heard), 3), *amounts(parts, heard, 8)])
    voiced, sounds, *measured = np.array(rows).T
    most = voiced.max()
    if most < ratio(-60.0) ** 2:
        return False
    loud, quiet = voiced >= most * ratio(-12.0) ** 2, most * ratio(-40.0) ** 2
    for at in (0, 4):
        spoken, spoken_unsure, effect, effect_unsure = measured[at:at + 4]
        usual = float(np.median(spoken[loud]))
        if usual < 0.2:
            return False
        for level, amount, unsure in ((voiced, spoken, spoken_unsure), (sounds, effect, effect_unsure)):
            away = np.abs(amount - usual)
            # One muted sound is enough to refuse, however long the video is.
            if ((level >= quiet) & (away > 0.4 * usual) & (away > unsure)).any():
                return False
    return True


def padded(track, start, at, size):
    """`size` samples of a track that begins at sample `start` of the video, silent where there is none."""
    out, first, last = np.zeros(size), max(at, start), min(at + size, start + len(track))
    if last > first:
        out[first - at:last - at] = np.asarray(track[first - start:last - start], np.float64).mean(1)
    return out


def amounts(parts, heard, margin):
    """How much of the first two parts is in `heard` (1 is all of it), and how far what none of them explains could push each number."""
    grid = np.array(parts)
    scale = np.maximum(np.sqrt((grid ** 2).sum(1)), 1e-6)
    grid /= scale[:, None]
    # Two candidates can be the same music: the inverse leaves out what they share instead of failing on it.
    inverse = np.linalg.pinv(grid @ grid.T, rcond=1e-6, hermitian=True)
    found = inverse @ (grid @ heard)
    rest = heard - found @ grid
    spread = margin * np.sqrt(float(np.dot(rest, rest)) * np.maximum(np.diag(inverse), 1.0) / 200)
    return found[0] / scale[0], spread[0] / scale[0], found[1] / scale[1], spread[1] / scale[1]


def digest(path):
    """A fingerprint of a whole file."""
    found = hashlib.md5()
    with open(path, "rb") as handle:
        while piece := handle.read(1 << 22):
            found.update(piece)
    return found.hexdigest()


def kept_true(job, now):
    """Review, or the last change, wrote down which sound the video has and which kept tracks went into it: all three are still those."""
    try:
        with open(job["kept"], encoding="utf-8") as handle:
            said = json.load(handle)
        return all(said[name] == now[name] for name in ("voice", "effects")) and said["sound"] == stream(job["video"], "a:0")
    except (OSError, ValueError, TypeError, KeyError):
        return False


def spans(job, name, total):
    found = []
    for span in job.get(name) or []:
        a, b = max(0, int(span["from"] * SR)), min(total, int(span["to"] * SR))
        if b > a:
            found.append((a, b))
    return found


def inside(index, span, ramp):
    """1 inside the span, with half-cosine ramps at its ends, 0 outside."""
    a, b = span
    return np.minimum(rise((index - a + 0.5) / ramp), rise((b - index - 0.5) / ramp)) * ((index >= a) & (index < b))


def around(index, span, ramp):
    """1 over the whole span; the half-cosine ramps are outside it, so even a short one gets there."""
    a, b = span
    return np.minimum(rise((index - a + ramp + 0.5) / ramp), rise((b + ramp - index - 0.5) / ramp))


def music_gain(index, music, total):
    """The music's gain for these samples: quiet under the voice, up in the gaps, silent in the dips, faded at both ends."""
    ramp = max(1, int(music["gapFadeS"] * SR))
    lift = np.zeros(len(index))
    for span in music["gaps"]:
        if span[0] < index[-1] + 1 and span[1] > index[0]:
            lift = np.maximum(lift, inside(index, span, ramp))
    gain = ratio(music["under"] + (music["gap"] - music["under"]) * lift)
    for span in music["dips"]:
        if span[0] - DIP < index[-1] + 1 and span[1] + DIP > index[0]:
            gain = gain * (1.0 - around(index, span, DIP))
    fade_in, fade_out = int(music["fadeInS"] * SR), int(music["fadeOutS"] * SR)
    if fade_in:
        gain = gain * rise((index - music["start"] + 0.5) / fade_in)
    if fade_out:
        gain = gain * rise((total - index - 0.5) / fade_out)
    return gain


# ---- the limiter --------------------------------------------------------------------------------------------


def lowest(values, reach):
    """The lowest value within `reach` samples each way (van Herk: the cost does not grow with the reach)."""
    width = 2 * reach + 1
    padded = np.pad(values, (reach, reach + (-(len(values) + 2 * reach)) % width), mode="edge")
    rows = padded.reshape(-1, width)
    left = np.minimum.accumulate(rows, axis=1).ravel()
    right = np.minimum.accumulate(rows[:, ::-1], axis=1)[:, ::-1].ravel()
    return np.minimum(right[:len(values)], left[width - 1:width - 1 + len(values)])


HANN = np.hanning(2 * LOOK + 3)[1:-1]
HANN = HANN / HANN.sum()


def limit(source, out, ceiling):
    """A peak limiter that adds no delay, so the voice stays on the picture."""
    total, margin = len(source), 2 * LOOK
    for start in range(0, total, BLOCK):
        stop = min(total, start + BLOCK)
        a, b = max(0, start - margin), min(total, stop + margin)
        near = np.asarray(source[a:b])
        need = np.minimum(1.0, ceiling / np.maximum(np.abs(near).max(1), 1e-12))
        block = np.asarray(source[start:stop])
        if need.min() < 1.0:
            smooth = np.convolve(np.pad(lowest(need, LOOK), LOOK, mode="edge"), HANN, "valid")
            block = block * smooth[start - a:start - a + len(block), None]
        out[start:stop] = block


# ---- the two jobs ---------------------------------------------------------------------------------------------


def mix(job):
    work, total = job["work"], int(job["samples"])
    path = lambda name: os.path.join(work, name)
    say(step="Reading the voice and effects", progress=0.05)
    voice, effects = decode(job["voice"], path("voice.f32")), decode(job["effects"], path("effects.f32"))
    if len(voice) != total or len(effects) != total:
        raise Problem("The voice track Review kept is not as long as the video.", "voice")
    now_kept = {"voice": digest(job["voice"]), "effects": digest(job["effects"])}
    same = True
    if job.get("video") and not kept_true(job, now_kept):
        say(step="Listening for the kept voice in the video", progress=0.08)
        heard = decode(job["video"], path("video.f32"))
        music = []
        for index, old in enumerate((job.get("oldMusic") or [])[:2]):
            try:
                skip = max(0, int(old.get("offsetS", 0) * SR))
                music.append((decode(old["file"], path(f"old{index}.f32"), (skip + total) / SR)[skip:], max(0, int(old.get("startS", 0) * SR))))
            except Problem:
                pass  # a track that can't be read any more only makes the check less sure
        same = same_voice(heard, voice, effects, music)
        del heard, music
        clear(work, "video.f32", "old0.f32", "old1.f32")
    if not same:
        raise Problem("The voice track Review kept is not the one in the finished video.", "voice")

    facts, music, bed = None, None, None
    if job.get("music"):
        say(step="Reading the music", progress=0.15)
        music, bed, facts = prepared(job)

    say(step="Mixing", progress=0.3)
    mixed = np.memmap(path("mix.f32"), np.float32, "w+", shape=(total, 2))
    for at in range(0, total, BLOCK):
        stop = min(total, at + BLOCK)
        block = np.asarray(voice[at:stop]) + np.asarray(effects[at:stop])
        if music and stop > music["start"]:
            first = max(at, music["start"])
            sound = bed.read(first - music["start"], stop - music["start"])
            gain = music_gain(np.arange(first, first + len(sound)), music, total)
            block[first - at:first - at + len(sound)] += (sound * gain[:, None]).astype(np.float32)
        mixed[at:stop] = block
    mixed.flush()
    del voice, effects
    if music:
        keep_bed(job, music, bed, facts)
    del bed
    clear(work, "voice.f32", "effects.f32", "track.f32")

    say(step="Setting the loudness", progress=0.5)
    loud, _peak = quick(raw_input(path("mix.f32")))
    if loud is None:
        raise Problem("The mix is silent.")
    limited = np.memmap(path("limited.f32"), np.float32, "w+", shape=(total, 2))
    room = 0.4
    for _attempt in range(5):
        limit(mixed, limited, ratio(PEAK - room - (TARGET - loud)))
        limited.flush()
        now, peak = measure(raw_input(path("limited.f32")))
        if now is None or peak is None:
            raise Problem("The mix is too quiet to set its loudness.")
        gain = TARGET - now
        # A little under the limit: the AAC encoder can lift a peak.
        over = peak + gain - (PEAK - 0.2)
        if over <= 0:
            break
        room += over + 0.05
    gain -= max(0.0, over)
    del mixed
    clear(work, "mix.f32")
    say(step="Writing the preview", progress=0.8)
    level = f"volume={gain:.4f}dB:precision=float"
    ffmpeg(["-v", "error", "-y", *raw_input(path("limited.f32")), "-af", level, "-c:a", "pcm_s24le", job["master"]])
    ffmpeg(["-v", "error", "-y", *raw_input(path("limited.f32")), "-af", level, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", job["preview"]])

    del limited
    clear(work)
    say(ok=True, music=facts, kept=now_kept, lufs=round(now + gain, 2), truePeak=round(peak + gain, 2))


def track_only(job):
    say(step="Reading the music", progress=0.2)
    music, bed, facts = prepared(job)
    keep_bed(job, music, bed, facts)
    del bed
    clear(job["work"])
    say(ok=True, music=facts)


def prepared(job):
    """The track, how loud it is, and the gains that put it where the plan wants it."""
    music, total, raw = job["music"], int(job["samples"]), os.path.join(job["work"], "track.f32")
    start = max(0, int(music.get("startS", 0) * SR))
    if start > total - SR:
        start = 0  # a plan made for a longer video: better from the beginning than not at all
    # A track can last hours: only what this video plays is read and measured, and a second more, so it isn't taken for a short one.
    track = decode(music["file"], raw, music.get("offsetS", 0) + (total - start) / SR + 1)
    loud, _peak = measure(raw_input(raw))
    if loud is None:
        raise Problem("That track is silent.")
    bed = Bed(track, int(music.get("offsetS", 0) * SR), total - start, bool(music.get("isLoop")))
    music = {**music, "start": start, "under": music["underVoiceLufs"] - loud, "gap": music["gapsLufs"] - loud,
             "gaps": spans(music, "gapSpans", total), "dips": spans(music, "dipSpans", total)}
    return music, bed, {"fileLufs": round(loud, 2), "gainDbUnderVoice": round(music["under"], 2), "gainDbGaps": round(music["gap"], 2), "looped": bed.looped, "bed": None,
                        "startS": float(job["music"].get("startS", 0)) if start else 0}


def keep_bed(job, music, bed, facts):
    """Review reads one file as long as the video, so a repeated track is kept already repeated. A track that
    goes over full scale is kept quieter, not clipped, and the plan's numbers follow."""
    if not bed.looped or not job.get("bed"):
        return
    need = int(job["samples"]) - music["start"]
    top = max(float(np.abs(bed.read(at, min(need, at + BLOCK))).max()) for at in range(0, need, BLOCK))
    scale = min(1.0, 0.98 / max(top, 1e-9))
    child = subprocess.Popen(["ffmpeg", "-hide_banner", "-v", "error", "-y", *raw_input("-"), "-c:a", "flac", "-sample_fmt", "s16", job["bed"]], stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        for at in range(0, need, BLOCK):
            child.stdin.write((bed.read(at, min(need, at + BLOCK)) * np.float32(scale)).tobytes())
        child.stdin.close()
    except OSError:
        pass  # ffmpeg ended early: its own message says why
    problem = child.stderr.read().decode("utf-8", "replace")
    if child.wait() != 0:
        raise Problem("The repeated track could not be written: " + problem[-300:])
    change = 20 * float(np.log10(scale))
    facts.update(bed=job["bed"], fileLufs=round(facts["fileLufs"] + change, 2), gainDbUnderVoice=round(facts["gainDbUnderVoice"] - change, 2), gainDbGaps=round(facts["gainDbGaps"] - change, 2))


def clear(work, *names):
    """The scratch files are big (0.7 GB each for 30 minutes), so each goes as soon as it has been used."""
    for name in names or ("voice.f32", "effects.f32", "video.f32", "old0.f32", "old1.f32", "track.f32", "mix.f32", "limited.f32"):
        try:
            os.remove(os.path.join(work, name))
        except OSError:
            pass


def stream(path, which):
    """A fingerprint of the picture (v:0) or the sound (a:0) as stored."""
    return ffmpeg(["-v", "error", "-i", path, "-map", "0:" + which, "-c", "copy", "-f", "md5", "-"]).stdout.decode("ascii", "replace").strip()


def sound_frames(path):
    result = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration,start_time", "-of", "json", path], capture_output=True)
    streams = json.loads(result.stdout or b"{}").get("streams") or []
    if not streams:
        raise Problem("The new video has no sound.")
    if abs(float(streams[0].get("start_time") or 0)) > 0.03:
        raise Problem("The sound of the new video does not start with the picture, so it was not used.")
    return float(streams[0].get("duration") or 0)


def export(job):
    """`sound` is master.wav (encoded) or an audio track kept from this video earlier (copied as it is)."""
    say(step="Putting the sound on the video", progress=0.2)
    codec = ["-c:a", "copy"] if job.get("copySound") else ["-c:a", "aac", "-b:a", "384k", "-ar", str(SR)]
    if job.get("keepSound"):
        ffmpeg(["-v", "error", "-y", "-i", job["video"], "-map", "0:a:0", "-c", "copy", job["keepSound"]])
    lower = applied = 0.0
    for attempt in range(6):
        applied = lower
        ffmpeg(["-v", "error", "-y", "-i", job["video"], "-i", job["sound"], "-map", "0:v:0", "-map", "1:a:0", "-map_metadata", "0", "-c:v", "copy", *codec, *(["-af", f"volume=-{lower:.3f}dB"] if lower else []), "-movflags", "+faststart", job["out"]])
        loud, peak = measure(["-i", job["out"]]) if job.get("copySound") else (job.get("lufs"), quick(["-i", job["out"]])[1])
        if job.get("copySound") or peak is None or peak <= PEAK:
            break
        lower += peak - PEAK + 0.05 * (attempt + 1)
    else:
        raise Problem("The new sound is too loud for the video file at its peaks, so it was not used. Pick a quieter level or another track.")
    if loud is not None:
        loud -= applied
    say(step="Checking the new video", progress=0.7)
    if stream(job["video"], "v:0") != stream(job["out"], "v:0"):
        raise Problem("The picture of the new video is not the same as before, so it was not used.")
    seconds = sound_frames(job["out"])
    if abs(seconds - job["samples"] / SR) > 0.1:
        raise Problem("The sound of the new video is not as long as the picture, so it was not used.")
    say(ok=True, lufs=None if loud is None else round(loud, 2), truePeak=None if peak is None else round(peak, 2), was=stream(job["video"], "a:0"), sound=stream(job["out"], "a:0"))


def main():
    try:
        with open(sys.argv[2], encoding="utf-8") as handle:
            job = json.load(handle)
        {"mix": mix, "track": track_only, "export": export}[sys.argv[1]](job)
    except Problem as problem:
        say(ok=False, error=str(problem), code=problem.code)
        return 1
    except (OSError, ValueError, TypeError, KeyError, IndexError, MemoryError) as problem:
        say(ok=False, error=f"{problem.__class__.__name__}: {problem}"[:400])
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
