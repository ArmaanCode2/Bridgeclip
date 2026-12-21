"""The person's own Gemini limits: Google's quota day in Pacific time, and a pacer every process shares."""

import asyncio
from pathlib import Path

import pytest

from clip_engine.services.gemini_limits import DailyLimitReached, GeminiPacer, UsageLedger, pacific_date

FIXTURE = Path(__file__).parents[2] / "tests/fixtures/gemini/usage-log.txt"


@pytest.mark.parametrize("iso, expected", [
    # Node's Intl (America/Los_Angeles) gives the same dates; both sides of each daylight-saving change.
    ("2026-03-08T09:59:00Z", "2026-03-08"), ("2026-03-08T10:00:00Z", "2026-03-08"),
    ("2026-11-01T08:59:00Z", "2026-11-01"), ("2026-11-01T09:00:00Z", "2026-11-01"),
    ("2026-12-13T07:59:00Z", "2026-12-12"), ("2026-12-13T08:00:00Z", "2026-12-13"),
    ("2026-07-04T06:59:00Z", "2026-07-03"), ("2026-07-04T07:00:00Z", "2026-07-04"),
    ("2027-03-14T07:59:00Z", "2027-03-13"), ("2027-03-14T08:00:00Z", "2027-03-14"),
])
def test_the_quota_day_is_the_pacific_date(iso, expected):
    from datetime import datetime
    assert pacific_date(int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)) == expected


class FakeTime:
    def __init__(self, start_ms):
        self.now = start_ms / 1000
        self.slept = []

    def clock(self):
        return self.now

    async def sleep(self, seconds):
        self.slept.append(seconds)
        self.now += seconds


def pacer(fake, ledger=None, **limits):
    return GeminiPacer("transcribe", ledger=ledger or UsageLedger(), clock=fake.clock, sleep=fake.sleep, **limits)


START = 1765612870000  # 2025-12-13 00:01:10 in Los Angeles


def test_the_shared_file_is_read_as_main_writes_it():
    ledger = UsageLedger(str(FIXTURE))
    fake = FakeTime(START)
    assert pacer(fake, ledger).used_today() == 2
    assert GeminiPacer("decision", ledger=ledger, clock=fake.clock).used_today() == 1
    window = [entry for entry in ledger.entries("transcribe", START - 60_000) if entry["t"] > START - 60_000]
    assert sum(entry["k"] for entry in window) == 7600


def test_requests_per_minute_are_spaced():
    fake = FakeTime(START)
    gate = pacer(fake, rpm=2)
    first = asyncio.run(gate.acquire(100))
    asyncio.run(gate.acquire(100))
    third = asyncio.run(gate.acquire(100))
    assert third >= first + 60_000


def test_tokens_per_minute_hold_the_next_part_until_the_minute_has_room():
    fake = FakeTime(START)
    gate = pacer(fake, tpm=10_000)
    first = asyncio.run(gate.acquire(7600))
    second = asyncio.run(gate.acquire(7600))
    assert second >= first + 60_000


def test_a_request_bigger_than_the_whole_limit_goes_alone_never_waits_forever():
    fake = FakeTime(START)
    gate = pacer(fake, tpm=5000)
    assert asyncio.run(gate.acquire(20_000)) == START
    later = asyncio.run(gate.acquire(20_000))
    assert START + 60_000 <= later <= START + 61_000


def test_a_used_day_stops_and_the_next_pacific_day_starts_fresh():
    fake = FakeTime(START)
    gate = pacer(fake, rpd=2)
    asyncio.run(gate.acquire(1))
    asyncio.run(gate.acquire(1))
    with pytest.raises(DailyLimitReached) as raised:
        asyncio.run(gate.acquire(1))
    assert raised.value.limit == 2
    fake.now += 24 * 60 * 60
    asyncio.run(gate.acquire(1))


def test_two_processes_share_one_count(tmp_path):
    path = str(tmp_path / "usage.log")
    fake = FakeTime(START)
    a, b = pacer(fake, UsageLedger(path), rpd=3), pacer(fake, UsageLedger(path), rpd=3)
    asyncio.run(a.acquire(1))
    asyncio.run(b.acquire(1))
    asyncio.run(a.acquire(1))
    with pytest.raises(DailyLimitReached):
        asyncio.run(b.acquire(1))
    assert a.used_today() == b.used_today() == 3


def test_googles_own_count_corrects_the_estimate(tmp_path):
    fake = FakeTime(START)
    gate = pacer(fake, UsageLedger(str(tmp_path / "usage.log")), tpm=10_000)
    sent = asyncio.run(gate.acquire(7600))
    asyncio.run(gate.correct(sent, 7600, 2000))
    # 2,000 used, so a second 7,600 fits in the same minute.
    assert asyncio.run(gate.acquire(7600)) == START


def test_without_limits_requests_go_at_once_but_are_still_counted():
    fake = FakeTime(START)
    gate = pacer(fake)
    for _ in range(5):
        assert asyncio.run(gate.acquire(100_000)) == START
    assert gate.used_today() == 5
    assert fake.slept == []


