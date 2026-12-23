"""
Transcription Service - Word-timed audio transcription with OpenRouter model recovery.
"""

import asyncio
import base64
import json
import math
import tempfile
import logging
import os
import random
import re
import stat
import subprocess
import wave
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Optional

from clip_engine.config import get_settings
from clip_engine.services.media_process import MEDIA_INPUT_OPTIONS, run_media
from clip_engine.services.run_diagnostics import model_request

logger = logging.getLogger(__name__)


@dataclass
class TranscriptWord:
    """Word-level timing for precise caption display."""
    
    word: str
    start_time_ms: int
    end_time_ms: int


@dataclass
class TranscriptSegment:
    """A segment of transcribed audio with timing."""
    
    start_time_ms: int
    end_time_ms: int
    text: str
    speaker_label: Optional[str] = None
    words: list[TranscriptWord] = field(default_factory=list)
    # Non-speech audio events inside this segment, e.g. "(laughter)". Fed to
    # the clip planner as engagement signals; never rendered as captions.
    audio_events: list[str] = field(default_factory=list)


@dataclass
class TranscriptionApiCosts:
    """Cost tracking for transcription API calls."""

    provider: str = "openrouter"
    model: str = "microsoft/mai-transcribe-2"
    audio_duration_seconds: float = 0.0
    estimated_cost_usd: float = 0.0
    attempts: int = 0
    cost_incomplete: bool = False


TRANSCRIPTION_MODEL = "microsoft/mai-transcribe-2"
BUDGET_TRANSCRIPTION_MODEL = "openai/whisper-large-v3-turbo"
BUDGET_FALLBACK_MODEL = "openai/whisper-large-v3"
TRANSCRIPTION_ATTEMPTS_PER_MODEL = 2
MAX_TRANSCRIPTION_RETRY_WAIT = 15.0
# Waits between retries while the connection is down, about 100 s in all (BUG-029).
CONNECTION_RETRY_WAITS = (2.0, 5.0, 10.0, 20.0, 30.0, 30.0)
TRANSCRIPTION_MODEL_NAMES = {
    BUDGET_TRANSCRIPTION_MODEL: "Whisper Turbo",
    BUDGET_FALLBACK_MODEL: "Whisper Large V3",
    TRANSCRIPTION_MODEL: "MAI Transcribe 2",
}
TRANSCRIPTION_CHUNK_SECONDS = 300
# Local Whisper: words a chunk needs before its detected language is reused, and how sure
# Whisper must be of it when it says.
MIN_WORDS_TO_LOCK_LANGUAGE = 20
MIN_LANGUAGE_PROBABILITY_TO_LOCK = 0.8
# Context kept around a requested time range so sentence boundaries at its edges still resolve.
TRANSCRIPTION_RANGE_PAD_SECONDS = 5.0
MAX_TRANSCRIPTION_AUDIO_BYTES = 12 * 1024 * 1024
MAX_TRANSCRIPTION_RESPONSE_BYTES = 4 * 1024 * 1024
# The person's own endpoint may be a self-hosted server on the CPU: as long as Local Whisper's server path waits.
ENDPOINT_READ_TIMEOUT_SECONDS = 1800.0
# Speech to text → Gemini: Google's transcription model through the Interactions API, one request per
# chunk with the audio inline (https://ai.google.dev/gemini-api/docs/transcribe, read 2026-12-11).
GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions"
# Gemini's parts have their own length, so it can change without touching the other sources. Two minutes:
# while Google answered "high demand" (503) for gemini-transcribe-1, 1- and 2-minute parts went through in
# about 6 s and every 5-minute part was refused (the owner's check, 2026-12-13). A 4-5 hour video is 120-150
# requests, within the free tier's 300 a day.
GEMINI_CHUNK_SECONDS = 120
# A part that takes longer than this has stalled; the retries below take over.
GEMINI_READ_TIMEOUT_SECONDS = 300.0
# Google sends no Retry-After and Gemini has no fallback model, so a busy or rate-limited part waits longer
# than other sources before the run gives up: about five and a half minutes. Google's "high demand" 503 says
# spikes "are usually temporary". Each try is a request Google counts against the day's limit.
GEMINI_RETRY_WAITS = (10.0, 20.0, 40.0, 60.0, 90.0, 120.0)
MAX_GEMINI_ERROR_BYTES = 64 * 1024
MAI_PRICE_PER_HOUR = 0.10
WHISPER_TURBO_PRICE_PER_HOUR = 0.0108
WHISPER_V3_PRICE_PER_HOUR = 0.0288
WAV_INPUT_OPTIONS = ["-protocol_whitelist", "file,pipe,fd", "-format_whitelist", "wav"]


def endpoint_transcription_url(base: str) -> str:
    """The transcription URL for an endpoint base such as https://api.openai.com/v1, as main builds it."""
    raw = (base or "").strip().rstrip("/")
    if not raw:
        return ""
    if raw.endswith("/audio/transcriptions"):
        return raw
    return f"{raw}/audio/transcriptions" if raw.endswith("/v1") else f"{raw}/v1/audio/transcriptions"


def _estimate_transcription_cost(duration_seconds: float, model: str = TRANSCRIPTION_MODEL) -> float:
    """Fallback estimate; prefer OpenRouter's actual usage.cost when returned."""
    price = {
        BUDGET_TRANSCRIPTION_MODEL: WHISPER_TURBO_PRICE_PER_HOUR,
        BUDGET_FALLBACK_MODEL: WHISPER_V3_PRICE_PER_HOUR,
    }.get(model, MAI_PRICE_PER_HOUR)
    return round(duration_seconds / 3600.0 * price, 8)


@dataclass
class TranscriptionResult:
    """Result of transcription operation."""
    
    segments: list[TranscriptSegment]
    full_text: str
    language: Optional[str] = None
    duration_seconds: Optional[float] = None
    # Local Whisper only: how sure it was of the language (0-1), when it says.
    language_probability: Optional[float] = None
    provider: str = "openrouter"
    model: str = "microsoft/mai-transcribe-2"
    api_costs: Optional[TranscriptionApiCosts] = None


# Sentence-ending punctuation marks, also Hindi (danda, double danda), Urdu and Arabic ones (BUG-225).
SENTENCE_END_PUNCTUATION = {'.', '!', '?', '。', '！', '？', '।', '॥', '۔', '؟'}
# A line longer than this is split at its best pause (BUG-225). Speech transcribed without
# punctuation otherwise becomes minutes on one line, and the planner can only pick whole lines.
MAX_LINE_MS = 20_000
MIN_SPLIT_LINE_MS = 3_000

# The planner sees times rounded to 0.1 s, so a clip end it copies from a
# transcript line can land up to 50 ms after the real sentence end. Treat a
# sentence end this close to the requested time as the intended one.
SENTENCE_END_TOLERANCE_MS = 300

# Conservative application limits for vocabulary hints.
KEYTERM_MAX_CHARS = 49
KEYTERM_MAX_WORDS = 5
KEYTERM_MAX_COUNT = 200
KEYTERM_FORBIDDEN_CHARS = set("<>{}[]\\")


def normalize_keyterms(keyterms: Optional[list[str]]) -> list[str]:
    """Clean vocabulary hints before passing them to the provider.

    Trims, drops empties and terms containing forbidden characters or more
    than five words, truncates to under 50 chars, and dedupes
    case-insensitively.
    """
    normalized: list[str] = []
    seen: set[str] = set()
    for term in keyterms or []:
        if not isinstance(term, str):
            continue
        trimmed = " ".join(term.split())[:KEYTERM_MAX_CHARS].strip()
        if not trimmed or any(c in KEYTERM_FORBIDDEN_CHARS for c in trimmed):
            continue
        if len(trimmed.split()) > KEYTERM_MAX_WORDS:
            continue
        key = trimmed.lower()
        if key in seen:
            continue
        seen.add(key)
        normalized.append(trimmed)
        if len(normalized) >= KEYTERM_MAX_COUNT:
            break
    return normalized


def _format_speaker_label(speaker_id: object) -> Optional[str]:
    """MAI speaker indices are zero-based, including a valid speaker 0. Gemini names speakers
    "spk_0" or "spk:0" (its docs show both); a label only tells speakers apart within one chunk."""
    if type(speaker_id) is int and speaker_id >= 0:
        return f"S{speaker_id + 1}"
    if isinstance(speaker_id, str) and speaker_id.isdigit():
        return f"S{int(speaker_id) + 1}"
    if isinstance(speaker_id, str):
        named = re.fullmatch(r"spk[_:]?(\d{1,3})", speaker_id.strip())
        if named:
            return f"S{int(named.group(1)) + 1}"
    return None


def gemini_transcription_body(audio_base64: str, model: str, language: Optional[str], vocabulary: list[str],
                              words: bool = True, diarize: bool = False) -> dict:
    """One Interactions API request for a WAV chunk. Main builds the same body for its Test and for
    titles and captions (src/main/gemini-transcription.ts); tests/fixtures/gemini pins both.

    Word times and speakers need verbatim mode. Only fields Google's own examples use are sent.
    """
    mode: dict = {"type": "verbatim"}
    if words:
        mode["timestamp_granularities"] = ["word"]
    if diarize:
        mode["diarization_mode"] = "speaker"
    config: dict = {"mode": mode}
    if language and language != "auto":
        config["language_codes"] = [language]
    if vocabulary:
        config["custom_vocabulary"] = list(vocabulary)
    return {
        "model": model,
        "input": [{"type": "audio", "data": audio_base64, "mime_type": "audio/wav"}],
        "generation_config": {"transcription_config": config},
    }


def _gemini_seconds(value: object) -> Optional[float]:
    """A Gemini offset such as "3.5s" (a protobuf Duration in JSON) as seconds, or None."""
    if isinstance(value, str):
        match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)s\s*", value)
        return float(match.group(1)) if match else None
    if type(value) in (int, float) and math.isfinite(value) and value >= 0:
        return float(value)
    return None


_TRAILING_PUNCTUATION = ".,!?;:…。！？、，।॥۔؟،؛"
# These end a word also when the next one follows without a space, as in Japanese and Chinese.
_WIDE_PUNCTUATION = "。！？、，"


