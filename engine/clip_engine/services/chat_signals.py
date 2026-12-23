"""Where Twitch chat reacted, from a TwitchDownloader chat file.

The chat check runs after clips are selected and before rendering, only when a
chat file was given. It finds the moments chat went wild, matches them with the
selected clips and protects each matched moment from pacing cuts. It never
removes, rescores or reorders a clip.
"""

import gzip
import hashlib
import json
import logging
import math
import os
import re
import statistics
import time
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
MAX_BIN_USERS = 10_000
MAX_TOTAL_USERS = 500_000
MAX_VIDEO_SECONDS = 24 * 60 * 60
MAX_PARSE_SECONDS = 120.0
WS_COMMA = re.compile(r'[ \t\r\n,]+')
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
# Chat and video lengths differ by more than this: another stream or a cut video. A local
# file has no VOD id to prove it is the same stream, so its length must match closely:
# a few seconds cut from the start would shift every reaction off its moment.
MAX_LENGTH_DIFFERENCE_SECONDS = 30
MAX_LOCAL_LENGTH_DIFFERENCE_SECONDS = 5
# A chat for part of a stream and a video of that part, cut separately: their lengths differ by seconds.
MAX_PART_LENGTH_DIFFERENCE_SECONDS = 60
# A part download's usual rounding (a video segment or two); a longer gap is noted in the run.
MAX_UNNOTED_EXTRA_SECONDS = 15
# Chat reactions the picker is shown with each part of the transcript, strongest first.
MAX_PICKER_REACTIONS = 25
PICKER_SAMPLES = 3
# Checks end after this many fail in a row; one refused moment does not end them.
MAX_FAILED_CHECKS_IN_A_ROW = 3
# Errors that would fail every check alike: a bad key, no credits, a missing model or endpoint.
# The Claude plan's usage limit (plan_limit) too: the checks stop at once instead of spending what's left.
EVERY_REQUEST_FAILS = frozenset({'auth', 'quota', 'model_not_found', 'endpoint_not_found', 'model_missing', 'url_missing', 'plan_limit', 'daily_limit',
                                 'agy_auth', 'agy_limit', 'agy_model', 'agy_not_installed'})
# Of those, the ones that mean "used up", which the finished run says in words of its own.
LIMITS = frozenset({'quota', 'plan_limit', 'daily_limit', 'agy_limit'})
# Why the checks ended before every moment was looked at, as the finished run says it.
STOP_REASONS = {
    'plan_near_limit': 'your Claude plan is near its usage limit',
    'usage_limit': 'the usage limit or credit of your AI service is used up',
    'refused': 'the AI service refused the requests',
    'failures': f'{MAX_FAILED_CHECKS_IN_A_ROW} checks in a row failed',
    'review_budget': 'the review reached its limit for this run',
}
MAX_SAMPLES = 8

# Planner checks for reactions no clip covers: 10 per job, rising to 15 for streams of five hours or more.
MIN_CHECKS, MAX_CHECKS, CHECKS_PER_HOUR = 10, 15, 3
# The clip window reaches back one full clip length before the reaction, and this far after it.
WINDOW_AFTER_SECONDS = 15
UNIFORM_FRAMES = 8
# About 4 seconds apart where chat's reaction points.
MOMENT_FRAMES = 6
# A clip holds a reaction's moment when it covers this share of the estimated window.
MOMENT_COVER_SHARE = 0.6
# A reaction this close to a clip's edge is about that clip, not a moment of its own.
NEAR_CLIP_MS = 15_000
# A found clip keeps this much space from other clips, so render padding never shares footage.
CLIP_GAP_MS = 2_000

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

    users: list[set[bytes]]
    counts: list[int]
    samples: list[list[str]]
    messages: int = 0
    streamer: set[str] = field(default_factory=set)
    users_capped: bool = False


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        finite = math.isfinite(value)
        return float(value) if finite else None
    except (OverflowError, ValueError):
        return None


def _safe_str(value: Any, limit: int = 256) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return ''
    if isinstance(value, int):
        try:
            return str(value)[:limit]
        except ValueError:
            return ''
    return value[:limit]


