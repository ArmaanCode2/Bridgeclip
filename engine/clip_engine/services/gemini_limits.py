"""The person's own Gemini rate limits (requests and tokens per minute, requests per day), kept by every
process that calls Gemini: the engine's clip jobs (two can run at once) and the app itself (the Test
button, titles and captions).

They share one append-only file, one JSON line per request sent (the format tests/fixtures/gemini/usage-log.txt
pins; main reads and writes it too, in src/main/gemini-limits.ts):

    {"t": <send time, epoch ms>, "m": "transcribe" | "decision", "k": <tokens>}
    {"t": <that send time>, "m": ..., "k": <actual minus estimate>, "fix": 1}

A request is counted before it is sent, with an estimate of its tokens; when Google's reply says how many it
used, a "fix" line corrects the estimate. Google counts a day from midnight Pacific time. Each process reads
the count, decides and writes its line under a short lock file, so two processes can't both take the last
request of a minute or a day. Google's own limit still answers if anything gets past.
"""

import asyncio
import json
import logging
import math
import os
import time
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from typing import Callable, Optional

logger = logging.getLogger(__name__)

DAY_MS = 24 * 60 * 60 * 1000
MINUTE_MS = 60_000
# The longest single wait before the file is read again (another process may have freed room).
MAX_WAIT_SECONDS = 30.0
# The lock each process holds while it reads, decides and writes (see UsageLedger.locked).
LOCK_WAIT_SECONDS = 1.0
LOCK_STALE_SECONDS = 5.0
MAX_TOKENS = 10 ** 12


def _valid_token_count(value, *, allow_negative: bool = False) -> bool:
    if type(value) not in (int, float):
        return False
    low = -MAX_TOKENS if allow_negative else 0
    return low <= value <= MAX_TOKENS and math.isfinite(value)


class DailyLimitReached(Exception):
    """The person's requests-per-day limit for this model is used up (counted, or as Google says)."""

    def __init__(self, model: str, limit: int):
        super().__init__(f"{model} daily limit of {limit} requests reached")
        self.model, self.limit = model, limit


def _nth_sunday(year: int, month: int, n: int) -> date:
    first = date(year, month, 1)
    return first + timedelta(days=(6 - first.weekday()) % 7 + 7 * (n - 1))


def pacific_date(epoch_ms: int) -> str:
    """The calendar date in Los Angeles (Google's quota day). The engine's Python on Windows has no time-zone
    database, so the US rule is applied: daylight time from 2:00 on the second Sunday of March to 2:00 on
    the first Sunday of November."""
    utc = datetime.fromtimestamp(epoch_ms / 1000, timezone.utc)
    starts = datetime.combine(_nth_sunday(utc.year, 3, 2), datetime.min.time(), timezone.utc) + timedelta(hours=10)
    ends = datetime.combine(_nth_sunday(utc.year, 11, 1), datetime.min.time(), timezone.utc) + timedelta(hours=9)
    offset = -7 if starts <= utc < ends else -8
    return (utc + timedelta(hours=offset)).date().isoformat()


