"""Where Twitch chat reacted, from a TwitchDownloader chat file.

The chat check runs after clips are selected and before rendering, only when a
chat file was given. It finds the moments chat went wild, matches them with the
selected clips and protects each matched moment from pacing cuts. It never
removes, rescores or reorders a clip.
"""

import gzip
import json
import logging
import math
import os
import re
import statistics
import zlib
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Iterator, Optional

logger = logging.getLogger(__name__)

MAX_FILE_BYTES = 2 * 1024 ** 3
# A gzip file can expand far past its size on disk.
MAX_TEXT_CHARS = 4 * 1024 ** 3
MAX_COMMENTS = 5_000_000
READ_CHARS = 1 << 20
# One chat message is a few kilobytes at most; more undecodable text is a damaged file.
MAX_COMMENT_CHARS = 256 * 1024

BIN_SECONDS = 5
WINDOW_BINS = 3
# Enough messages per bin to label a reaction, without keeping a huge chat in memory.
MAX_BIN_MESSAGES = 60
# The "normal" chat level is the median of the previous five minutes.
BASELINE_BINS = 60
MIN_BASELINE_BINS = 12
MIN_PEOPLE = 8
# In a big chat the number of different people rarely doubles, even when chat goes wild.
MIN_RISE = 1.5
MIN_Z = 4.0
# Stream start greetings and end goodbyes are not moments.
EDGE_SECONDS = 120
MIN_SPIKE_GAP_SECONDS = 90
# About one reaction per four minutes of stream, so long streams keep theirs and,
# after covered and chat-only reactions are set aside, 10 to 15 remain to check.
MIN_SPIKES, MAX_SPIKES, SECONDS_PER_SPIKE = 30, 90, 240
# Chat reacts a few seconds after something happens (stream delay, then typing).
MOMENT_BEFORE_SECONDS = 20
MOMENT_AFTER_SECONDS = 5
# Chat and video lengths differ by more than this: another stream or a cut video.
MAX_LENGTH_DIFFERENCE_SECONDS = 30
# A clip holds a reaction's moment when it covers this share of the estimated window.
MOMENT_COVER_SHARE = 0.6
# A reaction this close to a clip's edge is about that clip, not a moment of its own.
NEAR_CLIP_MS = 15_000

KNOWN_BOTS = frozenset({
    'nightbot', 'streamelements', 'fossabot', 'moobot', 'streamlabs', 'wizebot', 'sery_bot', 'botrixoficial',
    'soundalerts', 'kofistreambot', 'pokemoncommunitygame', 'commanderroot',
})
NOTICE = re.compile(r'\b(subscribed (at|with)|gifted (a|\d+)|is gifting|gift sub|is raiding|raided)\b', re.I)
MENTION = re.compile(r'@\w+')
TOKEN = re.compile(r"[\w']+|\?+|[\U0001F300-\U0001FAFF]")
REPEATS = re.compile(r'(.)\1{2,}')
STOPWORDS = frozenset(
    'a an the is are was be to of in on at for and or but so it its it\'s this that he she they we you u i me my '
    'your ur im i\'m just like get got go do did not what when how why who'.split()
)

# A message's class decides the label of the reaction it is part of.
CLASSES = {
    'poll': re.compile(r'^\d{1,2}$'),
    # A bare "NO" is chat reacting to a death, not answering: only yes-words mark a question.
    'question': re.compile(r'^(yes+|yea+h?|yep|y)$'),
    'fail': re.compile(r'^(l+|f+|rip|unlucky|ripbozo|sadge)$'),
    # "YOOO" greets a clutch play; a lone "yo" is not counted.
    'hype': re.compile(r'^(w+|yoo|pog\w*|goat|gg+|ez|ezclap|insane|cracked|clip|clip it|clipit|lets go|letsgo|lfg)$'),
    'funny': re.compile(r'^(lo+l|lmf?ao+|kekw?|omegalul|lulw?|icant|i cant|sob|xd+|(ha){2,}h?|dead|im dead|💀|😂|🤣|😭)$'),
    'shock': re.compile(r'^(\?+|no way|wtf|omg|holy|no shot|bruh+|monkas)$'),
    'greeting': re.compile(r'^(hi+|hello|hey+|o7|cya|bye+|gn|raid|welcome)$'),
}
# Words that are a reaction only as the whole message ("WHAT", "NOOO"), not inside a sentence.
SHOCK_WHOLE = re.compile(r'^(no+|wha+t+|wai+t+|hu+h+)$')
REACTIONS = ('hype', 'fail', 'funny', 'shock')
# Chat answering the streamer is not something happening on screen.
NOT_ON_SCREEN = ('poll', 'question', 'greeting')
LABEL_MIN_SHARE = 0.25
LABEL_MIN_MESSAGES = 3