def _user_digest(raw: str) -> bytes:
    return hashlib.blake2b(raw.encode('utf-8', 'surrogatepass'), digest_size=8).digest()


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
        self.deadline = time.monotonic() + MAX_PARSE_SECONDS

    def more(self) -> bool:
        if time.monotonic() > self.deadline:
            raise ChatFileError('unreadable')
        chunk = self.stream.read(READ_CHARS)
        if not chunk:
            return False
        self.read_chars += len(chunk)
        if self.read_chars > MAX_TEXT_CHARS:
            raise ChatFileError('too_large')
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
        video_id=_safe_str(video.get('id')),
        start=_number(video.get('start')) or 0.0,
        end=_number(video.get('end')),
        length=length,
        streamer={_safe_str(streamer.get(name)).lower() for name in ('name', 'login')} - {''},
    )
    reader.pos = match.end()

    def comments() -> Iterator[dict]:
        decoder = json.JSONDecoder()
        while True:
            while True:
                ws = WS_COMMA.match(reader.buffer, reader.pos)
                if ws:
                    reader.pos = ws.end()
                if reader.pos < len(reader.buffer):
                    break
                if not reader.more():
                    raise ChatFileError()
            if time.monotonic() > reader.deadline:
                raise ChatFileError('unreadable')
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


@dataclass
class ChatAlignment:
    """How the chat's times map onto the video: video seconds = message seconds - `offset`."""

    offset: float
    # 'whole': the video is the whole stream. 'part': the video is the part of the stream the chat covers.
    # 'start': neither length matches, so the chat is lined up at its own start (`warning` says so).
    fit: str
    warning: Optional[str] = None


# Short: the run keeps 300 characters of the chat line, which also counts reactions and clips.
LENGTHS_DIFFER = "The video and chat lengths don't match, so chat was lined up at its start; times may be off."
LENGTHS_DIFFER_WHOLE = "The video and chat lengths don't match; chat kept the stream's times, which may be off."


def _part_warning(extra: float) -> Optional[str]:
    """A part video's length differs from the chat's part by more than a download's usual rounding."""
    if extra > MAX_UNNOTED_EXTRA_SECONDS:
        return f'The video is {round(extra)} s longer than the chat; the extra was taken as its start. Times may be off a little.'
    if extra < -MAX_LOCAL_LENGTH_DIFFERENCE_SECONDS:
        return f'The video is {round(-extra)} s shorter than the chat; it was taken as cut at its end. Times may be off a little.'
    return None


def chat_mismatch(info: ChatInfo, video_url: str, video_duration: float) -> Optional[str]:
    """Why this chat can't be used with the video at all, or None when it can (chat_alignment says how)."""
    vod = re.search(r'twitch\.tv/videos/(\d+)', video_url or '')
    if vod and vod[1] != info.video_id:
        return 'different_vod'
    if not vod and not os.path.isabs(video_url or ''):
        return 'unsupported_source'
    return None


def chat_alignment(info: ChatInfo, video_url: str, video_duration: float) -> ChatAlignment:
    """Lines the chat up with the video. A chat for part of a stream counts its messages from the stream's
    start (TwitchDownloader keeps the stream's times), so a video of that same part starts near the chat's
    `start`, and a video of the whole stream at 0.

    - A Twitch VOD link: the job downloads the whole VOD, so the stream's times always.
    - A file as long as the stream (5 s): the stream's times.
    - A file as long as the chat's part (60 s): the part. When it's longer, the extra is taken as its start:
      a download of part of a stream starts at the video segment before the chosen time (checked on a real
      stream: the video was 12.5 s longer and its on-screen chat box showed messages 14-15 s after the
      file's times). A gap past a download's usual rounding, or a shorter video, is noted.
    - A file long enough to hold the chat's part where the stream has it: the stream's times, noted.
    - Anything else: lined up at the chat's start, noted.
    """
    end = info.end if info.end is not None else info.length
    if re.search(r'twitch\.tv/videos/(\d+)', video_url or ''):
        fits = abs(video_duration - info.length) <= MAX_LENGTH_DIFFERENCE_SECONDS
        return ChatAlignment(0.0, 'whole', None if fits else LENGTHS_DIFFER_WHOLE)
    if abs(video_duration - info.length) <= MAX_LOCAL_LENGTH_DIFFERENCE_SECONDS:
        return ChatAlignment(0.0, 'whole')
    extra = video_duration - (end - info.start)
    if abs(extra) <= MAX_PART_LENGTH_DIFFERENCE_SECONDS:
        return ChatAlignment(max(0.0, info.start - max(0.0, extra)), 'part', _part_warning(extra))
    if video_duration >= end - MAX_LOCAL_LENGTH_DIFFERENCE_SECONDS:
        return ChatAlignment(0.0, 'whole', LENGTHS_DIFFER_WHOLE)
    return ChatAlignment(info.start, 'start', LENGTHS_DIFFER)