class UsageLedger:
    """The shared file of requests sent. With no path (tests, server mode) it is kept in memory."""

    def __init__(self, path: str = ""):
        self.path = path or ""
        self._memory: list[str] = []

    def entries(self, model: str, since_ms: int) -> list[dict]:
        if not self.path:
            lines = list(self._memory)
        else:
            try:
                with open(self.path, "r", encoding="utf-8", errors="replace") as handle:
                    lines = handle.read().splitlines()
            except FileNotFoundError:
                return []
            except OSError:
                # Counted as empty: the job goes on, and Google's own limit still answers.
                logger.warning("Gemini usage file could not be read; the person's limits are not applied for this request")
                return []
        found = []
        for line in lines:
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict):
                continue
            is_fix = type(entry.get("fix")) is int and entry["fix"] == 1
            if (entry.get("m") == model and type(entry.get("t")) is int
                    and _valid_token_count(entry.get("k"), allow_negative=is_fix)
                    and entry["t"] >= since_ms):
                found.append(entry)
        return found

    @asynccontextmanager
    async def locked(self):
        """Held while one process reads the count, decides and writes its line, so two processes can't both
        take the last request of a minute or a day. A lock older than LOCK_STALE_SECONDS was left by a process
        that died; one that can't be had within LOCK_WAIT_SECONDS is gone without: counting never stops a job."""
        if not self.path:
            yield
            return
        lock = self.path + ".lock"
        reap = lock + ".reap"
        deadline = time.monotonic() + LOCK_WAIT_SECONDS
        handle = None
        token = b""

        def unlink_file_if_matches(target: str, expected: bytes) -> None:
            try:
                with open(target, "rb") as current:
                    data = current.read(64)
                if data == expected:
                    os.remove(target)
            except OSError:
                pass

        def take_reap() -> Optional[tuple[int, bytes]]:
            for attempt in range(2):
                try:
                    reap_fd = os.open(reap, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                except (FileExistsError, PermissionError):
                    if attempt == 0:
                        try:
                            if time.time() - os.path.getmtime(reap) > LOCK_STALE_SECONDS:
                                os.remove(reap)
                                continue
                        except OSError:
                            pass
                    return None
                except OSError:
                    return None
                reap_written = 0
                reap_token = b""
                try:
                    reap_token = os.urandom(16).hex().encode("ascii")
                    while reap_written < len(reap_token):
                        chunk = os.write(reap_fd, reap_token[reap_written:])
                        if chunk <= 0:
                            raise OSError("short reap token write")
                        reap_written += chunk
                    return reap_fd, reap_token
                except OSError:
                    os.close(reap_fd)
                    unlink_file_if_matches(reap, reap_token[:reap_written])
                    return None
            return None

        def drop_reap(reap_state: tuple[int, bytes]) -> None:
            reap_fd, reap_token = reap_state
            os.close(reap_fd)
            unlink_file_if_matches(reap, reap_token)

        def unlink_if_matches(expected: bytes) -> None:
            unlink_file_if_matches(lock, expected)

        while handle is None:
            try:
                os.makedirs(os.path.dirname(lock) or ".", exist_ok=True)
                handle = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                written = 0
                try:
                    token = os.urandom(16).hex().encode("ascii")
                    while written < len(token):
                        chunk = os.write(handle, token[written:])
                        if chunk <= 0:
                            raise OSError("short lock token write")
                        written += chunk
                except OSError:
                    os.close(handle)
                    handle = None
                    reap_state = take_reap()
                    if reap_state is not None:
                        try:
                            unlink_if_matches(token[:written])
                        finally:
                            drop_reap(reap_state)
                    break
            # PermissionError: on Windows, a lock file whose delete is still pending can't be made again yet.
            except (FileExistsError, PermissionError):
                reap_state = take_reap()
                if reap_state is not None:
                    reaped = False
                    try:
                        if time.time() - os.path.getmtime(lock) > LOCK_STALE_SECONDS:
                            os.remove(lock)
                            reaped = True
                    except OSError:
                        pass
                    finally:
                        drop_reap(reap_state)
                    if reaped:
                        continue
                if time.monotonic() > deadline:
                    break
                await asyncio.sleep(0.01)
            except OSError:
                break
        try:
            yield
        finally:
            if handle is not None:
                # Keep handle open across yield (blocks delete of live Windows locks), close right before checking+unlinking.
                # Sync sleep keeps finally cancellation-safe so CancelledError can't skip unlink_if_matches(token).
                os.close(handle)
                release_deadline = time.monotonic() + 0.25
                while True:
                    reap_state = take_reap()
                    if reap_state is not None:
                        try:
                            unlink_if_matches(token)
                        finally:
                            drop_reap(reap_state)
                        break
                    if time.monotonic() > release_deadline:
                        break
                    time.sleep(0.005)

    def append(self, entry: dict) -> None:
        try:
            encoded = json.dumps(entry, separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError):
            return
        if not self.path:
            self._memory.append(encoded)
            return
        try:
            os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
            # One short line per write, appended: lines from two processes don't interleave.
            with open(self.path, "a", encoding="utf-8") as handle:
                handle.write(encoded + "\n")
        except OSError:
            # Counting must never stop a job; Google's own limit still answers.
            pass


def _positive(value) -> int:
    try:
        number = int(value or 0)
    except (TypeError, ValueError):
        return 0
    return number if number > 0 else 0


class GeminiPacer:
    """Waits before a request so the person's limits are kept; raises DailyLimitReached when the day's are used."""

    def __init__(self, model: str, rpm=0, tpm=0, rpd=0, ledger: Optional[UsageLedger] = None,
                 clock: Callable[[], float] = time.time, sleep=None):
        self.model = model
        self.rpm, self.tpm, self.rpd = _positive(rpm), _positive(tpm), _positive(rpd)
        self.ledger = ledger or UsageLedger()
        self.clock = clock
        self.sleep = sleep or asyncio.sleep

    def _now_ms(self) -> int:
        return int(self.clock() * 1000)

    def used_today(self, now_ms: Optional[int] = None) -> int:
        now_ms = self._now_ms() if now_ms is None else now_ms
        today = pacific_date(now_ms)
        return sum(1 for entry in self.ledger.entries(self.model, now_ms - 2 * DAY_MS)
                   if not entry.get("fix") and pacific_date(entry["t"]) == today)

    def _wait_ms(self, rows: list[dict], now_ms: int, tokens: int) -> int:
        window = [entry for entry in rows if entry["t"] > now_ms - MINUTE_MS]
        wait = 0
        if self.rpm:
            sends = sorted(entry["t"] for entry in window if not entry.get("fix"))
            if len(sends) >= self.rpm:
                wait = max(wait, sends[len(sends) - self.rpm] + MINUTE_MS - now_ms)
        if self.tpm and window:
            total = sum(entry["k"] for entry in window)
            if total + tokens > self.tpm:
                # The earliest moment enough of the minute has passed; a request bigger than the whole
                # limit goes alone, once the minute is empty.
                for entry in sorted(window, key=lambda item: item["t"]):
                    total -= entry["k"]
                    if total + tokens <= self.tpm or total <= 0:
                        wait = max(wait, entry["t"] + MINUTE_MS - now_ms)
                        break
                else:
                    wait = max(wait, max(entry["t"] for entry in window) + MINUTE_MS - now_ms)
        return wait

    async def acquire(self, tokens: int) -> int:
        """Counts one request of about `tokens` tokens once it may be sent; returns its send time (epoch ms).
        Cancelling the job cancels the wait."""
        tokens = max(0, int(tokens)) if _valid_token_count(tokens) else 0
        while True:
            # Reading, deciding and writing happen under the lock, with nothing awaited in between.
            async with self.ledger.locked():
                now_ms = self._now_ms()
                rows = self.ledger.entries(self.model, now_ms - 2 * DAY_MS)
                if self.rpd:
                    today = pacific_date(now_ms)
                    if sum(1 for entry in rows if not entry.get("fix") and pacific_date(entry["t"]) == today) >= self.rpd:
                        raise DailyLimitReached(self.model, self.rpd)
                wait = self._wait_ms(rows, now_ms, tokens)
                if wait <= 0:
                    self.ledger.append({"t": now_ms, "m": self.model, "k": tokens})
                    return now_ms
            await self.sleep(min(wait / 1000 + 0.05, MAX_WAIT_SECONDS))

    async def correct(self, sent_ms: int, estimated: int, actual) -> None:
        """Google's own count of a request's tokens replaces the estimate (written under the lock too)."""
        if _valid_token_count(actual) and _valid_token_count(estimated) and int(actual) != int(estimated):
            async with self.ledger.locked():
                self.ledger.append({"t": sent_ms, "m": self.model, "k": int(actual) - int(estimated), "fix": 1})