def _with_punctuation(text: str, words: list[dict]) -> None:
    """Give each word the punctuation that follows it in the transcript text, when the word itself has none.

    Sentence ends close caption segments and steer clip cuts, so a word list without punctuation
    would quietly make both worse. Words are found in the text in order; one that can't be found
    is left as it is.
    """
    cursor = 0
    for entry in words:
        token = entry["word"]
        # Near where the last word ended, so one missing word can't pull the rest out of place.
        found = text.find(token, cursor, cursor + len(token) + 200)
        if found < 0:
            continue
        cursor = found + len(token)
        if token[-1] in _TRAILING_PUNCTUATION:
            continue
        following = cursor
        while following < len(text) and text[following] in _TRAILING_PUNCTUATION:
            following += 1
        # Only punctuation that ends the word: the "." in "3.5" or "bridgeclip.com" is inside one.
        if following > cursor and (following == len(text) or text[following].isspace() or text[following - 1] in _WIDE_PUNCTUATION):
            entry["word"] = token + text[cursor:following]
            cursor = following


# A part with no speech can come back as a sound tag alone: "[music]", "(applause)".
_SOUND_TAGS = re.compile(r"\[[^\]]*\]|\([^)]*\)")


def gemini_reply_words(reply: object) -> dict:
    """A completed interaction as {"text", "words", "language"}: the shape the OpenRouter parser reads.

    The transcript is the text of the model_output step; each word is a word_info annotation on it.
    A completed interaction with no text, or with only a sound tag, is a part with no speech. One that
    did not finish is retried like a busy service.
    """
    if not isinstance(reply, dict):
        raise TranscriptionProviderError("invalid_response")
    if reply.get("status") in ("in_progress", "failed", "incomplete", "cancelled"):
        raise TranscriptionProviderError("network")
    if reply.get("status") != "completed" or not isinstance(reply.get("steps"), list):
        raise TranscriptionProviderError("invalid_response")
    texts: list[str] = []
    words: list[dict] = []
    language = None
    untimed = False
    notes = 0
    for step in reply["steps"]:
        if not isinstance(step, dict) or step.get("type") != "model_output":
            continue
        for content in step.get("content") or []:
            if not isinstance(content, dict) or content.get("type") != "text" or not isinstance(content.get("text"), str):
                continue
            texts.append(content["text"])
            found: list[dict] = []
            for note in content.get("annotations") or []:
                if not isinstance(note, dict) or note.get("type") != "word_info":
                    continue
                if not isinstance(note.get("text"), str):
                    raise TranscriptionProviderError("invalid_response")
                notes += 1
                token = " ".join(note["text"].split())
                if not token:
                    continue
                raw_start, raw_end = note.get("start_offset"), note.get("end_offset")
                if raw_start is None and raw_end is None:
                    untimed = True
                    continue
                # Google's JSON leaves out a zero Duration: a missing start is 0, a missing end is the start.
                start = 0.0 if raw_start is None else _gemini_seconds(raw_start)
                end = _gemini_seconds(raw_end) if raw_end is not None else start
                if start is None or end is None:
                    raise TranscriptionProviderError("invalid_response")
                language = language or (note.get("language_code") if isinstance(note.get("language_code"), str) else None)
                found.append({"word": token, "start": start, "end": end, "speaker": note.get("speaker")})
            _with_punctuation(content["text"], found)
            words.extend(found)
    text = " ".join(part.strip() for part in texts if part.strip())
    if untimed and not words:
        raise TranscriptionError("Transcription response did not include word timestamps", reason="missing_word_timestamps")
    if not notes and not _SOUND_TAGS.sub("", text).strip(" .,!?…-"):
        # No speech in this part (silence, music, a sound tag): an empty part, not a failed run.
        return {"text": "", "words": [], "language": None}
    return {"text": text, "words": words, "language": language}


def _gemini_failure(status: int, code: object) -> "TranscriptionProviderError":
    """A fixed reason for a Gemini error (https://ai.google.dev/gemini-api/docs/api-errors). The
    snake_case code tells a used-up daily quota from a per-minute limit, which share HTTP 429."""
    # quota_exceeded is the daily quota (Google's api-errors page); the job stops and continues later.
    if code == "quota_exceeded":
        return TranscriptionProviderError("daily_limit", status)
    if code == "payment_required" or status == 402:
        return TranscriptionProviderError("quota", status)
    # The URL is fixed, so a 404 there is about the model.
    if code == "model_not_found" or status == 404:
        return TranscriptionProviderError("model_not_found", status)
    return _provider_failure(status)


def find_sentence_end_boundary(
    segments: list[TranscriptSegment],
    timestamp_ms: int,
    max_extension_ms: int = 5000,
    search_direction: str = "forward",
    tolerance_ms: int = SENTENCE_END_TOLERANCE_MS,
) -> int:
    """
    Find the nearest sentence boundary after a given timestamp.
    
    Uses word-level timing and punctuation detection to find natural
    sentence endings, preventing clips from cutting off mid-sentence.
    
    Args:
        segments: List of TranscriptSegment with word-level timing
        timestamp_ms: The timestamp to search from (in milliseconds)
        max_extension_ms: Maximum milliseconds to extend beyond timestamp (default 5000ms = 5s)
        search_direction: "forward" to find end after timestamp, "backward" to find before
        tolerance_ms: Forward search first takes the nearest sentence end within
            this many ms either side of the timestamp (absorbs display rounding)
        
    Returns:
        Adjusted timestamp in milliseconds at sentence boundary. Searching forward
        without one within max_extension: the first pause of END_PAUSE_MS, else the
        end of the word the timestamp falls in (BUG-225)
    """
    if not segments:
        return timestamp_ms
    
    # Collect all words with their timing from segments that might contain our timestamp
    candidate_words: list[tuple[str, int]] = []  # (word, end_time_ms)
    
    for segment in segments:
        # Only consider segments that could contain words near our timestamp
        segment_start = segment.start_time_ms
        segment_end = segment.end_time_ms
        
        if search_direction == "forward":
            # For forward search, look at segments from timestamp onwards
            if segment_end < timestamp_ms - tolerance_ms:
                continue
            if segment_start > timestamp_ms + max_extension_ms:
                break
        else:
            # For backward search, look at segments before timestamp
            if segment_start > timestamp_ms:
                continue
            if segment_end < timestamp_ms - max_extension_ms:
                continue
        
        # If segment has word-level timing, use it
        if segment.words:
            for word in segment.words:
                candidate_words.append((word.word, word.end_time_ms))
        else:
            # Fall back to segment-level: treat segment text as ending at segment end
            # Check if segment text ends with sentence punctuation
            text = segment.text.strip()
            if text:
                candidate_words.append((text, segment_end))
    
    if not candidate_words:
        return timestamp_ms
    
    if search_direction == "forward":
        # A sentence end right at the requested time is the intended one, even
        # if rounding put it slightly before; don't extend into the next one.
        near = [
            (abs(end_time - timestamp_ms), end_time)
            for word, end_time in candidate_words
            if abs(end_time - timestamp_ms) <= tolerance_ms and _ends_sentence(word)
        ]
        if near:
            return min(near)[1]

        # Find first sentence boundary after timestamp within max_extension
        for word, end_time in candidate_words:
            if end_time < timestamp_ms:
                continue
            if end_time > timestamp_ms + max_extension_ms:
                break
            
            # Check if word ends with sentence punctuation
            word_stripped = word.rstrip()
            if word_stripped and word_stripped[-1] in SENTENCE_END_PUNCTUATION:
                logger.debug(
                    f"Sentence boundary: found end at {end_time}ms, "
                    f"extended from {timestamp_ms}ms by {end_time - timestamp_ms}ms"
                )
                return end_time

        # No sentence ends near: speech without punctuation, or one very long sentence.
        end_time = _pause_or_word_end(segments, timestamp_ms, max_extension_ms, tolerance_ms)
        logger.debug(f"Sentence boundary: no boundary found within {max_extension_ms}ms of {timestamp_ms}ms, ending at {end_time}ms")
        return end_time
    else:
        # For backward search, find last sentence boundary before timestamp
        last_boundary = None
        for word, end_time in candidate_words:
            if end_time > timestamp_ms:
                continue
            if end_time < timestamp_ms - max_extension_ms:
                continue
            
            word_stripped = word.rstrip()
            if word_stripped and word_stripped[-1] in SENTENCE_END_PUNCTUATION:
                last_boundary = end_time
        
        if last_boundary is not None:
            logger.debug(
                f"Sentence boundary (backward): found end at {last_boundary}ms, "
                f"adjusted from {timestamp_ms}ms"
            )
            return last_boundary
    
    # No sentence boundary found, return original
    return timestamp_ms


def _ends_sentence(word: str) -> bool:
    stripped = word.rstrip()
    return bool(stripped) and stripped[-1] in SENTENCE_END_PUNCTUATION


def _spoken_between(segments: list[TranscriptSegment], earliest_ms: int, latest_ms: int) -> list[tuple[int, int]]:
    """(start, end) of the words from the last one before earliest_ms to the first one after latest_ms."""
    spoken: list[tuple[int, int]] = []
    before: Optional[tuple[int, int]] = None
    for segment in segments:
        for start, end in [(w.start_time_ms, w.end_time_ms) for w in segment.words] or [(segment.start_time_ms, segment.end_time_ms)]:
            if end < earliest_ms:
                before = (start, end)
                continue
            if before is not None:
                spoken.append(before)
                before = None
            spoken.append((start, end))
            if start > latest_ms:
                return spoken
    return spoken


def _pause_or_word_end(segments: list[TranscriptSegment], timestamp_ms: int, max_extension_ms: int, tolerance_ms: int) -> int:
    """Where a clip meant to end at timestamp_ms can end without a sentence end near it."""
    latest = timestamp_ms + max_extension_ms
    spoken = _spoken_between(segments, timestamp_ms - tolerance_ms, latest)
    word_end = timestamp_ms
    for index, (start, end) in enumerate(spoken):
        following = spoken[index + 1][0] if index + 1 < len(spoken) else None
        if end <= timestamp_ms:
            # The time lies in a silence already.
            if following is not None and following > timestamp_ms and following - end >= END_PAUSE_MS:
                return end if timestamp_ms - end <= tolerance_ms else timestamp_ms
            continue
        if end > latest:
            break
        if start < timestamp_ms:
            word_end = end
        # The last word of the transcript is followed by silence too.
        if following is None or following - end >= END_PAUSE_MS:
            return end
    return word_end