def _collect(comments: Iterator[dict], seconds: float, streamer: set[str], shift: float = 0.0) -> ChatBins:
    """People's messages per bin on the video's timeline (message time - `shift`), without bots, commands
    or sub and raid notices."""
    if not math.isfinite(seconds) or seconds <= 0 or seconds > MAX_VIDEO_SECONDS:
        raise ChatFileError('unreadable')
    count = int(seconds // BIN_SECONDS) + 1
    bins = ChatBins([set() for _ in range(count)], [0] * count, [[] for _ in range(count)], streamer=streamer)
    total_users = 0
    for number, comment in enumerate(comments, 1):
        if number > MAX_COMMENTS:
            raise ChatFileError('too_large')
        stamp = _number(comment.get('content_offset_seconds'))
        offset = None if stamp is None else stamp - shift
        commenter = comment.get('commenter') if isinstance(comment.get('commenter'), dict) else {}
        message = comment.get('message') if isinstance(comment.get('message'), dict) else {}
        body = message.get('body')
        name = _safe_str(commenter.get('name')).lower()
        user_raw = _safe_str(commenter.get('_id'), MAX_COMMENT_CHARS) or name
        if offset is None or not 0 <= offset < count * BIN_SECONDS or not isinstance(body, str) or not user_raw:
            continue
        badges = message.get('user_badges') if isinstance(message.get('user_badges'), list) else []
        if name in KNOWN_BOTS or any(isinstance(b, dict) and b.get('_id') == 'bot-badge' for b in badges):
            continue
        body = body.strip()
        if not body or body.startswith('!') or NOTICE.search(body):
            continue
        index = int(offset // BIN_SECONDS)
        if len(bins.users[index]) < MAX_BIN_USERS:
            if total_users < MAX_TOTAL_USERS:
                digest = _user_digest(user_raw)
                if digest not in bins.users[index]:
                    bins.users[index].add(digest)
                    total_users += 1
            else:
                bins.users_capped = True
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


def find_spikes(bins: ChatBins, start_seconds: Optional[float] = None, end_seconds: Optional[float] = None,
                covered: Optional[tuple[float, float]] = None, stream: Optional[tuple[float, float]] = None) -> list[dict]:
    """The strongest moments chat reacted to, in time order, inside the optional range.

    `covered` is where on the video the chat has messages (a chat for part of a stream holds only that
    part); outside it, silence says nothing, so it's never a reaction's baseline. `stream` is where the
    stream itself starts and ends on the video: greetings and goodbyes near those are left out, but not
    the edges of a part.
    """
    count = len(bins.users)
    length = count * BIN_SECONDS
    people = [len(set().union(*bins.users[i:i + WINDOW_BINS])) for i in range(count)]
    first = start_seconds if start_seconds is not None else 0.0
    last = end_seconds if end_seconds is not None else length
    from_s, to_s = covered if covered else (0.0, length)
    stream_start, stream_end = stream if stream else (0.0, length)
    low, high = max(0, int(from_s // BIN_SECONDS)), min(count, int(math.ceil(to_s / BIN_SECONDS)))
    candidates = []
    for i in range(low, high):
        seconds = i * BIN_SECONDS
        if seconds < max(stream_start + EDGE_SECONDS, first, from_s) or seconds > min(stream_end - EDGE_SECONDS, last, to_s - BIN_SECONDS):
            continue
        before = people[max(low, i - BASELINE_BINS):i]
        if len(before) < MIN_BASELINE_BINS:
            # At the start of a chat's part: the minutes after the reaction stand in for those before it.
            before = (before + people[i + WINDOW_BINS:min(high, i + WINDOW_BINS + BASELINE_BINS)])[:BASELINE_BINS]
            if len(before) < MIN_BASELINE_BINS:
                continue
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
        samples = list(dict.fromkeys(
            text for text in (MENTION.sub('', body).strip()[:80] for body in window) if text))
        spikes.append({
            'time_ms': rise * 1000,
            'moment_ms': [max(0, rise - MOMENT_BEFORE_SECONDS) * 1000, (rise + MOMENT_AFTER_SECONDS) * 1000],
            'people': people[i],
            'normal': round(normal),
            'messages': sum(bins.counts[i:i + WINDOW_BINS]),
            'label': _label(classes, len(window)),
            'words': [word for word, n in words.most_common(4) if n >= 2],
            'strength': round(strength, 2),
            # A few messages, no usernames, for the planner to see what chat was saying.
            'samples': samples[:MAX_SAMPLES],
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
        near = None if clip else next((list(span) for span in clips if near_clip(spike, *span)), None)
        matches.append({**spike, 'clip_ms': clip, 'near_clip_ms': near})
    return matches


def near_clip(spike: dict, start_ms: int, end_ms: int) -> bool:
    """Whether a clip touches, or ends or starts within NEAR_CLIP_MS of, the reaction's moment."""
    a, b = spike['moment_ms']
    return start_ms - NEAR_CLIP_MS < b and a < end_ms + NEAR_CLIP_MS


def _provider_reason(error: BaseException) -> Optional[str]:
    """The provider's own reason; a planner error keeps the provider's error as its cause."""
    cause = getattr(error, '__cause__', None)
    return getattr(error, 'reason', None) or getattr(cause, 'reason', None) or getattr(cause, 'openrouter_reason', None)


def fails_every_request(error: BaseException) -> bool:
    """A provider error that no other request would avoid, such as a limit that lasts longer than a job waits."""
    text = str(error)
    return getattr(error, 'kind', None) == 'limit' or _provider_reason(error) in EVERY_REQUEST_FAILS or 'out of credits' in text or bool(re.search(r'\((401|402|404)\)', text))


def stop_reason(error: BaseException) -> str:
    """Why an error ended the checks for good: one of STOP_REASONS (BUG-316)."""
    text = str(error)
    used_up = getattr(error, 'kind', None) == 'limit' or _provider_reason(error) in LIMITS or 'out of credits' in text or '(402)' in text
    return 'usage_limit' if used_up else 'refused'


def analyze_chat(path: str, video_url: str, video_duration: float, clips: list[tuple[int, int]],
                 start_seconds: Optional[float] = None, end_seconds: Optional[float] = None) -> dict:
    """The chat report saved as chat_signals.json. A problem with the file becomes a skip reason.

    The stream facts are checked before any message is read, so a wrong file is turned away quickly.
    """
    if not math.isfinite(video_duration) or video_duration <= 0 or video_duration > MAX_VIDEO_SECONDS:
        return {'status': 'skipped', 'reason': 'unreadable'}
    try:
        with _open_text(path) as stream:
            info, comments = _header_and_comments(_Reader(stream))
            report = {'video_id': info.video_id, 'stream_seconds': info.length}
            reason = chat_mismatch(info, video_url, video_duration)
            if reason:
                logger.info('Chat file not used: %s', reason)
                return {'status': 'skipped', 'reason': reason, **report}
            alignment = chat_alignment(info, video_url, video_duration)
            report.update({'chat_start_seconds': alignment.offset, 'fit': alignment.fit,
                           **({'warning': alignment.warning} if alignment.warning else {})})
            if alignment.fit != 'whole':
                logger.info('Chat lined up at %ss of the stream (%s)', round(alignment.offset), alignment.fit)
            # Bins follow the video, never the length the file claims.
            bins = _collect(comments, video_duration if alignment.fit != 'whole' else min(info.length, video_duration),
                            info.streamer, alignment.offset)
    except ChatFileError as error:
        logger.warning('Chat file skipped: %s', error.reason)
        return {'status': 'skipped', 'reason': error.reason}
    except (OSError, EOFError, UnicodeError, zlib.error, OverflowError, ValueError, RecursionError) as error:
        logger.warning('Chat file skipped: %s', type(error).__name__)
        return {'status': 'skipped', 'reason': 'unreadable'}
    if not bins.messages:
        return {'status': 'skipped', 'reason': 'no_messages', **report}
    # On the video's timeline: where the chat has messages, and where the stream itself starts and ends.
    end = info.end if info.end is not None else info.length
    covered = (max(0.0, info.start - alignment.offset), min(video_duration, end - alignment.offset))
    stream_span = (-alignment.offset, info.length - alignment.offset)
    if bins.users_capped:
        logger.warning('Chat user tracking reached cap (%d entries); later bins may undercount unique chatters', MAX_TOTAL_USERS)
        report['warning'] = report.get('warning') or 'Chat activity exceeded tracking limit; later moments may be undercounted.'
    spikes = match_spikes(find_spikes(bins, start_seconds, end_seconds, covered, stream_span), clips)
    return {'status': 'checked', **report, 'messages': bins.messages, 'spikes': spikes}


def picker_reactions(report: dict) -> list[dict]:
    """The chat reactions the picker sees with the transcript (docs/CLIP_PICKING_PLAN.md Phase 1): when,
    how many people, what kind, and a few short messages, those of that kind first. Chat answering the
    streamer (a poll, a question, greetings) points at nothing on screen and is left out, and a burst with
    no clear kind ("other") only when it's at least as strong as the job's typical reaction."""
    if report.get('status') != 'checked':
        return []
    on_screen = [spike for spike in report.get('spikes', []) if spike['label'] not in NOT_ON_SCREEN]
    typical = statistics.median(spike['strength'] for spike in on_screen) if on_screen else 0.0

    def samples(spike: dict) -> list[str]:
        texts = spike.get('samples', [])
        if spike['label'] not in REACTIONS:
            return texts[:PICKER_SAMPLES]
        return sorted(texts, key=lambda text: message_class(text) != spike['label'])[:PICKER_SAMPLES]

    return [{
        'at_seconds': round(spike['time_ms'] / 1000),
        'people_typing': spike['people'],
        'usually_typing': spike['normal'],
        'kind': spike['label'],
        'common_words': spike['words'],
        'messages': samples(spike),
        'strength': spike['strength'],
    } for spike in on_screen if spike['label'] in REACTIONS or spike['strength'] >= typical]


def reactions_between(reactions: list[dict], start_seconds: float, end_seconds: float) -> list[dict]:
    """The strongest reactions inside one part of the transcript, at most MAX_PICKER_REACTIONS, in time order."""
    inside = [r for r in reactions if start_seconds <= r['at_seconds'] <= end_seconds]
    strongest = sorted(inside, key=lambda r: r['strength'], reverse=True)[:MAX_PICKER_REACTIONS]
    return [{key: value for key, value in r.items() if key != 'strength'} for r in sorted(strongest, key=lambda r: r['at_seconds'])]


def clip_chat(spike: dict, found: bool = False) -> dict:
    """The few bounded fields a clip carries to its card; `found` marks a clip the chat check added."""
    return {**{key: spike[key] for key in ('time_ms', 'people', 'normal', 'label', 'words')}, 'found': found}


def check_limit(video_duration: float) -> int:
    """How many uncovered reactions the planner looks at in one job."""
    return max(MIN_CHECKS, min(MAX_CHECKS, round(video_duration / 3600 * CHECKS_PER_HOUR)))


def spikes_to_check(report: dict, limit: int, judged: list[tuple[int, int]] = (),
                    range_start: Optional[float] = None, range_end: Optional[float] = None) -> list[dict]:
    """Reactions away from every clip that point at something on screen, strongest first, inside the job's range.

    `judged` are moments the planner or Jev already turned down; a reaction inside
    one is marked and left alone rather than argued again.
    """
    if report.get('status') != 'checked':
        return []
    open_spikes = []
    for spike in report['spikes']:
        if spike['clip_ms'] is not None or spike['near_clip_ms'] is not None or spike['label'] in NOT_ON_SCREEN:
            continue
        seconds = spike['time_ms'] / 1000
        if (range_start is not None and seconds < range_start) or (range_end is not None and seconds > range_end):
            continue
        if any(covers_moment(spike, start, end) for start, end in judged):
            spike['check'] = {'status': 'skipped', 'reason': 'already_judged_by_the_planner'}
            continue
        open_spikes.append(spike)
    return sorted(open_spikes, key=lambda s: s['strength'], reverse=True)[:limit]


def chat_window(spike: dict, max_clip_seconds: float, video_duration: float,
                range_start: Optional[float] = None, range_end: Optional[float] = None) -> tuple[float, float]:
    """The source range one clip around this reaction may come from, in seconds, inside the job's range."""
    rise = spike['time_ms'] / 1000
    start = max(0.0, rise - max_clip_seconds, range_start or 0.0)
    end = min(video_duration, rise + WINDOW_AFTER_SECONDS, range_end if range_end is not None else video_duration)
    return start, end


def frame_times(spike: dict, window: tuple[float, float]) -> list[float]:
    """Frames across the window, plus closer ones where chat's reaction points (a kill can last a second)."""
    start, end = window
    uniform = [start + (i + 0.5) * (end - start) / UNIFORM_FRAMES for i in range(UNIFORM_FRAMES)]
    a, b = (max(start, min(end, ms / 1000)) for ms in spike['moment_ms'])
    close = [a + (i + 0.5) * (b - a) / MOMENT_FRAMES for i in range(MOMENT_FRAMES)] if b > a else []
    return sorted(uniform + close)


def planner_moment(spike: dict, clips: list[tuple[int, int, Optional[str]]]) -> dict:
    """What the planner is told about one reaction: when, how big, what chat said, and what to avoid."""
    rise = spike['time_ms'] / 1000
    return {
        'reaction_at_seconds': rise,
        'estimated_moment_seconds': [spike['moment_ms'][0] / 1000, spike['moment_ms'][1] / 1000],
        'people_typing': spike['people'],
        'usually_typing': spike['normal'],
        'reaction_kind': spike['label'],
        'common_words': spike['words'],
        'sample_messages': spike.get('samples', []),
        # Only clips near this window can overlap it; every title can repeat.
        'existing_clips_seconds': [[start / 1000, end / 1000] for start, end, _ in clips
                                   if abs(start / 1000 - rise) < 600 or abs(end / 1000 - rise) < 600],
        'titles_in_use': [title for _, _, title in clips if title][:30],
    }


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
    warning = f" {report['warning']}" if report.get('warning') else ''
    if not spikes:
        return 'Twitch chat checked: no big chat reactions found.' + warning
    line = (f"Twitch chat checked: {len(spikes)} big reaction{'s' if len(spikes) != 1 else ''}, "
            f"{matched} inside the planned clips")
    checks = report.get('checks') or {}
    found = checks.get('clips_found')
    if found:
        line += f", {found} more clip{'s' if found != 1 else ''} found from chat"
    if checks.get('reason') == 'turned_off':
        line += '. Looking at chat moments no clip covers is turned off in Settings'
    elif checks.get('reason') in STOP_REASONS:
        looked, left = checks.get('checked', 0), checks.get('left')
        line += f". Stopped looking at chat moments{f' after {looked} of {looked + left}' if looked and left else ''}: {STOP_REASONS[checks['reason']]}"
    elif checks.get('reason') == 'claude_plan':
        line += '. Extra clips from chat are not searched on the Claude plan, to protect its usage limit'
    return line + '.' + warning