def test_cancelling_the_job_cancels_the_wait():
    fake = FakeTime(START)
    gate = GeminiPacer("transcribe", rpm=1, ledger=UsageLedger(), clock=fake.clock)

    async def run():
        await gate.acquire(1)
        waiting = asyncio.create_task(gate.acquire(1))
        await asyncio.sleep(0.05)
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting

    asyncio.run(asyncio.wait_for(run(), 5))


def test_the_lock_is_released_and_an_abandoned_or_stuck_one_never_stops_a_job(tmp_path):
    import os
    import time as clock
    path = str(tmp_path / "usage.log")
    lock = path + ".lock"
    gate = pacer(FakeTime(START), UsageLedger(path), rpd=10)
    asyncio.run(gate.acquire(1))
    assert not os.path.exists(lock), "released after each request"
    # Left by a process that died: older than a few seconds, it is taken over.
    open(lock, "w").close()
    old = clock.time() - 60
    os.utime(lock, (old, old))
    asyncio.run(gate.acquire(1))
    assert not os.path.exists(lock)
    # Held and fresh: after a second the request goes ahead without it.
    open(lock, "w").close()
    started = clock.monotonic()
    asyncio.run(gate.acquire(1))
    assert clock.monotonic() - started < 3
    assert gate.used_today() == 3


def test_a_file_that_cannot_be_written_never_stops_a_job(tmp_path):
    blocked = tmp_path / "folder-in-the-way"
    blocked.mkdir()
    gate = pacer(FakeTime(START), UsageLedger(str(blocked)))
    assert asyncio.run(gate.acquire(1)) == START


def test_entries_ignore_non_finite_huge_bool_and_negative_non_fix_counts(tmp_path):
    path = tmp_path / "usage.log"
    path.write_text("\n".join([
        "[]",
        "null",
        "123",
        '"text"',
        "true",
        f'{{"t":{START},"m":"transcribe","k":NaN}}',
        f'{{"t":{START},"m":"transcribe","k":Infinity}}',
        f'{{"t":{START},"m":"transcribe","k":-Infinity}}',
        f'{{"t":{START},"m":"transcribe","k":-50}}',
        f'{{"t":{START},"m":"transcribe","k":{10 ** 400}}}',
        f'{{"t":{START},"m":"transcribe","k":true}}',
        f'{{"t":{START},"m":"transcribe","k":-10,"fix":"yes"}}',
        f'{{"t":{START},"m":"transcribe","k":100}}',
        f'{{"t":{START},"m":"transcribe","k":-20,"fix":1}}',
    ]) + "\n", encoding="utf-8")
    rows = UsageLedger(str(path)).entries("transcribe", START - 60_000)
    assert [row["k"] for row in rows] == [100, -20]


def test_acquire_and_correct_guard_non_finite_tokens_and_estimated(tmp_path):
    path = tmp_path / "usage.log"
    ledger = UsageLedger(str(path))
    gate = pacer(FakeTime(START), ledger, tpm=10_000)
    for bad in (float("nan"), float("inf"), float("-inf"), True, -5, 10 ** 400):
        asyncio.run(gate.acquire(bad))
    asyncio.run(gate.correct(START, 7600, float("inf")))
    asyncio.run(gate.correct(START, float("nan"), 100))
    asyncio.run(gate.correct(START, 100, 10 ** 400))
    asyncio.run(gate.correct(START, 100, -1))
    asyncio.run(gate.correct(START, 100, True))
    ledger.append({"t": START, "m": "transcribe", "k": float("nan")})
    rows = ledger.entries("transcribe", START - 60_000)
    assert [row["k"] for row in rows] == [0, 0, 0, 0, 0, 0]
    mem = UsageLedger()
    row = {"t": START, "m": "transcribe", "k": 42}
    mem.append(row)
    row["k"] = 999
    mem.append({"t": START, "m": "transcribe", "k": float("nan")})
    assert [entry["k"] for entry in mem.entries("transcribe", START - 60_000)] == [42]


def test_lock_release_preserves_foreign_token(tmp_path):
    import os
    import time as clock
    path = tmp_path / "usage.log"
    lock = path.with_name("usage.log.lock")
    reap = path.with_name("usage.log.lock.reap")
    ledger = UsageLedger(str(path))

    async def run():
        async with ledger.locked():
            assert lock.exists()
            assert lock.read_bytes() != b""
            lock.write_bytes(b"foreign-owner-token")

    asyncio.run(run())
    assert lock.exists() and lock.read_bytes() == b"foreign-owner-token"
    # Stale lock + stale .reap both clear cleanly on takeover.
    old = clock.time() - 60
    os.utime(lock, (old, old))
    reap.write_bytes(b"")
    os.utime(reap, (old, old))
    asyncio.run(pacer(FakeTime(START), ledger, rpd=10).acquire(1))
    assert not lock.exists() and not reap.exists()