def whole_word_end(segments: list[TranscriptSegment], timestamp_ms: int) -> int:
    """timestamp_ms, or where the word it falls inside starts: a cut never leaves half a word."""
    return next((start for start, end in _spoken_between(segments, timestamp_ms, timestamp_ms) if start < timestamp_ms < end), timestamp_ms)


def last_sentence_end_between(
    segments: list[TranscriptSegment],
    earliest_ms: int,
    latest_ms: int,
) -> Optional[int]:
    """End time of the last sentence finishing inside [earliest_ms, latest_ms].

    Used to shorten an over-long clip to its last complete sentence instead
    of cutting it mid-sentence. Where no sentence ends (speech without
    punctuation), the last pause of END_PAUSE_MS counts as an end (BUG-225).
    Returns None when there is neither.
    """
    last = None
    for segment in segments:
        if segment.end_time_ms < earliest_ms:
            continue
        if segment.start_time_ms > latest_ms:
            break
        timed = [(w.word, w.end_time_ms) for w in segment.words] or [(segment.text, segment.end_time_ms)]
        for word, end_time in timed:
            if earliest_ms <= end_time <= latest_ms and _ends_sentence(word):
                last = end_time
    if last is not None:
        return last
    spoken = _spoken_between(segments, earliest_ms, latest_ms)
    for (_, end_time), (following, _) in zip(spoken, spoken[1:]):
        if earliest_ms <= end_time <= latest_ms and following - end_time >= END_PAUSE_MS:
            last = end_time
    return last


def split_long_lines(segments: list[TranscriptSegment], longest_ms: int = MAX_LINE_MS) -> list[TranscriptSegment]:
    """Lines of at most longest_ms, each long one split at its longest pause (BUG-225).

    Without any pause it is split between the two words nearest its middle. Words and
    their times never change. A line without word times stays whole.
    """
    lines: list[TranscriptSegment] = []
    waiting = list(reversed(segments))
    while waiting:
        line = waiting.pop()
        words = line.words
        if line.end_time_ms - line.start_time_ms <= longest_ms or len(words) < 2:
            lines.append(line)
            continue
        first, last = words[0].start_time_ms, words[-1].end_time_ms
        middle = (first + last) / 2
        # Never a sliver: each side keeps a few seconds where the words allow it.
        cuts = [i for i in range(1, len(words)) if words[i - 1].end_time_ms - first >= MIN_SPLIT_LINE_MS
                and last - words[i].start_time_ms >= MIN_SPLIT_LINE_MS] or list(range(1, len(words)))
        at = max(cuts, key=lambda i: (max(0, words[i].start_time_ms - words[i - 1].end_time_ms), -abs(words[i].start_time_ms - middle)))
        # What was heard after the line (laughter) stays after its last part.
        for part, events in ((words[at:], list(line.audio_events)), (words[:at], [])):
            waiting.append(TranscriptSegment(part[0].start_time_ms, part[-1].end_time_ms, " ".join(w.word for w in part),
                                             line.speaker_label, part, events))
    return lines


def next_start_at_or_after(
    segments: list[TranscriptSegment],
    earliest_ms: int,
    sentence_within_ms: int,
) -> Optional[int]:
    """Where a clip that can't start before earliest_ms should start instead.

    The first sentence starting within sentence_within_ms after earliest_ms,
    otherwise the first word starting at or after it (so the clip at least
    doesn't open mid-word). None when nothing starts after earliest_ms.
    """
    first_word = None
    for segment in segments:
        if segment.end_time_ms < earliest_ms:
            continue
        if segment.start_time_ms >= earliest_ms:
            if segment.start_time_ms <= earliest_ms + sentence_within_ms or first_word is None:
                return segment.start_time_ms
            return first_word
        # This sentence straddles earliest_ms: remember its first word after it.
        if first_word is None:
            first_word = next((w.start_time_ms for w in segment.words if w.start_time_ms >= earliest_ms), None)
    return first_word


# A silence this long before a word makes it a natural place to start a clip,
# even without punctuation: live commentary is often transcribed without any.
START_PAUSE_MS = 700
# The same silence after a word makes it a natural place to end one.
END_PAUSE_MS = START_PAUSE_MS
# The planner reads line times rounded to 0.1 s (and models round further), so
# a sentence starting this soon after the requested time is the one meant.
START_TOLERANCE_MS = 500
# Closing quotes and brackets that may follow a sentence's final punctuation.
CLOSING_MARKS = '"\'\u201d\u2019)]'


def find_sentence_start_boundary(
    segments: list[TranscriptSegment],
    timestamp_ms: int,
    max_adjustment_ms: int = 3000,
    max_forward_ms: int = 0,
) -> int:
    """
    Where a clip meant to start near `timestamp_ms` should start.

    In order of preference:
    1. a sentence start at it or at most START_TOLERANCE_MS after it (a
       rounded copy of that line's time);
    2. the latest sentence start at most `max_adjustment_ms` before it;
    3. the first sentence start at most `max_forward_ms` after it;
    4. the start of the word it falls in, or of the next word within 500 ms;
    5. the latest word start at most `max_adjustment_ms` before it.
    A sentence starts after sentence-ending punctuation, after a pause of at
    least START_PAUSE_MS, or at the first word of the transcript. Returns
    `timestamp_ms` unchanged when no word is near.
    """
    if not segments:
        return timestamp_ms

    earliest = timestamp_ms - max_adjustment_ms
    latest = timestamp_ms + max(max_forward_ms, 1000)
    # (word, start, end, first word of the transcript). Words a little before
    # the search window are kept so the first one in it can be judged.
    entries: list[tuple[str, int, int, bool]] = []
    skipped: Optional[TranscriptSegment] = None
    for index, segment in enumerate(segments):
        if segment.end_time_ms < earliest - 10_000:
            skipped = segment
            continue
        if segment.start_time_ms > latest:
            break
        if skipped is not None:
            # The last word before the collected ones, however long the silence
            # since: it decides whether the first collected word starts a sentence.
            last_word = skipped.words[-1] if skipped.words else None
            entries.append((last_word.word, last_word.start_time_ms, last_word.end_time_ms, False) if last_word
                           else (skipped.text, skipped.start_time_ms, skipped.end_time_ms, False))
            skipped = None
        if segment.words:
            entries.extend((w.word, w.start_time_ms, w.end_time_ms, index == 0 and k == 0)
                           for k, w in enumerate(segment.words))
        else:
            entries.append((segment.text, segment.start_time_ms, segment.end_time_ms, index == 0))
    if not entries:
        return timestamp_ms

    def starts_sentence(i: int) -> bool:
        _, start_ms, _, first = entries[i]
        if first:
            return True
        if i == 0:
            return False  # the word before it was not collected
        previous, _, previous_end, _ = entries[i - 1]
        previous = previous.strip().rstrip(CLOSING_MARKS)
        return (bool(previous) and previous[-1] in SENTENCE_END_PUNCTUATION) or start_ms - previous_end >= START_PAUSE_MS

    sentence_starts = [entries[i][1] for i in range(len(entries)) if starts_sentence(i)]
    meant = [t for t in sentence_starts if timestamp_ms <= t <= timestamp_ms + START_TOLERANCE_MS]
    if meant:
        return min(meant)
    before = [t for t in sentence_starts if earliest <= t <= timestamp_ms]
    if before:
        return max(before)
    after = [t for t in sentence_starts if timestamp_ms < t <= timestamp_ms + max_forward_ms]
    if after:
        return min(after)

    # No sentence start nearby: at least never start mid-word.
    for _, start_ms, end_ms, _ in entries:
        if start_ms <= timestamp_ms <= end_ms:
            return start_ms
        if start_ms > timestamp_ms:
            if start_ms - timestamp_ms <= 500:
                return start_ms
            break
    word_starts = [start_ms for _, start_ms, _, _ in entries if earliest <= start_ms < timestamp_ms]
    return max(word_starts) if word_starts else timestamp_ms


# Words within this distance of a chunk cut are reconciled with the other chunk's copy (BUG-043): the
# overlap each side is one second, and the same word timed by two requests lands well within a quarter.
CUT_WINDOW_SECONDS = 1.0
SAME_WORD_SECONDS = 0.25


def _word_token(word: str) -> str:
    return re.sub(r"[^\w']+", "", word.lower())


def _boundary_twin(tail: list[dict], word: str, midpoint: float, matched: set[int]) -> Optional[int]:
    """The previous chunk's copy of this word at the cut: the same token, closest in time, not yet paired."""
    token = _word_token(word)
    if not token:
        return None
    best = None
    for i, other in enumerate(tail):
        if i in matched or other["token"] != token:
            continue
        gap = abs(other["mid"] - midpoint)
        if gap <= SAME_WORD_SECONDS and (best is None or gap < abs(tail[best]["mid"] - midpoint)):
            best = i
    return best


