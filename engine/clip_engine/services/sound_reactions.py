"""Reactions heard in the stream's sound (docs/CLIP_PICKING_PLAN.md Phase 3).

The audio is read once, a minute at a time, as 16 kHz mono on the video's own clock (gaps and a late start
are filled with silence, as for transcription). Every 2-second window on even video seconds gets CED-Mini's
sound labels (Apache-2.0, engine/assets/models, run on the CPU with onnxruntime), and every second its
loudness against the minute around it. Where a person's sound shows, the windows half a step over are
scored too, so a laugh split by the grid isn't missed.

A reaction is a window where the model hears laughing or a gasp clearly (0.3), or a shout or scream that is
louder than its minute (0.2, or 0.12 for a big burst), unless game sound or music is louder in that window; a
gasp must also be louder than its minute. The strongest are kept, at least 30 s apart. Runs on this
computer, sends nothing anywhere and never fails a job. On a stream that plays other videos, voices in them
and game characters can set it off: the picker is told these are guesses.
"""
from __future__ import annotations

import json
import logging
import math
import os
import statistics
from dataclasses import dataclass
from typing import Any, Callable, Optional

import numpy as np

from clip_engine.services.media_process import MEDIA_INPUT_OPTIONS, media_process

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16_000
WINDOW_SECONDS = 2
CHUNK_SECONDS = 60
MODELS = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), 'assets', 'models')
MODEL_FILE = os.path.join(MODELS, 'ced-mini.onnx')
LABELS_FILE = os.path.join(MODELS, 'ced-mini-labels.json')

# The kinds the picker is told about, and the sound labels behind each. Crying is left out: in game audio
# its labels (whimper, wail) mostly catch music and character voices.
KINDS = {
    'laugh': ('Laughter', 'Giggle', 'Snicker', 'Belly laugh', 'Chuckle'),
    'scream': ('Screaming',),
    'shout': ('Shout', 'Yell', 'Bellow', 'Whoop'),
    'gasp': ('Gasp',),
}
# Loud, but not a person reacting: louder than the reaction in a window, it rules the window out.
GAME = ('Music', 'Video game music', 'Explosion', 'Gunshot', 'Machine gun', 'Fusillade', 'Boom', 'Siren', 'Vehicle',
        'Car', 'Engine', 'Whoosh', 'Beep')

MIN_CONFIDENCE = 0.3
# A shout or scream louder than its minute needs less from the model, and a big burst even less.
LOUDER_DB = 3.0
LOUDER_CONFIDENCE = 0.2
BURST_CONFIDENCE = 0.12
RESCORE_FLOOR = 0.1
BURST_DB = 8.0
QUIET_DB = 10.0
MIN_QUIET_SECONDS = 2
MIN_GAP_SECONDS = 30
BASELINE_SECONDS = 61
SILENCE_DBFS = -80.0
# The last minutes of a file that couldn't be read are worth saying so.
PARTIAL_MARGIN_SECONDS = 10
NO_AUDIO = (b'matches no streams', b'does not contain any stream', b'Output file #0 does not contain any stream')


def max_reactions(seconds: float) -> int:
    """How many reactions a job keeps: 20, or one per 4 minutes for a long stream, at most 90."""
    return max(20, min(90, round(seconds / 240)))


@dataclass
class Scores:
    """What one scan heard: loudness per second (dBFS) and, per 2-second window, each kind's and game sound's
    score. `complete` is False when the decoder stopped with an error; `no_audio` when the file has no sound."""

    loudness: list[float]
    kinds: list[dict[str, float]]
    game: list[float]
    complete: bool = True
    no_audio: bool = False


def _labels() -> list[str]:
    with open(LABELS_FILE, encoding='utf-8') as file:
        labels = json.load(file)
    if not isinstance(labels, list) or not all(isinstance(label, str) for label in labels):
        raise ValueError('bad labels')
    return labels


class SoundModel:
    """CED-Mini on the CPU: raw 16 kHz waveforms in, 527 sound scores (0-1) out."""

    def __init__(self, threads: int = 2):
        import onnxruntime as ort
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(MODEL_FILE, sess_options=options, providers=['CPUExecutionProvider'])
        labels = _labels()
        self.kind_index = {kind: [labels.index(name) for name in names if name in labels] for kind, names in KINDS.items()}
        self.game_index = [labels.index(name) for name in GAME if name in labels]

    def score(self, windows: np.ndarray) -> tuple[list[dict[str, float]], list[float]]:
        out = self.session.run(None, {'waveform': windows.astype(np.float32)})[0]
        kinds = [{kind: float(row[index].max()) if index else 0.0 for kind, index in self.kind_index.items()} for row in out]
        game = [float(row[self.game_index].max()) if self.game_index else 0.0 for row in out]
        return kinds, game