SKIP_REASONS = {
    'unreadable': 'Could not read the Twitch chat file, so clips were made without chat.',
    'too_large': 'The Twitch chat file is too large to check (over 2 GB or 5 million messages).',
    'old_format': 'The Twitch chat file is from an older TwitchDownloader. Download the chat again to use it.',
    'trimmed': 'The Twitch chat file covers only part of the stream. Download the full chat to use it.',
    'different_vod': 'The Twitch chat file is from a different VOD, so it was not used.',
    'length_mismatch': "The Twitch chat file's stream length does not match this video, so it was not used.",
    'unsupported_source': 'Twitch chat files work with Twitch VOD links and local video files.',
    'no_messages': 'The Twitch chat file has no messages to check.',
    'error': 'The Twitch chat check failed, so clips were made without chat.',
}


class ChatFileError(Exception):
    """The file is not a usable TwitchDownloader chat file; `reason` is a SKIP_REASONS key."""

    def __init__(self, reason: str = 'unreadable'):
        super().__init__(reason)
        self.reason = reason


@dataclass
class ChatInfo:
    video_id: str
    start: float
    end: Optional[float]
    length: float
    streamer: set[str]


@dataclass
class ChatBins:
    """Chat in 5-second bins: who typed, how many messages, and a capped sample of them."""

    users: list[set[str]]
    counts: list[int]
    samples: list[list[str]]
    messages: int = 0
    streamer: set[str] = field(default_factory=set)


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def _open_text(path: str):
    if os.path.getsize(path) > MAX_FILE_BYTES:
        raise ChatFileError('too_large')
    if path.lower().endswith('.gz'):
        return gzip.open(path, 'rt', encoding='utf-8-sig', errors='replace')
    return open(path, 'r', encoding='utf-8-sig', errors='replace')


class _Reader:
    """Reads the file a chunk at a time, so a huge chat never sits in memory whole."""

    def __init__(self, stream):
        self.stream = stream
        self.buffer = ''
        self.pos = 0
        self.read_chars = 0

    def more(self) -> bool:
        chunk = self.stream.read(READ_CHARS)
        if not chunk:
            return False
        self.read_chars += len(chunk)
        if self.read_chars > MAX_TEXT_CHARS:
            raise ChatFileError()
        self.buffer = self.buffer[self.pos:] + chunk
        self.pos = 0
        return True


def _header_and_comments(reader: _Reader) -> tuple[ChatInfo, Iterator[dict]]:
    """The stream facts written before "comments", then each comment in turn.

    Current TwitchDownloader versions write FileInfo, streamer and video first.
    """
    key = re.compile(r'"comments"\s*:\s*\[')
    while (match := key.search(reader.buffer)) is None:
        if len(reader.buffer) > 16 * READ_CHARS or not reader.more():
            raise ChatFileError()
    try:
        header = json.loads(reader.buffer[:match.start()].rstrip().rstrip(',') + '}')
    except json.JSONDecodeError as error:
        raise ChatFileError() from error
    if not isinstance(header, dict):
        raise ChatFileError()
    video = header.get('video')
    if not isinstance(video, dict):
        raise ChatFileError('old_format' if 'streamer' in header else 'unreadable')
    length = _number(video.get('length'))
    if length is None or length <= 0:
        raise ChatFileError()
    streamer = header.get('streamer') if isinstance(header.get('streamer'), dict) else {}
    info = ChatInfo(
        video_id=str(video.get('id') or ''),
        start=_number(video.get('start')) or 0.0,
        end=_number(video.get('end')),
        length=length,
        streamer={str(streamer.get(name) or '').lower() for name in ('name', 'login')} - {''},
    )
    reader.pos = match.end()

    def comments() -> Iterator[dict]:
        decoder = json.JSONDecoder()
        while True:
            while True:
                while reader.pos < len(reader.buffer) and reader.buffer[reader.pos] in ' \t\r\n,':
                    reader.pos += 1
                if reader.pos < len(reader.buffer):
                    break
                if not reader.more():
                    raise ChatFileError()
            if reader.buffer[reader.pos] == ']':
                return
            try:
                item, end = decoder.raw_decode(reader.buffer, reader.pos)
            except json.JSONDecodeError as error:
                # A comment cut off at the end of the chunk: read on and decode it again.
                if len(reader.buffer) - reader.pos > MAX_COMMENT_CHARS or not reader.more():
                    raise ChatFileError() from error
                continue
            reader.pos = end
            if isinstance(item, dict):
                yield item

    return info, comments()