class TranscriptionService:
    """OpenRouter speech recognition with word timing for captions."""

    def __init__(self):
        self.settings = get_settings()
        self.progress_callback: Optional[Callable[[str], None]] = None

    def _progress(self, message: str) -> None:
        callback = getattr(self, "progress_callback", None)
        if callback:
            try:
                callback(message)
            except Exception:
                logger.warning("Could not report transcription progress")

    async def transcribe(
        self,
        video_path: str,
        work_dir: str,
        language: Optional[str] = None,
        translate_to_english: bool = False,
        keyterms: Optional[list[str]] = None,
        start_seconds: Optional[float] = None,
        end_seconds: Optional[float] = None,
        chunk_offset: int = 0,
    ) -> TranscriptionResult:
        """
        Transcribe a video file by extracting audio first.

        Args:
            video_path: Path to video file
            work_dir: Working directory for temporary files
            language: Optional language code (auto-detected if not specified)
            translate_to_english: Whether to translate to English
            keyterms: Optional vocabulary biasing list (e.g., brand names,
                product names, jargon) forwarded as MAI phrase hints.
            start_seconds, end_seconds: Optional source window. Only that part
                of the audio (plus a little context) is extracted and sent to
                the provider; timestamps still refer to the full source.

        Returns:
            TranscriptionResult with segments and word-level timing
        """
        if not os.path.isfile(video_path):
            raise TranscriptionError("Video file not found", reason="source_missing")

        window_start = 0.0
        if start_seconds is not None and start_seconds > 0:
            window_start = max(0.0, start_seconds - TRANSCRIPTION_RANGE_PAD_SECONDS)
        window_end = None if end_seconds is None else max(window_start, end_seconds + TRANSCRIPTION_RANGE_PAD_SECONDS)

        # Extract audio from video
        audio_path = os.path.join(work_dir, "audio_extracted.wav")
        await self._extract_audio_from_video(video_path, audio_path, window_start, window_end)

        try:
            return await self.transcribe_audio(
                audio_path=audio_path,
                language=language,
                translate_to_english=translate_to_english,
                keyterms=keyterms,
                timeline_offset_seconds=window_start,
                chunk_offset=chunk_offset,
            )
        finally:
            # Cleanup extracted audio
            if os.path.exists(audio_path):
                try:
                    os.remove(audio_path)
                except Exception:
                    pass

    async def _extract_audio_from_video(
        self, video_path: str, audio_path: str, start_seconds: float = 0.0, end_seconds: Optional[float] = None,
    ) -> None:
        """Extract 16 kHz PCM WAV, which MAI Transcribe 2 accepts through OpenRouter.

        OpenRouter's MAI provider rejects the AAC/M4A produced here with HTTP 400.
        Audio stays at its original speed so timestamps map directly to video.
        A window trims the source before decoding; the output then starts at
        `start_seconds` of the source and the caller shifts timestamps back.
        """
        logger.info(f"Extracting audio from video: {video_path}")

        cmd = [
            "ffmpeg", "-nostdin", "-nostats", "-v", "error",
            "-y",
            "-protocol_whitelist", "file,pipe,fd", "-format_whitelist", "mov,matroska,webm,avi,flv,mpegts",
            *(["-ss", f"{start_seconds:.3f}"] if start_seconds > 0 else []),
            *(["-t", f"{end_seconds - start_seconds:.3f}"] if end_seconds is not None else []),
            "-i", video_path,
            "-map", "0:a:0",  # Match the track used by the render graph.
            "-vn",  # No video
            # Materialize silence at delayed starts/packet gaps so word times
            # remain on the video's clock in the PCM sent to the API.
            "-af", "aresample=16000:async=1:first_pts=0:min_hard_comp=0.001",
            "-acodec", "pcm_s16le",
            "-ar", "16000",  # 16kHz sample rate
            "-ac", "1",  # Mono
            audio_path,
        ]

        # Use run_in_executor for Windows compatibility
        loop = asyncio.get_event_loop()
        result = await loop.run_in_executor(
            None,
            lambda: run_media(cmd)
        )

        if result.returncode != 0:
            # An audio-less video is a valid input for visual-only planning.
            # Confirm that case with ffprobe; other FFmpeg errors must fail.
            try:
                streams = run_media(
                    ["ffprobe", "-v", "error", "-select_streams", "a",
                     "-show_entries", "stream=index", "-of", "csv=p=0", *MEDIA_INPUT_OPTIONS, "-i", video_path],
                    timeout=10,
                )
                if streams.returncode == 0 and not streams.stdout.strip():
                    raise NoAudioTrackError("This video has no audio track")
            except (OSError, subprocess.SubprocessError):
                pass
            error_msg = result.stderr.decode() if result.stderr else "Unknown error"
            raise TranscriptionError(f"Failed to extract audio from video: {error_msg}", reason="audio_extraction_failed")

        if not os.path.exists(audio_path):
            raise TranscriptionError("Audio extraction produced no output file", reason="audio_extraction_empty")

        logger.info(f"Audio extracted to: {audio_path}")

    async def transcribe_audio(
        self,
        audio_path: str,
        language: Optional[str] = None,
        translate_to_english: bool = False,
        keyterms: Optional[list[str]] = None,
        timeline_offset_seconds: float = 0.0,
        chunk_offset: int = 0,
    ) -> TranscriptionResult:
        """Transcribe bounded chunks and retain timestamps on the source timeline.

        `timeline_offset_seconds` is where the audio file starts within the
        source video, so timestamps come back on the video's clock.
        """
        if not os.path.isfile(audio_path):
            raise TranscriptionError("Audio file not found", reason="audio_missing")
        local = self._is_local()
        endpoint = self._uses_endpoint()
        gemini = self._uses_gemini()
        if gemini and not getattr(self.settings, "gemini_api_key", None):
            missing_key = TranscriptionProviderError("auth")
            missing_key.gemini = True
            raise missing_key
        if not local and not endpoint and not gemini and not self.settings.openrouter_api_key:
            raise TranscriptionProviderError("auth")
        if translate_to_english:
            raise TranscriptionError("Audio translation is not supported", reason="translation_unsupported")
        duration = await asyncio.to_thread(self._audio_duration, audio_path)
        segments: list[TranscriptSegment] = []
        costs = TranscriptionApiCosts(provider="local" if local else "endpoint" if endpoint else "gemini" if gemini else "openrouter", model="")
        detected_language = None
        # Local Whisper only: the language every later chunk is told to use.
        locked_language = None
        if local:
            # Whisper runs on this computer: one configured model, no fallbacks.
            models = [self.settings.local_whisper_model or "small"]
            chosen = getattr(self.settings, "local_whisper_language", "auto")
            locked_language = None if chosen in (None, "", "auto") else chosen
        elif endpoint or gemini:
            # The person's own service, or Gemini: the one model they named, no OpenRouter fallbacks.
            models = [self.settings.transcription_model]
        else:
            primary = self.settings.transcription_model
            # Keep the recovered model for the rest of this run. Retrying an
            # unavailable model for each chunk causes repeated failures and costs.
            models = list(dict.fromkeys((primary, BUDGET_FALLBACK_MODEL, TRANSCRIPTION_MODEL, BUDGET_TRANSCRIPTION_MODEL)))
            if getattr(self.settings, "clipping_mode", "quality") == "advanced":
                models = [primary]
        part_seconds = GEMINI_CHUNK_SECONDS if gemini else TRANSCRIPTION_CHUNK_SECONDS
        chunk_count = max(1, math.ceil(duration / part_seconds))
        # The previous chunk's words near the cut this chunk starts at, to reconcile the overlap (BUG-043).
        tail: list[dict] = []
        with tempfile.TemporaryDirectory(prefix="clip-transcribe-", dir=os.path.dirname(audio_path)) as work:
            for index in range(chunk_count):
                core_start = index * part_seconds
                core_end = min(duration, core_start + part_seconds)
                # Overlap gives words spanning a cut context. Each word belongs to
                # just one chunk, selected by its midpoint on the source timeline.
                start = max(0.0, core_start - 1.0)
                end = min(duration, core_end + 1.0)
                chunk_path = audio_path
                if chunk_count > 1:
                    chunk_path = os.path.join(work, "chunk.wav")
                    await asyncio.to_thread(self._extract_chunk, audio_path, chunk_path, start, end - start)
                self._progress(f"Transcribing audio, part {index + 1} of {chunk_count}...")
                if getattr(self, 'detail_callback', None):
                    self.detail_callback(index, chunk_count)
                chunk_language = language or locked_language
                try:
                    parsed = await self._transcribe_chunk(chunk_path, chunk_language, keyterms, end - start, models, costs)
                except TranscriptionError as error:
                    # The person's own service or Gemini failed: its messages name it, never OpenRouter.
                    if endpoint:
                        error.endpoint = True
                    if gemini:
                        error.gemini = True
                    raise
                detected_language = detected_language or parsed.language
                # Later chunks reuse a detected language, which keeps spelling
                # consistent. Detection on a chunk that opens with music or
                # silence (a stream's intro) is unreliable, so only a chunk with
                # real speech that Whisper is confident about decides it.
                confident = parsed.language_probability is None or \
                    parsed.language_probability >= MIN_LANGUAGE_PROBABILITY_TO_LOCK
                if local and not locked_language and parsed.language and confident and \
                        sum(len(segment.words) for segment in parsed.segments) >= MIN_WORDS_TO_LOCK_LANGUAGE:
                    locked_language = parsed.language
                shift_ms = round((start + timeline_offset_seconds) * 1000)
                last_chunk = index == chunk_count - 1
                next_tail: list[dict] = []
                matched: set[int] = set()
                for segment in parsed.segments:
                    words = []
                    for word in segment.words:
                        midpoint = (word.start_time_ms + word.end_time_ms) / 2000 + start
                        # The last chunk also keeps a final word whose reported end runs past the audio.
                        kept = core_start <= midpoint and (
                            midpoint < core_end or (last_chunk and word.start_time_ms / 1000 + start < core_end))
                        # Each request times the words at a cut on its own, so a word can land on both sides
                        # of the midpoint test or on neither. Pair it with the previous chunk's copy: the same
                        # word close in time is one word, kept exactly once (BUG-043).
                        if tail and abs(midpoint - core_start) <= CUT_WINDOW_SECONDS:
                            twin = _boundary_twin(tail, word.word, midpoint, matched)
                            if twin is not None:
                                matched.add(twin)
                                if tail[twin]["kept"] == kept:
                                    kept = not kept
                        if not last_chunk and abs(midpoint - core_end) <= CUT_WINDOW_SECONDS:
                            next_tail.append({"token": _word_token(word.word), "mid": midpoint, "kept": kept})
                        if kept:
                            words.append(TranscriptWord(word.word, word.start_time_ms + shift_ms, word.end_time_ms + shift_ms))
                    if words:
                        # Diarization IDs only identify speakers within one API
                        # request; don't imply the same identity across chunks.
                        label = segment.speaker_label
                        # A run continuing a stopped one numbers its chunks after those already saved.
                        if label and (chunk_count > 1 or chunk_offset):
                            label = f"C{chunk_offset + index + 1}{label}"
                        segments.append(TranscriptSegment(words[0].start_time_ms, words[-1].end_time_ms,
                                                          " ".join(w.word for w in words), label, words))
                tail = next_tail
                # What is transcribed so far, saved by the caller so a failed run can continue after this chunk.
                saved = getattr(self, "chunk_callback", None)
                if saved and index + 1 < chunk_count:
                    try:
                        # With the words near the cut that were heard but left to the next chunk: without them a run
                        # that continues can't tell a word nobody kept from one that is saved already (BUG-312).
                        left_out = [{"word": word["token"], "at": round(word["mid"] + timeline_offset_seconds, 3)} for word in tail if not word["kept"]]
                        # Local Whisper goes on with the language this names, so only one it is sure of: a guess over
                        # the music at the start would hold for the whole rest of the video.
                        saved(list(segments), locked_language if local else detected_language, timeline_offset_seconds + core_end, left_out)
                    except Exception:
                        logger.warning("Could not save the transcript so far", exc_info=True)
        costs.estimated_cost_usd = round(costs.estimated_cost_usd, 8)
        return TranscriptionResult(
            # Every word with a length, as when a saved transcript is read: Continue then asks the planner the same
            # questions, whose answers it has.
            segments=split_long_lines(_with_lengths(segments)), full_text=" ".join(segment.text for segment in segments),
            language=locked_language or detected_language, duration_seconds=duration,
            model=costs.model,
            api_costs=costs,
        )

    async def _transcribe_chunk(
        self, path: str, language: Optional[str], keyterms: Optional[list[str]],
        duration: float, models: list[str], costs: TranscriptionApiCosts,
    ) -> TranscriptionResult:
        """Bounded recovery of one chunk without replaying completed chunks.

        Invalid keys and insufficient credit fail immediately. Transient
        errors get one cancellable retry per model, then another timed-word
        model. A long Retry-After skips this model instead of retrying early.
        """
        gemini = self._uses_gemini()
        # Gemini: more tries, with longer waits (GEMINI_RETRY_WAITS), as there is no other model to move to.
        attempts = len(GEMINI_RETRY_WAITS) + 1 if gemini else TRANSCRIPTION_ATTEMPTS_PER_MODEL
        while models:
            model = models[0]
            name = "Gemini" if gemini else TRANSCRIPTION_MODEL_NAMES.get(model, "transcription model")
            for attempt in range(attempts):
                try:
                    response = await self._request_through_drops(path, language, keyterms, model, costs, retry_reply_lost=not gemini)
                    # A 200 response can be billed even if its words are unusable.
                    # Include that cost before parsing or trying another model.
                    charge = self._response_cost(response, duration, model)
                    costs.estimated_cost_usd += charge.estimated_cost_usd
                    costs.cost_incomplete = costs.cost_incomplete or charge.cost_incomplete
                    costs.audio_duration_seconds += charge.audio_duration_seconds
                    seen = costs.model.split(" + ") if costs.model else []
                    if model not in seen:
                        costs.model = " + ".join([*seen, model])
                    return self._parse_openrouter_response(response, duration, model)
                except TranscriptionError as error:
                    # The connection stayed down through every retry: another model wouldn't be reached either.
                    if _connection_lost(error):
                        raise
                    transient = error.reason in {"rate_limit", "network"}
                    recoverable = transient or error.reason in {
                        "bad_request", "unavailable", "missing_word_timestamps", "invalid_response",
                    }
                    if not recoverable:
                        raise
                    logger.warning("Transcription attempt failed: model=%s, reason=%s, status=%s, attempt=%d",
                                   model, error.reason, getattr(error, "status_code", None), attempt + 1)
                    if gemini:
                        wait = GEMINI_RETRY_WAITS[min(attempt, len(GEMINI_RETRY_WAITS) - 1)]
                        delay = max(wait + random.uniform(0, wait / 10), getattr(error, "retry_after_seconds", None) or 0)
                        longest = max(GEMINI_RETRY_WAITS) * 1.1
                    else:
                        delay = max(2.0 + random.uniform(0, 0.5), getattr(error, "retry_after_seconds", None) or 0)
                        longest = MAX_TRANSCRIPTION_RETRY_WAIT
                    # A lost reply may have been billed, so other sources don't send it a third time. A
                    # Gemini part costs about a cent and a long run has nowhere else to go, and Google
                    # closing a slow request looks exactly like this, so Gemini keeps its waits.
                    charged_twice = getattr(error, "reply_lost", False) and not gemini
                    if transient and not charged_twice and attempt + 1 < attempts and delay <= longest:
                        self._progress(f"{name} is temporarily busy. Retrying in {math.ceil(delay)} seconds...")
                        await asyncio.sleep(delay)
                        continue
                    if len(models) == 1:
                        raise
                    models.pop(0)
                    next_name = TRANSCRIPTION_MODEL_NAMES.get(models[0], "another transcription model")
                    self._progress(f"Trying {next_name} for transcription...")
                    logger.info("Switching transcription model: %s -> %s", model, models[0])
                    break
        raise TranscriptionError("No transcription model available")

    async def _request_through_drops(self, path: str, language: Optional[str], keyterms: Optional[list[str]],
                                     model: str, costs: TranscriptionApiCosts, retry_reply_lost: bool = True) -> dict:
        """One chunk's request, retried on the same model while the connection is down.

        A dropped connection (offline, Wi-Fi roaming, a VPN reconnecting) never reached the
        provider, so it is retried for about two minutes and never moves the run to another model.
        """
        replies_lost = 0
        for wait in (*CONNECTION_RETRY_WAITS, None):
            costs.attempts += 1
            try:
                return await self._request_transcript(path, language, keyterms, model)
            except TranscriptionProviderError as error:
                # One lost reply is tried again here; a second goes the usual way (BUG-029).
                # Gemini already retries lost replies in the outer loop (BUG-037).
                reply_lost = getattr(error, "reply_lost", False)
                replies_lost += reply_lost
                if wait is None or not (_connection_lost(error) or (retry_reply_lost and reply_lost and replies_lost == 1)):
                    raise
                logger.warning("Transcription connection lost: model=%s, retrying in %ss", model, wait)
                self._progress(f"The connection dropped. Retrying in {math.ceil(wait)} seconds...")
                await asyncio.sleep(wait)
        raise TranscriptionProviderError("network")

    @staticmethod
    def _response_cost(response: dict, duration: float, model: str) -> TranscriptionApiCosts:
        usage = response.get("usage") if isinstance(response.get("usage"), dict) else {}
        billed = usage.get("seconds")
        if not _nonnegative_number(billed):
            billed = duration
        cost = usage.get("cost")
        incomplete = False
        if not _nonnegative_number(cost):
            incomplete = model not in (TRANSCRIPTION_MODEL, BUDGET_TRANSCRIPTION_MODEL, BUDGET_FALLBACK_MODEL)
            cost = 0.0 if incomplete else _estimate_transcription_cost(billed, model)
        return TranscriptionApiCosts(model=model, audio_duration_seconds=billed, estimated_cost_usd=cost, cost_incomplete=incomplete)

    @staticmethod
    def _audio_duration(path: str) -> float:
        try:
            result = run_media(
                ["ffprobe", "-v", "error", *WAV_INPUT_OPTIONS,
                 "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", "-i", path],
                timeout=10, check=True,
            )
            duration = float(result.stdout)
            # Up to the 10-hour source cap (config.max_video_duration_seconds), with a second's rounding.
            if not math.isfinite(duration) or not 0 < duration <= 10 * 3600 + 1:
                raise ValueError()
            return duration
        except (OSError, ValueError, subprocess.SubprocessError):
            raise TranscriptionError("Could not determine audio duration", reason="audio_duration_unknown") from None

    @staticmethod
    def _extract_chunk(source: str, destination: str, start: float, duration: float) -> None:
        try:
            run_media(
                ["ffmpeg", "-v", "error", "-nostdin", "-y", *WAV_INPUT_OPTIONS,
                 "-ss", str(start), "-i", source, "-t", str(duration), "-vn",
                 "-c:a", "pcm_s16le", "-ar", "16000", "-ac", "1", destination],
                timeout=120, check=True,
            )
        except (OSError, subprocess.SubprocessError):
            raise TranscriptionError("Could not prepare audio for transcription", reason="audio_chunk_failed") from None

    def _is_local(self) -> bool:
        return getattr(getattr(self, "settings", None), "transcription_source", "cloud") == "local"

    def _uses_endpoint(self) -> bool:
        return getattr(getattr(self, "settings", None), "transcription_source", "cloud") == "endpoint"

    def _uses_gemini(self) -> bool:
        return getattr(getattr(self, "settings", None), "transcription_source", "cloud") == "gemini"

    async def _request_gemini_transcript(self, audio_path: str, language: Optional[str], keyterms: Optional[list[str]], model: str) -> dict:
        """One chunk through Gemini's Interactions API: the WAV inline, asking for word times.

        Google's docs disagree on whether a custom vocabulary works with word timestamps, and speakers
        with word timestamps are documented only up to 15 minutes. If Gemini refuses a request, it is
        sent again without the vocabulary, then without speakers, and the rest of the run sends
        what worked.
        """
        key = getattr(self.settings, "gemini_api_key", None) or ""
        if not key:
            raise TranscriptionProviderError("auth")
        if os.path.getsize(audio_path) > MAX_TRANSCRIPTION_AUDIO_BYTES:
            raise TranscriptionError("Transcription audio chunk is too large", reason="audio_chunk_too_large")
        audio = base64.b64encode(await asyncio.to_thread(Path(audio_path).read_bytes)).decode("ascii")
        try:
            with wave.open(audio_path, "rb") as wav:
                seconds = wav.getnframes() / float(wav.getframerate() or 16000)
        except (OSError, EOFError, wave.Error):
            seconds = GEMINI_CHUNK_SECONDS + 2
        # Google's estimate: about 25 tokens a second of audio in, about 175 a minute of text out.
        estimate = int(seconds * 25 + seconds / 60 * 175) + 50
        while True:
            vocabulary = [] if getattr(self, "_gemini_vocabulary_refused", False) else normalize_keyterms(keyterms)
            diarize = bool(getattr(self.settings, "transcription_diarize", False)) and not getattr(self, "_gemini_speakers_refused", False)
            try:
                reply = await self._post_gemini(gemini_transcription_body(audio, model, language, vocabulary, words=True, diarize=diarize), key, estimate)
                break
            except TranscriptionProviderError as error:
                if error.reason != "bad_request" or not (vocabulary or diarize):
                    raise
                if vocabulary:
                    logger.warning("Gemini refused the request with a custom vocabulary; sending it again without one")
                    self._gemini_vocabulary_refused = True
                else:
                    logger.warning("Gemini refused the request with speakers; sending it again without them")
                    self._gemini_speakers_refused = True
                # The fallback request is a request too: it is counted like the first.
        result = gemini_reply_words(reply)
        if result["words"]:
            # As for your endpoint: times clamped to the chunk and made monotonic, so one odd word
            # doesn't fail the job or make captions overlap. Speakers are kept.
            from clip_engine.services.local_whisper import normalize_words
            try:
                with wave.open(audio_path, "rb") as wav:
                    duration = wav.getnframes() / float(wav.getframerate() or 16000)
            except (OSError, EOFError, wave.Error):
                duration = None
            if duration:
                result["words"] = normalize_words(result["words"], duration)
        return result

    def _gemini_pacer(self):
        """The person's own Gemini transcription limits, counted in the file every process shares."""
        pacer = getattr(self, "_pacer", None)
        if pacer is None:
            from clip_engine.services.gemini_limits import GeminiPacer, UsageLedger
            settings = getattr(self, "settings", None)
            pacer = GeminiPacer("transcribe", getattr(settings, "gemini_transcription_rpm", 0), getattr(settings, "gemini_transcription_tpm", 0),
                                getattr(settings, "gemini_transcription_rpd", 0), UsageLedger(getattr(settings, "gemini_usage_log", "") or ""))
            self._pacer = pacer
        return pacer

    async def _post_gemini(self, body: dict, key: str, estimate: int = 0) -> object:
        from clip_engine.services.gemini_limits import DailyLimitReached
        pacer = self._gemini_pacer()
        try:
            sent = await pacer.acquire(estimate)
        except DailyLimitReached:
            raise TranscriptionProviderError("daily_limit") from None
        reply = await self._send_gemini(body, key)
        usage = reply.get("usage") if isinstance(reply, dict) and isinstance(reply.get("usage"), dict) else {}
        await pacer.correct(sent, estimate, usage.get("total_input_tokens", usage.get("input_tokens")))
        return reply

    async def _send_gemini(self, body: dict, key: str) -> object:
        import httpx
        try:
            # An own transport: direct, never a system proxy the network guard would refuse (BUG-003).
            async with httpx.AsyncClient(transport=httpx.AsyncHTTPTransport(), timeout=httpx.Timeout(GEMINI_READ_TIMEOUT_SECONDS, connect=15.0),
                                         follow_redirects=False) as client:
                async with client.stream(
                    "POST", GEMINI_INTERACTIONS_URL, json=body,
                    headers={"x-goog-api-key": key, "Accept-Encoding": "identity"},
                ) as response:
                    # A failed reply is judged by its status (and code, when readable), whatever its encoding.
                    if response.status_code == 200 and response.headers.get("content-encoding", "identity").lower() != "identity":
                        raise TranscriptionProviderError("invalid_response", response.status_code)
                    limit = MAX_TRANSCRIPTION_RESPONSE_BYTES if response.status_code == 200 else MAX_GEMINI_ERROR_BYTES
                    raw = bytearray()
                    async for chunk in response.aiter_raw():
                        if len(chunk) > limit - len(raw):
                            if response.status_code != 200:
                                break
                            raise TranscriptionProviderError("response_too_large", response.status_code)
                        raw.extend(chunk)
                    if response.status_code != 200:
                        # Only the snake_case code is read; Google's message text is never kept or shown.
                        code = None
                        try:
                            error = json.loads(raw).get("error")
                            code = error.get("code") if isinstance(error, dict) else None
                        except (ValueError, AttributeError, RecursionError):
                            pass
                        raise _gemini_failure(response.status_code, code)
                    return json.loads(raw)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.WriteError, httpx.WriteTimeout):
            raise _dropped_connection() from None
        except (httpx.ReadError, httpx.RemoteProtocolError):
            raise _lost_reply() from None
        except (httpx.TimeoutException, httpx.NetworkError):
            raise TranscriptionProviderError("network") from None
        except (ValueError, RecursionError):
            raise TranscriptionProviderError("invalid_response") from None
        except httpx.HTTPError:
            raise TranscriptionProviderError("network") from None

    async def _request_endpoint_transcript(self, audio_path: str, language: Optional[str], keyterms: Optional[list[str]], model: str) -> dict:
        """One chunk from the person's own OpenAI-compatible service: a file upload asking for word timestamps.

        The reply is returned in the shape the OpenRouter parser reads, with words gathered from the
        segments when a server only puts them there.
        """
        import httpx
        url = endpoint_transcription_url(getattr(self.settings, "transcription_endpoint_url", ""))
        if not url:
            raise TranscriptionError("Transcription endpoint URL is not configured", reason="endpoint_missing")
        if os.path.getsize(audio_path) > MAX_TRANSCRIPTION_AUDIO_BYTES:
            raise TranscriptionError("Transcription audio chunk is too large", reason="audio_chunk_too_large")
        audio = await asyncio.to_thread(Path(audio_path).read_bytes)
        data: dict = {"model": model, "response_format": "verbose_json", "timestamp_granularities[]": ["word", "segment"]}
        if language and language != "auto":
            data["language"] = language
        # Imported here so cloud-only runs never load the local Whisper module.
        from clip_engine.services.local_whisper import normalize_words, vocabulary_prompt, without_invented
        # Whisper reads a prompt as earlier speech, which nudges spelling toward these words; kept short,
        # as some services refuse a long prompt.
        prompt = vocabulary_prompt(normalize_keyterms(keyterms))
        if prompt:
            data["prompt"] = prompt
        headers = {"Accept-Encoding": "identity"}
        key = getattr(self.settings, "transcription_endpoint_api_key", None)
        if key:
            headers["Authorization"] = f"Bearer {key}"
        try:
            # An own transport: direct, never a system proxy the network guard would refuse (BUG-003).
            async with httpx.AsyncClient(transport=httpx.AsyncHTTPTransport(), timeout=httpx.Timeout(ENDPOINT_READ_TIMEOUT_SECONDS, connect=15.0),
                                         follow_redirects=False) as client:
                async with client.stream(
                    "POST", url, data=data, files={"file": (os.path.basename(audio_path), audio, "audio/wav")}, headers=headers,
                ) as response:
                    if response.status_code != 200:
                        raise _provider_failure(response.status_code, response.headers.get("Retry-After"))
                    if response.headers.get("content-encoding", "identity").lower() != "identity":
                        raise TranscriptionProviderError("invalid_response", response.status_code)
                    body = bytearray()
                    async for chunk in response.aiter_raw():
                        if len(chunk) > MAX_TRANSCRIPTION_RESPONSE_BYTES - len(body):
                            raise TranscriptionProviderError("response_too_large", response.status_code)
                        body.extend(chunk)
                    result = json.loads(body)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.WriteError, httpx.WriteTimeout):
            raise _dropped_connection() from None
        except (httpx.ReadError, httpx.RemoteProtocolError):
            raise _lost_reply() from None
        except (httpx.TimeoutException, httpx.NetworkError):
            raise TranscriptionProviderError("network") from None
        except (ValueError, RecursionError):
            raise TranscriptionProviderError("invalid_response") from None
        except httpx.HTTPError:
            raise TranscriptionProviderError("network") from None
        if not isinstance(result, dict):
            raise TranscriptionProviderError("invalid_response")
        # Lines Whisper made up over quiet audio go before anything asks whether text came without word times (BUG-280).
        result = without_invented(result, prompt)
        words = result.get("words")
        if not words and isinstance(result.get("segments"), list):
            words = [word for segment in result["segments"] if isinstance(segment, dict)
                     for word in (segment.get("words") or []) if isinstance(word, dict)]
        if isinstance(words, list) and words:
            # As for a Local Whisper server: blank words dropped, times clamped to the chunk and made
            # monotonic, so one odd word doesn't fail the job or make captions flash and overlap.
            try:
                with wave.open(audio_path, "rb") as wav:
                    duration = wav.getnframes() / float(wav.getframerate() or 16000)
            except (OSError, EOFError, wave.Error):
                duration = None
            if duration:
                words = normalize_words(words, duration)
        result["words"] = words if isinstance(words, list) else []
        return result

    async def _request_local_transcript(self, audio_path: str, language: Optional[str], keyterms: Optional[list[str]], model: str) -> dict:
        """Transcribe one chunk with Whisper on this computer, at no cost."""
        # Imported here so cloud-only runs never load the local Whisper module.
        from clip_engine.services import local_whisper

        try:
            result = await local_whisper.transcribe(
                self.settings, audio_path, language, keyterms, model, progress=self._progress)
        except local_whisper.LocalWhisperError as error:
            raise TranscriptionError(str(error), reason=error.reason) from None
        # The local result has no billing data; say so explicitly so cost
        # accounting reports a known zero instead of an incomplete estimate.
        result["usage"] = {"seconds": await asyncio.to_thread(self._audio_duration, audio_path), "cost": 0.0}
        return result

    async def _request_transcript(self, audio_path: str, language: Optional[str], keyterms: Optional[list[str]], model: Optional[str] = None) -> dict:
        if self._is_local():
            model = model or self.settings.local_whisper_model or "small"
            with model_request(model) as call:
                result = await self._request_local_transcript(audio_path, language, keyterms, model)
                call.update(success=True, input_tokens=None, output_tokens=None, cost_usd=0.0)
                return result
        model = model or getattr(getattr(self, "settings", None), "transcription_model", TRANSCRIPTION_MODEL)
        with model_request(model) as call:
            if self._uses_endpoint():
                result = await self._request_endpoint_transcript(audio_path, language, keyterms, model)
            elif self._uses_gemini():
                result = await self._request_gemini_transcript(audio_path, language, keyterms, model)
            else:
                result = await self._request_transcript_body(audio_path, language, keyterms, model)
            usage = result.get('usage') if isinstance(result.get('usage'), dict) else {}
            call.update(success=True, input_tokens=usage.get('prompt_tokens'),
                        output_tokens=usage.get('completion_tokens'), cost_usd=usage.get('cost'))
            return result

    async def _request_transcript_body(self, audio_path: str, language: Optional[str], keyterms: Optional[list[str]], model: Optional[str] = None) -> dict:
        import httpx
        if os.path.getsize(audio_path) > MAX_TRANSCRIPTION_AUDIO_BYTES:
            raise TranscriptionError("Transcription audio chunk is too large", reason="audio_chunk_too_large")
        audio = await asyncio.to_thread(Path(audio_path).read_bytes)
        model = model or getattr(getattr(self, "settings", None), "transcription_model", TRANSCRIPTION_MODEL)
        payload = {
            "model": model,
            "input_audio": {"data": base64.b64encode(audio).decode("ascii"), "format": Path(audio_path).suffix.lstrip(".").lower()},
            "response_format": "verbose_json", "timestamp_granularities": ["segment", "word"],
        }
        phrases = normalize_keyterms(keyterms)
        prompt = None
        if model == TRANSCRIPTION_MODEL:
            azure: dict = {"diarization": {"enabled": self.settings.transcription_diarize}}
            if phrases:
                azure["phraseList"] = {"phrases": phrases}
            payload["provider"] = {"options": {"azure": azure}}
        elif phrases and model in (BUDGET_TRANSCRIPTION_MODEL, BUDGET_FALLBACK_MODEL, "openai/whisper-1"):
            # Groq accepts a prompt hint for Whisper. Other providers may
            # ignore this option; word timings remain required either way.
            prompt = "Expected vocabulary: " + ", ".join(phrases)
            payload["provider"] = {"options": {"groq": {"prompt": prompt}}}
        if language and language != "auto":
            payload["language"] = language
        try:
            # An own transport: direct, never a system proxy the network guard would refuse (BUG-003).
            async with httpx.AsyncClient(transport=httpx.AsyncHTTPTransport(), timeout=httpx.Timeout(90.0, connect=15.0), follow_redirects=False) as client:
                async with client.stream(
                    "POST", "https://openrouter.ai/api/v1/audio/transcriptions",
                    headers={"Authorization": f"Bearer {self.settings.openrouter_api_key}", "Accept-Encoding": "identity"}, json=payload,
                ) as response:
                    if response.status_code != 200:
                        raise _provider_failure(response.status_code, response.headers.get("Retry-After"))
                    if response.headers.get("content-encoding", "identity").lower() != "identity":
                        raise TranscriptionProviderError("invalid_response", response.status_code)
                    body = bytearray()
                    async for chunk in response.aiter_raw():
                        if len(chunk) > MAX_TRANSCRIPTION_RESPONSE_BYTES - len(body):
                            raise TranscriptionProviderError("response_too_large", response.status_code)
                        body.extend(chunk)
                    result = json.loads(body)
                    if not isinstance(result, dict):
                        raise TranscriptionProviderError("invalid_response", response.status_code)
                    if result.get("error"):
                        # Some upstream failures arrive in a successful HTTP envelope.
                        error = result["error"]
                        code = error.get("code") if isinstance(error, dict) else None
                        if type(code) is int and 400 <= code <= 599:
                            raise _provider_failure(code, response.headers.get("Retry-After"))
                        raise TranscriptionProviderError("invalid_response", response.status_code)
                    if "whisper" in model.lower():
                        # Imported here so runs without Whisper never load the local module.
                        from clip_engine.services.local_whisper import without_invented
                        return without_invented(result, prompt)
                    return result
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.WriteError, httpx.WriteTimeout):
            raise _dropped_connection() from None
        except (httpx.ReadError, httpx.RemoteProtocolError):
            raise _lost_reply() from None
        except (httpx.TimeoutException, httpx.NetworkError):
            raise TranscriptionProviderError("network") from None
        except (ValueError, RecursionError):
            raise TranscriptionProviderError("invalid_response") from None
        except httpx.HTTPError:
            raise TranscriptionProviderError("network") from None

    def _parse_openrouter_response(self, response: dict, audio_duration: float, model: Optional[str] = None) -> TranscriptionResult:
        """Parse provider word timings without inventing timestamps."""
        model = model or getattr(getattr(self, "settings", None), "transcription_model", TRANSCRIPTION_MODEL)
        text = response.get("text")
        if not isinstance(text, str):
            raise TranscriptionProviderError("invalid_response")
        raw_words = response.get("words") or []
        if not isinstance(raw_words, list) or (text.strip() and not raw_words):
            raise TranscriptionError("Transcription response did not include word timestamps", reason="missing_word_timestamps")
        raw_words = _usable_words(raw_words, audio_duration, model)
        if text.strip() and not raw_words:
            raise TranscriptionError("Transcription response did not include word timestamps", reason="missing_word_timestamps")
        segments: list[TranscriptSegment] = []
        words: list[TranscriptWord] = []
        speaker = None

        def flush() -> None:
            if words:
                segments.append(TranscriptSegment(words[0].start_time_ms, words[-1].end_time_ms,
                                                  " ".join(word.word for word in words), speaker, list(words)))
                words.clear()

        for raw in raw_words:
            # One line per word: caption and SRT writers treat line breaks as structure.
            word = " ".join(raw["word"].split())
            start, end = raw["start"], raw["end"]
            label = _format_speaker_label(raw.get("speaker"))
            if words and (label != speaker or start * 1000 - words[-1].end_time_ms > 2000):
                flush()
            speaker = label
            words.append(TranscriptWord(word, round(start * 1000), round(end * 1000)))
            if word[-1] in SENTENCE_END_PUNCTUATION:
                flush()
        flush()
        return TranscriptionResult(
            segments=segments, full_text=text.strip(),
            language=response.get("language") if isinstance(response.get("language"), str) else None,
            language_probability=_probability(response.get("language_probability")),
            duration_seconds=audio_duration,
            model=model,
            api_costs=self._response_cost(response, audio_duration, model),
        )


