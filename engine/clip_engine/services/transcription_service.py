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
from typing import Callable, Optional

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


# Sentence-ending punctuation marks
SENTENCE_END_PUNCTUATION = {'.', '!', '?', '。', '！', '？'}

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
    """MAI speaker indices are zero-based, including a valid speaker 0."""
    if type(speaker_id) is int and speaker_id >= 0:
        return f"S{speaker_id + 1}"
    if isinstance(speaker_id, str) and speaker_id.isdigit():
        return f"S{int(speaker_id) + 1}"
    return None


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
        Adjusted timestamp in milliseconds at sentence boundary,
        or original timestamp if no boundary found within max_extension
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
                # Exceeded max extension, return original
                logger.debug(
                    f"Sentence boundary: no boundary found within {max_extension_ms}ms of {timestamp_ms}ms, "
                    f"using original timestamp"
                )
                return timestamp_ms
            
            # Check if word ends with sentence punctuation
            word_stripped = word.rstrip()
            if word_stripped and word_stripped[-1] in SENTENCE_END_PUNCTUATION:
                logger.debug(
                    f"Sentence boundary: found end at {end_time}ms, "
                    f"extended from {timestamp_ms}ms by {end_time - timestamp_ms}ms"
                )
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


def last_sentence_end_between(
    segments: list[TranscriptSegment],
    earliest_ms: int,
    latest_ms: int,
) -> Optional[int]:
    """End time of the last sentence finishing inside [earliest_ms, latest_ms].

    Used to shorten an over-long clip to its last complete sentence instead
    of cutting it mid-sentence. Returns None when no sentence ends there.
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
    return last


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
                     "-show_entries", "stream=index", "-of", "csv=p=0", *MEDIA_INPUT_OPTIONS, video_path],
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
        if not local and not endpoint and not self.settings.openrouter_api_key:
            raise TranscriptionProviderError("auth")
        if translate_to_english:
            raise TranscriptionError("Audio translation is not supported", reason="translation_unsupported")
        duration = await asyncio.to_thread(self._audio_duration, audio_path)
        segments: list[TranscriptSegment] = []
        costs = TranscriptionApiCosts(provider="local" if local else "endpoint" if endpoint else "openrouter", model="")
        detected_language = None
        # Local Whisper only: the language every later chunk is told to use.
        locked_language = None
        if local:
            # Whisper runs on this computer: one configured model, no fallbacks.
            models = [self.settings.local_whisper_model or "small"]
            chosen = getattr(self.settings, "local_whisper_language", "auto")
            locked_language = None if chosen in (None, "", "auto") else chosen
        elif endpoint:
            # The person's own service: the one model they named, no OpenRouter fallbacks.
            models = [self.settings.transcription_model]
        else:
            primary = self.settings.transcription_model
            # Keep the recovered model for the rest of this run. Retrying an
            # unavailable model for each chunk causes repeated failures and costs.
            models = list(dict.fromkeys((primary, BUDGET_FALLBACK_MODEL, TRANSCRIPTION_MODEL, BUDGET_TRANSCRIPTION_MODEL)))
            if getattr(self.settings, "clipping_mode", "quality") == "advanced":
                models = [primary]
        chunk_count = max(1, math.ceil(duration / TRANSCRIPTION_CHUNK_SECONDS))
        # The previous chunk's words near the cut this chunk starts at, to reconcile the overlap (BUG-043).
        tail: list[dict] = []
        with tempfile.TemporaryDirectory(prefix="clip-transcribe-", dir=os.path.dirname(audio_path)) as work:
            for index in range(chunk_count):
                core_start = index * TRANSCRIPTION_CHUNK_SECONDS
                core_end = min(duration, core_start + TRANSCRIPTION_CHUNK_SECONDS)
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
                    # The person's own service failed: its messages name it, never OpenRouter.
                    if endpoint:
                        error.endpoint = True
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
                        saved(list(segments), locked_language or detected_language, timeline_offset_seconds + core_end)
                    except Exception:
                        logger.warning("Could not save the transcript so far", exc_info=True)
        costs.estimated_cost_usd = round(costs.estimated_cost_usd, 8)
        return TranscriptionResult(
            segments=segments, full_text=" ".join(segment.text for segment in segments),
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
        while models:
            model = models[0]
            name = TRANSCRIPTION_MODEL_NAMES.get(model, "transcription model")
            for attempt in range(TRANSCRIPTION_ATTEMPTS_PER_MODEL):
                try:
                    response = await self._request_through_drops(path, language, keyterms, model, costs)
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
                    delay = max(2.0 + random.uniform(0, 0.5), getattr(error, "retry_after_seconds", None) or 0)
                    charged_twice = getattr(error, "reply_lost", False)
                    if transient and not charged_twice and attempt + 1 < TRANSCRIPTION_ATTEMPTS_PER_MODEL and delay <= MAX_TRANSCRIPTION_RETRY_WAIT:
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
                                     model: str, costs: TranscriptionApiCosts) -> dict:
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
                reply_lost = getattr(error, "reply_lost", False)
                replies_lost += reply_lost
                if wait is None or not (_connection_lost(error) or (reply_lost and replies_lost == 1)):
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
                 "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
                timeout=10, check=True,
            )
            duration = float(result.stdout)
            if not math.isfinite(duration) or not 0 < duration <= 6 * 3600 + 1:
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
        from clip_engine.services.local_whisper import normalize_words, vocabulary_prompt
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
        if model == TRANSCRIPTION_MODEL:
            azure: dict = {"diarization": {"enabled": self.settings.transcription_diarize}}
            if phrases:
                azure["phraseList"] = {"phrases": phrases}
            payload["provider"] = {"options": {"azure": azure}}
        elif phrases and model in (BUDGET_TRANSCRIPTION_MODEL, BUDGET_FALLBACK_MODEL, "openai/whisper-1"):
            # Groq accepts a prompt hint for Whisper. Other providers may
            # ignore this option; word timings remain required either way.
            payload["provider"] = {"options": {"groq": {"prompt": "Expected vocabulary: " + ", ".join(phrases)}}}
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
        segments: list[TranscriptSegment] = []
        words: list[TranscriptWord] = []
        speaker = None

        def flush() -> None:
            if words:
                segments.append(TranscriptSegment(words[0].start_time_ms, words[-1].end_time_ms,
                                                  " ".join(word.word for word in words), speaker, list(words)))
                words.clear()

        for raw in raw_words:
            if not isinstance(raw, dict) or not isinstance(raw.get("word"), str):
                raise TranscriptionProviderError("invalid_response")
            # One line per word: caption and SRT writers treat line breaks as structure.
            word = " ".join(raw["word"].split())
            start, end = raw.get("start"), raw.get("end")
            if (not word or not _nonnegative_number(start) or not _nonnegative_number(end)
                    or end < start or end > audio_duration + 1):
                raise TranscriptionProviderError("invalid_response")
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
                            duration_seconds: float) -> tuple[list[TranscriptSegment], Optional[str], float]:
    """Read the transcript.partial.json a stopped run saved: the words up to where it stopped.

    It must be for a video of ``duration_seconds`` and start where this run's range
    starts. Returns its segments, its language and the source second transcription
    continues from.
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
    segments = [segment for segment in (_saved_segment(raw) for raw in data["segments"]) if segment.end_time_ms > start_ms]
    return segments, language, float(until)


def join_after(prefix: list["TranscriptSegment"], continuation: list["TranscriptSegment"], until: float) -> list["TranscriptSegment"]:
    """A saved partial transcript followed by the rest, without words twice.

    The continuation's audio starts a little before ``until`` (transcribe() pads its window), so its
    words with a midpoint before ``until`` are already in the prefix and are dropped.
    """
    limit_ms = until * 1000
    joined = list(prefix)
    for segment in continuation:
        words = [word for word in segment.words if (word.start_time_ms + word.end_time_ms) / 2 >= limit_ms]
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
    segments = [_saved_segment(raw) for raw in data["segments"]]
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