def chat_mismatch(info: ChatInfo, video_url: str, video_duration: float) -> Optional[str]:
    """Why this chat cannot be lined up with the video, or None when it can."""
    if info.start > 1 or (info.end is not None and info.end < info.length - 1):
        return 'trimmed'
    vod = re.search(r'twitch\.tv/videos/(\d+)', video_url or '')
    if vod and vod[1] != info.video_id:
        return 'different_vod'
    if not vod and not os.path.isabs(video_url or ''):
        return 'unsupported_source'
    if abs(video_duration - info.length) > MAX_LENGTH_DIFFERENCE_SECONDS:
        return 'length_mismatch'
    return None


def _collect(comments: Iterator[dict], seconds: float, streamer: set[str]) -> ChatBins:
    """People's messages per bin, without bots, commands or sub and raid notices."""
    count = int(seconds // BIN_SECONDS) + 1
    bins = ChatBins([set() for _ in range(count)], [0] * count, [[] for _ in range(count)], streamer=streamer)
    for number, comment in enumerate(comments, 1):
        if number > MAX_COMMENTS:
            raise ChatFileError('too_large')
        offset = _number(comment.get('content_offset_seconds'))
        commenter = comment.get('commenter') if isinstance(comment.get('commenter'), dict) else {}
        message = comment.get('message') if isinstance(comment.get('message'), dict) else {}
        body = message.get('body')
        name = str(commenter.get('name') or '').lower()
        user = str(commenter.get('_id') or name)
        if offset is None or not 0 <= offset < count * BIN_SECONDS or not isinstance(body, str) or not user:
            continue
        badges = message.get('user_badges') if isinstance(message.get('user_badges'), list) else []
        if name in KNOWN_BOTS or any(isinstance(b, dict) and b.get('_id') == 'bot-badge' for b in badges):
            continue
        body = body.strip()
        if not body or body.startswith('!') or NOTICE.search(body):
            continue
        index = int(offset // BIN_SECONDS)
        bins.users[index].add(user)
        bins.counts[index] += 1
        if len(bins.samples[index]) < MAX_BIN_MESSAGES:
            bins.samples[index].append(body[:200])
        bins.messages += 1
    return bins


def _normalize(body: str) -> str:
    return REPEATS.sub(r'\1\1', MENTION.sub('', body).lower()).strip(' .,!')


def message_class(body: str) -> Optional[str]:
    text = _normalize(body)
    if not text:
        return None
    tokens = TOKEN.findall(text)
    candidates = [text] + [' '.join(pair) for pair in zip(tokens, tokens[1:])] + tokens
    for name, pattern in CLASSES.items():
        # A poll vote or a yes answer is the whole message, not a word inside one.
        if name in ('poll', 'question'):
            if pattern.match(text):
                return name
            continue
        if name == 'shock' and SHOCK_WHOLE.match(text):
            return name
        if any(pattern.match(candidate) for candidate in candidates):
            return name
    return None


def _label(classes: Counter, total: int) -> str:
    if not classes:
        return 'other'
    name, count = classes.most_common(1)[0]
    return name if count >= LABEL_MIN_MESSAGES and count >= LABEL_MIN_SHARE * total else 'other'


def find_spikes(bins: ChatBins, start_seconds: Optional[float] = None, end_seconds: Optional[float] = None) -> list[dict]:
    """The strongest moments chat reacted to, in time order, inside the optional range."""
    count = len(bins.users)
    length = count * BIN_SECONDS
    people = [len(set().union(*bins.users[i:i + WINDOW_BINS])) for i in range(count)]
    first = start_seconds if start_seconds is not None else 0.0
    last = end_seconds if end_seconds is not None else length
    candidates = []
    for i in range(MIN_BASELINE_BINS, count):
        seconds = i * BIN_SECONDS
        if seconds < max(EDGE_SECONDS, first) or seconds > min(length - EDGE_SECONDS, last):
            continue
        before = people[max(0, i - BASELINE_BINS):i]
        normal = statistics.median(before)
        spread = statistics.median(abs(value - normal) for value in before) or 1.0
        z = (people[i] - normal) / spread
        if people[i] < max(MIN_PEOPLE, MIN_RISE * normal) or z < MIN_Z:
            continue
        window = [body for j in range(i, min(count, i + WINDOW_BINS)) for body in bins.samples[j]]
        classes = Counter(c for c in map(message_class, window) if c)
        reacting = sum(classes[name] for name in REACTIONS) / max(1, len(window))
        candidates.append((z * (0.5 + reacting), i, normal, window, classes))

    limit = max(MIN_SPIKES, min(MAX_SPIKES, length // SECONDS_PER_SPIKE))
    chosen = []
    for candidate in sorted(candidates, key=lambda c: c[0], reverse=True):
        if all(abs(candidate[1] - other[1]) * BIN_SECONDS >= MIN_SPIKE_GAP_SECONDS for other in chosen):
            chosen.append(candidate)
        if len(chosen) == limit:
            break

    spikes = []
    for strength, i, normal, window, classes in sorted(chosen, key=lambda c: c[1]):
        rise = i * BIN_SECONDS
        words = Counter(
            token for body in window for token in set(TOKEN.findall(_normalize(body)))
            if token not in STOPWORDS and token not in bins.streamer
        )
        spikes.append({
            'time_ms': rise * 1000,
            'moment_ms': [max(0, rise - MOMENT_BEFORE_SECONDS) * 1000, (rise + MOMENT_AFTER_SECONDS) * 1000],
            'people': people[i],
            'normal': round(normal),
            'messages': sum(bins.counts[i:i + WINDOW_BINS]),
            'label': _label(classes, len(window)),
            'words': [word for word, n in words.most_common(4) if n >= 2],
            'strength': round(strength, 2),
        })
    return spikes


def covers_moment(spike: dict, start_ms: int, end_ms: int) -> bool:
    """Whether a clip holds most of the moment chat reacted to, not just its edge."""
    a, b = spike['moment_ms']
    return min(b, end_ms) - max(a, start_ms) >= MOMENT_COVER_SHARE * (b - a)


def match_spikes(spikes: list[dict], clips: list[tuple[int, int]]) -> list[dict]:
    """The clip, if any, that covers each spike's moment, or one that ends or starts right next to it.

    Chat often reacts late to a clip's own ending; such a reaction is "near" that
    clip, and is not searched again as a moment of its own.
    """
    matches = []
    for spike in spikes:
        clip = next((list(span) for span in clips if covers_moment(spike, *span)), None)
        a, b = spike['moment_ms']
        near = None if clip else next(
            (list(span) for span in clips if span[0] - NEAR_CLIP_MS < b and a < span[1] + NEAR_CLIP_MS), None)
        matches.append({**spike, 'clip_ms': clip, 'near_clip_ms': near})
    return matches


def analyze_chat(path: str, video_url: str, video_duration: float, clips: list[tuple[int, int]],
                 start_seconds: Optional[float] = None, end_seconds: Optional[float] = None) -> dict:
    """The chat report saved as chat_signals.json. A problem with the file becomes a skip reason.

    The stream facts are checked before any message is read, so a wrong file is turned away quickly.
    """
    try:
        with _open_text(path) as stream:
            info, comments = _header_and_comments(_Reader(stream))
            report = {'video_id': info.video_id, 'stream_seconds': info.length}
            reason = chat_mismatch(info, video_url, video_duration)
            if reason:
                logger.info('Chat file not used: %s', reason)
                return {'status': 'skipped', 'reason': reason, **report}
            # Bins follow the video, never the length the file claims.
            bins = _collect(comments, min(info.length, video_duration), info.streamer)
    except ChatFileError as error:
        logger.warning('Chat file skipped: %s', error.reason)
        return {'status': 'skipped', 'reason': error.reason}
    except (OSError, EOFError, UnicodeError, zlib.error) as error:
        logger.warning('Chat file skipped: %s', type(error).__name__)
        return {'status': 'skipped', 'reason': 'unreadable'}
    if not bins.messages:
        return {'status': 'skipped', 'reason': 'no_messages', **report}
    spikes = match_spikes(find_spikes(bins, start_seconds, end_seconds), clips)
    return {'status': 'checked', **report, 'messages': bins.messages, 'spikes': spikes}


def clip_chat(spike: dict) -> dict:
    """The few bounded fields a clip carries to its card."""
    return {key: spike[key] for key in ('time_ms', 'people', 'normal', 'label', 'words')}


def protected_interval(spike: dict, start_ms: int, end_ms: int) -> Optional[list[int]]:
    """The part of the reaction's moment inside a clip, kept out of pacing cuts; None if there is none."""
    a, b = max(spike['moment_ms'][0], start_ms), min(spike['moment_ms'][1], end_ms)
    return [a, b] if a < b else None


def chat_summary(report: dict) -> str:
    """One line for the progress view and the finished run."""
    if report.get('status') != 'checked':
        return SKIP_REASONS.get(report.get('reason'), SKIP_REASONS['error'])
    spikes = report['spikes']
    matched = sum(1 for spike in spikes if spike['clip_ms'] is not None)
    if not spikes:
        return 'Twitch chat checked: no big chat reactions found.'
    return (f"Twitch chat checked: {len(spikes)} big reaction{'s' if len(spikes) != 1 else ''}, "
            f"{matched} inside your clips.")