def _usable_words(raw_words: list, audio_duration: float, model: str) -> list[dict]:
    """The words of a reply that has the right shape, with single odd ones put right (BUG-222).

    One blank word, or one that ends seconds after the sound, used to refuse a whole
    paid part. A reply of another shape, or one whose times belong to other sound, is
    still refused.
    """
    words = []
    outside = 0
    for raw in raw_words:
        if not isinstance(raw, dict) or not isinstance(raw.get("word"), str) \
                or not _nonnegative_number(raw.get("start")) or not _nonnegative_number(raw.get("end")):
            raise TranscriptionProviderError("invalid_response")
        if not raw["word"].strip():
            continue
        if raw["start"] >= audio_duration + 1:
            outside += 1
            continue
        words.append(raw)
    if outside > max(2, len(raw_words) // 20):
        raise TranscriptionProviderError("invalid_response")
    if "whisper" in model.lower():
        # Imported here so runs without Whisper never load the local module.
        from clip_engine.services.local_whisper import normalize_words
        return normalize_words(words, audio_duration)
    # Two speakers may talk at once in MAI's reply, so its times stay as they are.
    if any(raw["end"] < raw["start"] for raw in words):
        raise TranscriptionProviderError("invalid_response")
    return [raw if raw["end"] <= audio_duration + 1 else {**raw, "end": max(raw["start"], audio_duration)} for raw in words]


def _probability(value: object) -> Optional[float]:
    return float(value) if type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 1 else None


def _nonnegative_number(value: object) -> bool:
    return type(value) in (int, float) and math.isfinite(value) and value >= 0



class TranscriptionError(Exception):
    """Exception raised when transcription fails."""

    def __init__(self, message: str, *, reason: str = "unknown"):
        self.reason = reason
        super().__init__(message)


class NoAudioTrackError(TranscriptionError):
    """FFprobe confirmed that the source has no audio stream."""


class TranscriptionProviderError(TranscriptionError):
    """A safe classification of an OpenRouter transcription failure, without response details."""

    def __init__(self, reason: str, status_code: int | None = None, retry_after_seconds: float | None = None):
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds
        super().__init__(reason, reason=reason)


def _dropped_connection() -> "TranscriptionProviderError":
    """No connection, or it broke while the audio was sent: the provider never got the request."""
    error = TranscriptionProviderError("network")
    error.connection_lost = True
    return error


def _lost_reply() -> "TranscriptionProviderError":
    """The connection broke after the audio was sent, while waiting for the answer (BUG-029).

    The provider may have charged for it, so it is retried on the same model only once: if the
    connection then turns out to be down, the dropped-connection waits take over without a model switch.
    """
    error = TranscriptionProviderError("network")
    error.reply_lost = True
    return error


def _connection_lost(error: Exception) -> bool:
    """A dropped connection, as opposed to a provider's error status or a server that is slow to answer."""
    return isinstance(error, TranscriptionProviderError) and getattr(error, "connection_lost", False)


def _retry_after_seconds(value: str | None) -> float | None:
    if not value:
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            when = parsedate_to_datetime(value)
            if when.tzinfo is None:
                when = when.replace(tzinfo=timezone.utc)
            seconds = (when - datetime.now(timezone.utc)).total_seconds()
        except (ValueError, TypeError, OverflowError):
            return None
    return max(0.0, seconds) if math.isfinite(seconds) else None


def _provider_failure(status: int, retry_after: str | None = None) -> TranscriptionProviderError:
    if status in (401, 403):
        reason = "auth"
    elif status == 402:
        reason = "quota"
    elif status == 429:
        reason = "rate_limit"
    elif status in (408, 425) or status >= 500:
        reason = "network"
    elif status in (400, 422):
        reason = "bad_request"
    elif status == 404:
        reason = "unavailable"
    elif status == 413:
        # A server (often a proxy in front of a self-hosted one) refused the upload's size.
        reason = "too_large"
    else:
        reason = "rejected"
    return TranscriptionProviderError(reason, status, _retry_after_seconds(retry_after))


# A saved transcript is read back from the output folder, so it is bounded and checked
# like any other untrusted file before the planner sees it.
MAX_SAVED_TRANSCRIPT_BYTES = 64 * 1024 * 1024
MAX_SAVED_SEGMENTS = 200_000
MAX_SAVED_WORDS_PER_SEGMENT = 20_000
MAX_SAVED_TEXT_CHARS = 100_000
# Range ends are stored as given; allow for float noise when comparing them.
RANGE_TOLERANCE_SECONDS = 0.01
# A re-exported or re-uploaded video at the same path or link usually changes length.
SOURCE_DURATION_TOLERANCE_SECONDS = 1.0


class SavedTranscriptError(TranscriptionError):
    """The transcript an earlier run saved cannot be used for this run."""

    def __init__(self, message: str):
        super().__init__(message, reason="saved_transcript_unusable")


def _saved_ms(value: object) -> int:
    if type(value) is not int or value < 0:
        raise SavedTranscriptError("Saved transcript has an invalid time")
    return value


def _saved_text(value: object, limit: int = MAX_SAVED_TEXT_CHARS) -> str:
    if not isinstance(value, str) or len(value) > limit:
        raise SavedTranscriptError("Saved transcript has invalid text")
    return value


def _with_lengths(segments: list[TranscriptSegment]) -> list[TranscriptSegment]:
    """Transcripts saved before BUG-222 was fixed hold words without a length: those with
    one start share the time their group was given, as local_whisper.normalize_words does.
    A group can go on in the next line, so all lines are looked at together."""
    words = [word for segment in segments for word in segment.words]
    if all(word.end_time_ms > word.start_time_ms for word in words):
        return segments
    index = 0
    while index < len(words):
        start, after = words[index].start_time_ms, index + 1
        while after < len(words) and words[after].start_time_ms == start:
            after += 1
        group = words[index:after]
        index = after
        if all(word.end_time_ms > start for word in group):
            continue
        end = max(max(word.end_time_ms for word in group), start + 40 * len(group))
        if after < len(words) and words[after].start_time_ms > start:
            end = max(min(end, words[after].start_time_ms), start + len(group))
        for position, word in enumerate(group):
            word.start_time_ms = start + (end - start) * position // len(group)
            word.end_time_ms = start + (end - start) * (position + 1) // len(group)
    for segment in segments:
        if segment.words:
            segment.start_time_ms = segment.words[0].start_time_ms
            segment.end_time_ms = max(word.end_time_ms for word in segment.words)
    return segments


def _saved_segment(raw: object) -> TranscriptSegment:
    if not isinstance(raw, dict):
        raise SavedTranscriptError("Saved transcript has an invalid segment")
    start, end = _saved_ms(raw.get("start_time_ms")), _saved_ms(raw.get("end_time_ms"))
    words = raw.get("words", [])
    events = raw.get("audio_events", [])
    speaker = raw.get("speaker_label")
    if end < start or not isinstance(words, list) or len(words) > MAX_SAVED_WORDS_PER_SEGMENT \
            or not isinstance(events, list) or len(events) > 100 \
            or (speaker is not None and (not isinstance(speaker, str) or len(speaker) > 64)):
        raise SavedTranscriptError("Saved transcript has an invalid segment")
    parsed_words = []
    for word in words:
        if not isinstance(word, dict):
            raise SavedTranscriptError("Saved transcript has an invalid word")
        word_start, word_end = _saved_ms(word.get("start_time_ms")), _saved_ms(word.get("end_time_ms"))
        if word_end < word_start:
            raise SavedTranscriptError("Saved transcript has an invalid word")
        parsed_words.append(TranscriptWord(_saved_text(word.get("word"), 1000), word_start, word_end))
    return TranscriptSegment(start, end, _saved_text(raw.get("text")), speaker,
                             parsed_words, [_saved_text(event, 200) for event in events])


def _covers(saved: object, wanted: tuple[Optional[float], Optional[float]], duration_seconds: float) -> bool:
    """Whether a saved source range includes the range this run needs. None is an open end."""
    if not isinstance(saved, list) or len(saved) != 2 \
            or any(value is not None and not _nonnegative_number(value) for value in saved):
        return False
    saved_start, saved_end = (saved[0] or 0.0), saved[1]
    wanted_start, wanted_end = (wanted[0] or 0.0), wanted[1]
    if saved_start > wanted_start + RANGE_TOLERANCE_SECONDS:
        return False
    if saved_end is None:
        return True
    return saved_end + RANGE_TOLERANCE_SECONDS >= (duration_seconds if wanted_end is None else wanted_end)


def _read_saved_transcript(path: str, duration_seconds: float) -> dict:
    """A saved transcript file, checked: a bounded regular file in the expected shape, for this video's length."""
    try:
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode):
            raise SavedTranscriptError("Saved transcript is not a regular file")
        if info.st_size > MAX_SAVED_TRANSCRIPT_BYTES:
            raise SavedTranscriptError("Saved transcript is too large")
        with open(path, "r", encoding="utf-8") as handle:
            data = json.loads(handle.read(MAX_SAVED_TRANSCRIPT_BYTES + 1))
    except SavedTranscriptError:
        raise
    except (OSError, ValueError, RecursionError):
        raise SavedTranscriptError("Saved transcript could not be read") from None
    if not isinstance(data, dict) or not isinstance(data.get("segments"), list) \
            or len(data["segments"]) > MAX_SAVED_SEGMENTS or data.get("status") not in ("available", "no_speech"):
        raise SavedTranscriptError("Saved transcript is not in the expected format")
    saved_duration = data.get("source_duration_seconds")
    if not _nonnegative_number(saved_duration) \
            or abs(saved_duration - duration_seconds) > SOURCE_DURATION_TOLERANCE_SECONDS:
        raise SavedTranscriptError("Saved transcript is for a different version of the video")
    return data