def _decode_command(video_path: str, start: float, seconds: Optional[float]) -> list[str]:
    command = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', *MEDIA_INPUT_OPTIONS]
    if start > 0:
        command += ['-ss', f'{start:.3f}']
    if seconds is not None:
        command += ['-t', f'{seconds:.3f}']
    # As for transcription: the first audio track, gaps and a late start filled, so times stay the video's.
    return command + ['-i', video_path, '-map', '0:a:0', '-vn', '-af', 'aresample=16000:async=1:first_pts=0:min_hard_comp=0.001',
                      '-ac', '1', '-ar', str(SAMPLE_RATE), '-f', 's16le', '-']


def _person(kinds: dict[str, float]) -> float:
    return max(kinds.values()) if kinds else 0.0


def _merge(first: dict[str, float], second: dict[str, float]) -> dict[str, float]:
    return {kind: max(first.get(kind, 0.0), second.get(kind, 0.0)) for kind in set(first) | set(second)}


def listen(video_path: str, start: float = 0.0, seconds: Optional[float] = None, model: Optional[Any] = None,
           progress: Optional[Callable[[float], None]] = None, length: Optional[float] = None) -> Scores:
    """Reads the audio from `start` for `seconds` (to its end without), a minute at a time, through the
    engine's bounded media process (no keys in its environment, a time limit, capped error output)."""
    model = model or SoundModel()
    loudness: list[float] = []
    kinds: list[dict[str, float]] = []
    game: list[float] = []
    chunk_bytes = CHUNK_SECONDS * SAMPLE_RATE * 2
    window = WINDOW_SECONDS * SAMPLE_RATE
    carry = np.zeros(0, dtype=np.float32)
    odd = b''
    # Decoding and scoring run at many times real speed; the limit only stops a stuck run.
    budget = max(600.0, (length or seconds or 3600.0) / 2)
    with media_process(_decode_command(video_path, start, seconds), timeout=budget) as (process, stderr):
        while True:
            data = process.stdout.read(chunk_bytes)
            if not data:
                break
            data = odd + data
            odd = data[len(data) - len(data) % 2:]
            samples = np.concatenate([carry, np.frombuffer(data[:len(data) - len(odd)], dtype=np.int16).astype(np.float32) / 32768])
            whole = (len(samples) // window) * window
            if whole:
                for second in samples[:whole].reshape(-1, SAMPLE_RATE):
                    rms = float(np.sqrt(np.mean(second * second)))
                    loudness.append(max(SILENCE_DBFS, 20 * math.log10(rms + 1e-9)))
                window_kinds, window_game = model.score(samples[:whole].reshape(-1, window))
                # Where a person's sound shows next to a window edge, the window straddling that edge is scored too.
                edges = [k for k in range(len(window_kinds) - 1)
                         if max(_person(window_kinds[k]), _person(window_kinds[k + 1])) >= RESCORE_FLOOR]
                if edges:
                    half = window // 2
                    shifted = np.stack([samples[k * window + half:k * window + half + window] for k in edges])
                    edge_kinds, _ = model.score(shifted)
                    for k, heard in zip(edges, edge_kinds):
                        window_kinds[k] = _merge(window_kinds[k], heard)
                        window_kinds[k + 1] = _merge(window_kinds[k + 1], heard)
                kinds.extend(window_kinds)
                game.extend(window_game)
            carry = samples[whole:]
            if progress:
                progress(len(loudness))
    failed = process.returncode not in (0, None)
    no_audio = failed and any(marker in bytes(stderr) for marker in NO_AUDIO)
    return Scores(loudness, kinds, game, complete=not failed, no_audio=no_audio)


def _baseline(loudness: list[float]) -> list[float]:
    """Each second's typical loudness: the median of the minute around it."""
    half = BASELINE_SECONDS // 2
    return [statistics.median(loudness[max(0, i - half):i + half + 1]) for i in range(len(loudness))]


def _floor(kind: str, above: float) -> float:
    """The model score a kind needs. A shout or scream is loud by nature: louder than its minute it needs
    less, and a big burst even less (on "242 - 5" these were real; quieter ones were game voices)."""
    if kind in ('shout', 'scream'):
        if above >= BURST_DB:
            return BURST_CONFIDENCE
        if above > LOUDER_DB:
            return LOUDER_CONFIDENCE
    return MIN_CONFIDENCE


def find_reactions(scores: Scores, offset: float = 0.0, limit: Optional[int] = None) -> list[dict]:
    """The strongest reactions, at least MIN_GAP_SECONDS apart, in time order. Times are video seconds
    (`offset` is where the scan started). `confidence` is the model's own score for that kind."""
    loudness = scores.loudness
    baseline = _baseline(loudness) if loudness else []
    candidates = []
    for index, kinds in enumerate(scores.kinds):
        if not kinds:
            continue
        first = index * WINDOW_SECONDS
        seconds = range(first, min(first + WINDOW_SECONDS, len(loudness)))
        above = max((loudness[s] - baseline[s] for s in seconds), default=0.0)
        burst = above >= BURST_DB
        quiet_before = first >= MIN_QUIET_SECONDS and all(
            loudness[s] <= baseline[s] - QUIET_DB for s in range(first - MIN_QUIET_SECONDS, first))
        qualifying = [(kind, confidence) for kind, confidence in kinds.items()
                      if confidence >= _floor(kind, above)
                      and scores.game[index] <= confidence           # game sound or music louder: not a reaction
                      and not (kind == 'gasp' and above <= 0)]       # a gasp quieter than its minute is breathing
        if not qualifying:
            continue
        kind, confidence = max(qualifying, key=lambda item: item[1])
        # Louder than the minute around it, and again straight after quiet: ranked higher.
        strength = confidence + (0.1 if burst else 0.0) + (0.1 if burst and quiet_before else 0.0)
        candidates.append({'at_seconds': round(offset + first + WINDOW_SECONDS / 2), 'kind': kind,
                           'confidence': round(confidence, 2), 'louder_db': round(above, 1), '_rank': strength})
    kept: list[dict] = []
    for candidate in sorted(candidates, key=lambda c: c['_rank'], reverse=True):
        if all(abs(candidate['at_seconds'] - other['at_seconds']) >= MIN_GAP_SECONDS for other in kept):
            kept.append(candidate)
        if limit is not None and len(kept) >= limit:
            break
    return [{key: value for key, value in c.items() if key != '_rank'} for c in sorted(kept, key=lambda c: c['at_seconds'])]


def scan(video_path: str, duration: float, start: Optional[float] = None, end: Optional[float] = None,
         model: Optional[Any] = None, progress: Optional[Callable[[float], None]] = None) -> dict:
    """The report saved as sound_reactions.json. A problem (no audio, an unreadable file, a missing model)
    becomes a skip reason, and a file read only in part says so; it never raises."""
    # Windows sit on even video seconds, so a range and the whole video hear the same windows.
    first = math.floor(max(0.0, start or 0.0) / WINDOW_SECONDS) * WINDOW_SECONDS
    last = min(duration, end) if end is not None else duration
    if not math.isfinite(last - first) or last - first < WINDOW_SECONDS:
        return {'status': 'skipped', 'reason': 'too_short'}
    try:
        scores = listen(video_path, first, last - first if end is not None else None, model, progress, length=last - first)
    except Exception as error:
        logger.warning('Listening for reactions failed: %s', type(error).__name__, exc_info=True)
        return {'status': 'skipped', 'reason': 'error'}
    if not scores.loudness:
        return {'status': 'skipped', 'reason': 'no_audio' if scores.no_audio or scores.complete else 'unreadable'}
    reactions = find_reactions(scores, first, max_reactions(last - first))
    report = {'status': 'checked', 'model': 'CED-Mini', 'seconds': len(scores.loudness), 'start_seconds': first,
              'end_seconds': last, 'reactions': reactions}
    if not scores.complete and len(scores.loudness) < (last - first) - PARTIAL_MARGIN_SECONDS:
        report['partial'] = True
    return report


def picker_sound_reactions(report: Optional[dict]) -> list[dict]:
    if not report or report.get('status') != 'checked':
        return []
    return [dict(reaction) for reaction in report.get('reactions', [])]


def reactions_in(reactions: list[dict], start: float, end: float, limit: int = 25) -> list[dict]:
    """The strongest sound reactions inside one part (or clip), at most `limit`, in time order."""
    inside = [r for r in reactions if start <= r['at_seconds'] <= end]
    strongest = sorted(inside, key=lambda r: r['confidence'], reverse=True)[:limit]
    return sorted(strongest, key=lambda r: r['at_seconds'])


def summary(report: dict) -> str:
    """One line for the progress view and the run."""
    if report.get('status') != 'checked':
        return {'no_audio': 'Listening for reactions: the video has no sound.',
                'unreadable': "Listening for reactions: the video's sound couldn't be read.",
                'too_short': 'Listening for reactions: the video is too short.'}.get(report.get('reason'), 'Listening for reactions was skipped.')
    count = len(report.get('reactions', []))
    kinds: dict[str, int] = {}
    for reaction in report.get('reactions', []):
        kinds[reaction['kind']] = kinds.get(reaction['kind'], 0) + 1
    detail = ', '.join(f'{n} {kind}' for kind, n in sorted(kinds.items(), key=lambda item: -item[1]))
    where = f" in the first {report['seconds'] // 60} min (the rest couldn't be read)" if report.get('partial') else ''
    return f"Heard {count} reaction{'s' if count != 1 else ''} in the sound{where}" + (f" ({detail})." if detail else '.')