# What a run saves after each transcribed chunk, so a failed run can continue after it (BUG-029).
PARTIAL_TRANSCRIPT_NAME = "transcript.partial.json"


def is_partial_transcript(path: Optional[str]) -> bool:
    return bool(path) and os.path.basename(path) == PARTIAL_TRANSCRIPT_NAME


def load_partial_transcript(path: str, wanted_range: tuple[Optional[float], Optional[float]],
                            duration_seconds: float) -> tuple[list[TranscriptSegment], Optional[str], float, list[dict]]:
    """Read the transcript.partial.json a stopped run saved: the words up to where it stopped.

    It must be for a video of ``duration_seconds`` and start where this run's range
    starts. Returns its segments, its language, the source second transcription
    continues from and the words near there that the stopped run heard but left out
    (none in a file from an older version).
    """
    data = _read_saved_transcript(path, duration_seconds)
    until = data.get("partial_until_seconds")
    source_range = data.get("source_range")
    if not _nonnegative_number(until) or not isinstance(source_range, list) or len(source_range) != 2 \
            or (source_range[0] is not None and not _nonnegative_number(source_range[0])):
        raise SavedTranscriptError("Saved transcript is not in the expected format")
    saved_start, wanted_start = source_range[0] or 0.0, wanted_range[0] or 0.0
    wanted_end = duration_seconds if wanted_range[1] is None else wanted_range[1]
    # It may start earlier than this run needs (a full-source run before Jev was turned off), never later.
    if saved_start > wanted_start + RANGE_TOLERANCE_SECONDS or not wanted_start < until <= wanted_end + RANGE_TOLERANCE_SECONDS:
        raise SavedTranscriptError("Saved transcript covers a different part of the video")
    language = data.get("language")
    if language is not None and (not isinstance(language, str) or len(language) > 32):
        raise SavedTranscriptError("Saved transcript has an invalid language")
    # Every saved word was given to a finished chunk by its midpoint, so all of them belong before `until`;
    # a segment may still end a little after it. Only segments wholly before this run's range are left out.
    start_ms = round(wanted_start * 1000)
    segments = [segment for segment in _with_lengths([_saved_segment(raw) for raw in data["segments"]]) if segment.end_time_ms > start_ms]
    # Only a help at the cut: an odd entry is skipped, it never stops the run.
    raw = data.get("left_out")
    left_out = [{"word": word["word"][:200], "at": float(word["at"])} for word in (raw[:200] if isinstance(raw, list) else [])
                if isinstance(word, dict) and isinstance(word.get("word"), str) and _nonnegative_number(word.get("at"))]
    return split_long_lines(segments), language, float(until), left_out


def _midpoint(word: "TranscriptWord") -> float:
    return (word.start_time_ms + word.end_time_ms) / 2000


def join_after(prefix: list["TranscriptSegment"], continuation: list["TranscriptSegment"], until: float,
               left_out: Iterable[dict] = ()) -> list["TranscriptSegment"]:
    """A saved partial transcript followed by the rest, with every word once.

    The continuation's audio starts a little before ``until`` (transcribe() pads its window), so its
    words with a midpoint before ``until`` are already in the prefix and are dropped. The two requests time
    the words at the cut on their own, so near it each word is paired with the stopped run's copy, as between
    two chunks of one run (BUG-043, BUG-312): one that is saved already is dropped, and one that the stopped
    run heard and left out (``left_out``) is kept, on whichever side of the cut it is now.
    """
    joined = list(prefix)
    tail = [{"token": _word_token(word.word), "mid": _midpoint(word), "kept": True}
            for segment in prefix for word in segment.words if abs(_midpoint(word) - until) <= CUT_WINDOW_SECONDS]
    tail += [{"token": _word_token(word["word"]), "mid": word["at"], "kept": False} for word in left_out]
    matched: set[int] = set()

    def belongs(word: "TranscriptWord") -> bool:
        midpoint = _midpoint(word)
        if abs(midpoint - until) <= CUT_WINDOW_SECONDS:
            twin = _boundary_twin(tail, word.word, midpoint, matched)
            if twin is not None:
                matched.add(twin)
                return not tail[twin]["kept"]
        return midpoint >= until

    for segment in continuation:
        words = [word for word in segment.words if belongs(word)]
        if not words:
            continue
        if len(words) == len(segment.words):
            joined.append(segment)
        else:
            joined.append(TranscriptSegment(words[0].start_time_ms, words[-1].end_time_ms, " ".join(w.word for w in words),
                                            segment.speaker_label, words, list(segment.audio_events)))
    return joined


def load_saved_transcript(path: str, wanted_range: tuple[Optional[float], Optional[float]],
                          duration_seconds: float) -> tuple[TranscriptionResult, str, tuple[Optional[float], Optional[float]]]:
    """Read the transcript.json an earlier run of the same video saved.

    Returns the transcript, its status for ``wanted_range`` ("available", or
    "no_speech" when nothing was said there) and the range it covers. It must be
    for a video of ``duration_seconds`` and cover ``wanted_range`` (source
    seconds, None for an open end), the part this run would otherwise transcribe.
    """
    data = _read_saved_transcript(path, duration_seconds)
    if not _covers(data.get("source_range"), wanted_range, duration_seconds):
        raise SavedTranscriptError("Saved transcript covers a different part of the video")
    segments = split_long_lines(_with_lengths([_saved_segment(raw) for raw in data["segments"]]))
    language = data.get("language")
    if language is not None and (not isinstance(language, str) or len(language) > 32):
        raise SavedTranscriptError("Saved transcript has an invalid language")
    full_text = data.get("full_text", "")
    result = TranscriptionResult(
        segments=segments, full_text=_saved_text(full_text, MAX_SAVED_TRANSCRIPT_BYTES), language=language,
        provider="saved", model="saved",
    )
    # A full transcript reused for a quiet part of the video plans from frames, as a fresh run would.
    start_ms = round((wanted_range[0] or 0) * 1000)
    end_ms = math.inf if wanted_range[1] is None else round(wanted_range[1] * 1000)
    spoken = any(s.end_time_ms > start_ms and s.start_time_ms < end_ms for s in segments)
    status = "available" if spoken and data["status"] == "available" else "no_speech"
    return result, status, (data["source_range"][0], data["source_range"][1])
