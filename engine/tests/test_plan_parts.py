"""Finished parts of a long search are kept when others fail, and Continue asks only for the rest (BUG-210, BUG-255)."""

import json
import os
import re

import httpx
import pytest

from clip_engine.services import intelligence_planner as planner_module
from clip_engine.services.ai_client import AiClientError
from clip_engine.services.intelligence_planner import IntelligencePlanningError
from clip_engine.services.openrouter import OpenRouterError
from clip_engine.services.plan_parts import MAX_FILE_BYTES, PlanParts, fingerprint, read_parts
from clip_engine.services.source_context import saved_context
from tests.test_clip_selection import RoutingClient, no_sleep, part_span, plan, user_text  # noqa: F401 (a fixture)
from tests.test_planner import clip, completion, make_planner


def part_of(payload) -> int:
    return int(re.search(r"part (\d+) of", user_text(payload)).group(1))


class Service:
    """Answers each part with two clips from its middle, or fails it as `failing` says."""

    def __init__(self, failing=None):
        self.asked = []
        self.failing = failing or {}

    def __call__(self, payload):
        number = part_of(payload)
        self.asked.append(number)
        if number in self.failing:
            problem = self.failing[number]
            if isinstance(problem, Exception):
                raise problem
            return problem
        middle = sum(part_span(payload)) / 2
        return 200, completion(json.dumps({"insights": f"Part {number}", "clips": [
            clip(middle, middle + 30, (8,) * 5), clip(middle + 100, middle + 130, (7,) * 5)]}))


def run(service, store=None, seconds=5400, planner=None, **options):
    planner = planner or make_planner(clip_judge=False)
    planner._http_client = RoutingClient(service)
    return plan(planner, seconds, max_clips=8, saved_parts=store, **options)


def stored(path, earlier=None):
    def save(data):
        path.write_text(json.dumps(data), encoding="utf-8")
    return PlanParts(save, str(earlier) if earlier else None)


def test_a_part_that_times_out_costs_only_itself_and_is_asked_once(no_sleep):
    service = Service({2: httpx.ReadTimeout("slow")})
    result = run(service)
    assert sorted(service.asked) == [1, 2, 3, 4], "a request that may already be billed is not sent again"
    assert len(result.segments) == 6
    assert re.search(r"Part 2 of 4 \(\d+-\d+ min\) could not be searched: OpenRouter took too long to answer", result.insights)
    assert result.api_costs.cost_incomplete, "nobody knows what the lost request cost"


def test_after_two_timeouts_no_more_parts_are_asked(no_sleep, monkeypatch):
    # One request at a time, so the order is known.
    monkeypatch.setattr(planner_module, "provider_of", lambda _settings: "openai-compatible")
    service = Service({2: httpx.ReadTimeout("slow"), 3: httpx.ReadTimeout("slow")})
    result = run(service)
    assert service.asked == [1, 2, 3]
    assert len(result.segments) == 2
    assert result.insights.count("could not be searched: OpenRouter took too long to answer") == 3


def test_timeouts_with_answers_in_between_do_not_end_the_search(no_sleep, monkeypatch):
    monkeypatch.setattr(planner_module, "provider_of", lambda _settings: "openai-compatible")
    service = Service({1: httpx.ReadTimeout("slow"), 3: httpx.ReadTimeout("slow")})
    result = run(service)
    assert service.asked == [1, 2, 3, 4]
    assert len(result.segments) == 4


def test_when_every_part_times_out_the_job_says_so(no_sleep):
    service = Service({n: httpx.ReadTimeout("slow") for n in range(1, 5)})
    with pytest.raises(IntelligencePlanningError) as caught:
        run(service)
    assert caught.value.timed_out and len(service.asked) <= 3


def test_a_refused_part_costs_only_itself(no_sleep):
    service = Service({3: (403, {"error": {"message": "flagged"}})})
    assert len(run(service).segments) == 6
    # When nothing is answered at all, two refusals are enough to know.
    service = Service({n: (400, {"error": {"message": "no"}}) for n in range(1, 5)})
    with pytest.raises(IntelligencePlanningError):
        run(service)
    assert len(service.asked) <= 3


def test_a_wrong_key_still_stops_at_once(no_sleep, monkeypatch):
    monkeypatch.setattr(planner_module, "provider_of", lambda _settings: "openai-compatible")
    service = Service({2: (401, {"error": {"message": "bad key"}})})
    with pytest.raises(IntelligencePlanningError) as caught:
        run(service)
    assert service.asked == [1, 2] and caught.value.kind == "job"


@pytest.mark.parametrize("error,kind,again", [
    (AiClientError("x", reason="plan_limit"), "limit", False), (AiClientError("x", reason="agy_limit"), "limit", False),
    (AiClientError("x", reason="claude_timeout"), "part", False), (AiClientError("x", reason="too_long"), "part", False),
    (AiClientError("x", reason="auth"), "job", False), (AiClientError("x", reason="quota"), "job", False),
    (AiClientError("x", reason="model_not_found"), "job", False), (AiClientError("x", retryable=True, reason="network"), "passing", True),
    (OpenRouterError("x", retryable=True, openrouter_reason="timeout"), "part", False), (OpenRouterError("x", openrouter_reason="quota"), "job", False),
    (OpenRouterError("x", openrouter_reason="no_endpoint"), "job", False), (OpenRouterError("x", openrouter_reason="refused"), "part", False),
    (OpenRouterError("x", retryable=True, openrouter_reason="unavailable"), "passing", True),
    # A limit that asks for longer than a job waits meets every later part too: the job stops, Continue does the rest.
    (AiClientError("x", retryable=True, reason="rate_limit", retry_after=1800.0), "limit", False),
    (OpenRouterError("x", retryable=True, openrouter_reason="rate_limit", retry_after=1800.0), "limit", True),
    (OpenRouterError("x", retryable=True, openrouter_reason="rate_limit", retry_after=20.0), "passing", True),
])
def test_what_each_failure_means_for_the_other_parts(monkeypatch, error, kind, again):
    import asyncio

    async def fails(*_args, **_kwargs):
        raise error
    monkeypatch.setattr(planner_module, "chat_completion", fails)
    planner = make_planner()
    planner._http_client = RoutingClient(lambda _p: None)
    with pytest.raises(IntelligencePlanningError) as caught:
        asyncio.run(planner._call_openrouter("test/model", [{"role": "user", "content": "x"}]))
    assert (caught.value.kind, caught.value.retryable) == (kind, again)


class TestContinue:
    def stopped(self, tmp_path, monkeypatch, **options):
        """A run whose third part met the plan's limit, with parts 1 and 2 finished."""
        monkeypatch.setattr(planner_module, "provider_of", lambda _settings: "openai-compatible")
        real = planner_module.chat_completion

        async def limited(client, payload):
            if "part 3 of" in user_text(payload):
                raise AiClientError("Your Claude plan reached its usage limit", reason="plan_limit")
            return await real(client, payload)

        monkeypatch.setattr(planner_module, "chat_completion", limited)
        service = Service()
        with pytest.raises(IntelligencePlanningError) as caught:
            run(service, stored(tmp_path / "plan_parts.json"), **options)
        assert caught.value.kind == "limit" and service.asked == [1, 2]
        monkeypatch.setattr(planner_module, "chat_completion", real)
        return tmp_path / "plan_parts.json"

    def test_only_the_missing_parts_are_asked_for(self, tmp_path, monkeypatch, no_sleep):
        first = self.stopped(tmp_path, monkeypatch)
        service, second = Service(), tmp_path / "second.json"
        result = run(service, stored(second, first))
        assert service.asked == [3, 4]
        whole = run(Service())
        assert [(c.start_time_ms, c.end_time_ms, c.summary) for c in result.segments] == \
            [(c.start_time_ms, c.end_time_ms, c.summary) for c in whole.segments]
        # The new run's folder holds every part, so it can be continued in its turn.
        again = Service()
        run(again, stored(tmp_path / "third.json", second))
        assert again.asked == []

    @pytest.mark.parametrize("changed", [
        {"min_duration_seconds": 20}, {"clip_request": "the pricing debate"}, {"start_time_seconds": 10}, {"source_context": {"rule": "x", "brief": "y"}},
    ])
    def test_another_option_asks_for_every_part(self, tmp_path, monkeypatch, no_sleep, changed):
        first = self.stopped(tmp_path, monkeypatch)
        service = Service()
        run(service, stored(tmp_path / "second.json", first), **changed)
        assert 1 in service.asked and 2 in service.asked

    def test_another_model_asks_for_every_part(self, tmp_path, monkeypatch, no_sleep):
        first = self.stopped(tmp_path, monkeypatch)
        service = Service()
        run(service, stored(tmp_path / "second.json", first), planner=make_planner(clip_judge=False, planner_model="other/model"))
        assert service.asked == [1, 2, 3, 4]

    def test_a_continued_run_that_stops_before_it_plans_still_hands_everything_on(self, tmp_path, monkeypatch, no_sleep):
        # Stopped while it read chat or listened: its folder is the one the next Continue looks in.
        first = self.stopped(tmp_path, monkeypatch)
        second = tmp_path / "second.json"
        stored(second, first)
        # Continued with another model in between, and then with the first one again.
        third = tmp_path / "third.json"
        run(Service(), stored(third, second), planner=make_planner(clip_judge=False, planner_model="other/model"))
        service = Service()
        run(service, stored(tmp_path / "fourth.json", third))
        assert service.asked == [3, 4]

    def test_run_again_starts_from_nothing(self, tmp_path, monkeypatch, no_sleep):
        self.stopped(tmp_path, monkeypatch)
        service = Service()
        run(service, stored(tmp_path / "plan_parts.json"))
        assert service.asked == [1, 2, 3, 4]

    def test_picks_that_led_to_no_clip_are_not_used_again(self, tmp_path, no_sleep):
        path = tmp_path / "plan_parts.json"
        empty = lambda _payload: (200, completion(json.dumps({"insights": "", "clips": []})))  # noqa: E731
        assert run(empty, stored(path), seconds=300).segments == []
        assert read_parts(str(path)) == {}

    def test_a_short_video_keeps_its_picks_too(self, tmp_path, no_sleep):
        asked = []

        def one(payload):
            asked.append(payload)
            return 200, completion(json.dumps({"insights": "x", "clips": [clip(10, 40), clip(100, 130)]}))

        path = tmp_path / "plan_parts.json"
        first = run(one, stored(path), seconds=300)
        second = run(one, stored(tmp_path / "second.json", path), seconds=300)
        assert len(asked) == 1
        assert [c.start_time_ms for c in first.segments] == [c.start_time_ms for c in second.segments]


class TestSavedFile:
    KEY = "a" * 64

    def write(self, path, value):
        path.write_text(value if isinstance(value, str) else json.dumps(value), encoding="utf-8")
        return read_parts(str(path))

    def test_a_good_file_is_read(self, tmp_path):
        assert self.write(tmp_path / "p.json", {"version": 1, "parts": {self.KEY: {"clips": [{"start_time": 1}], "insights": None}}}) \
            == {self.KEY: ([{"start_time": 1}], None)}

    @pytest.mark.parametrize("value", [
        "{", "[]", {"version": 2, "parts": {}}, {"version": 1, "parts": []}, {"version": 1, "parts": {"short": {"clips": [], "insights": None}}},
        {"version": 1, "parts": {"a" * 64: {"clips": "x", "insights": None}}}, {"version": 1, "parts": {"a" * 64: {"clips": [1], "insights": None}}},
        {"version": 1, "parts": {"a" * 64: {"clips": [], "insights": 5}}}, {"version": 1, "parts": {"a" * 64: None}},
    ])
    def test_anything_else_counts_as_no_picks(self, tmp_path, value):
        assert self.write(tmp_path / "p.json", value) == {}

    def test_a_missing_huge_or_odd_file_counts_as_no_picks(self, tmp_path):
        assert read_parts(None) == read_parts(str(tmp_path / "none.json")) == read_parts(str(tmp_path)) == {}
        big = tmp_path / "big.json"
        big.write_bytes(b" " * (MAX_FILE_BYTES + 1))
        assert read_parts(str(big)) == {}

    def test_when_it_is_full_the_oldest_picks_go(self, monkeypatch):
        from clip_engine.services import plan_parts
        monkeypatch.setattr(plan_parts, "MAX_PARTS", 2)
        store = PlanParts(lambda _data: None)
        for number in range(3):
            store.put(str(number) * 64, [{"n": number}], None)
        assert [store.get(str(number) * 64) for number in range(3)] == [None, ([{"n": 1}], None), ([{"n": 2}], None)]

    def test_a_failed_save_never_fails_the_plan(self):
        def fails(_data):
            raise OSError("full")
        store = PlanParts(fails)
        store.put(self.KEY, [], None)

    def test_the_fingerprint_follows_the_texts_and_options_not_the_pictures(self):
        text = [{"role": "system", "content": "rules"}, {"role": "user", "content": [{"type": "text", "text": "words"}]}]
        pictured = [text[0], {"role": "user", "content": [{"type": "text", "text": "words"}, {"type": "image_url", "image_url": {"url": "data:x"}}]}]
        assert fingerprint(text, {"model": "a"}) == fingerprint(pictured, {"model": "a"})
        assert len({fingerprint(text, {"model": "a"}), fingerprint(text, {"model": "b"}), fingerprint(text[:1], {"model": "a"})}) == 3


class TestEarlierBackground:
    from types import SimpleNamespace
    METADATA = SimpleNamespace(title="A talk", description="About tea", channel="Tea", uploader="Tea", channel_id="1", upload_date="20260101",
                               source_type="youtube")
    BRIEF = {"summary": "s", "channel_summary": "c", "format": "f", "topics": ["tea"], "perspectives": [], "clip_guidance": [],
             "uncertainties": [], "vocabulary": ["Tea"], "background": []}

    def saved(self, tmp_path, **changes):
        from clip_engine.services.source_context import metadata_for_context
        record = {"version": 1, "status": "ready", "source": metadata_for_context(self.METADATA), "brief": self.BRIEF, "citations": [],
                  "research_status": "completed", "created_at": "2026-12-23T00:00:00+00:00", "requests": [{"status": "success"}],
                  "cost_usd": 0.02, "cost_incomplete": False, **changes}
        path = tmp_path / "source_context.json"
        path.write_text(json.dumps(record), encoding="utf-8")
        return str(path)

    def test_the_same_brief_is_used_and_not_paid_for_again(self, tmp_path):
        record = saved_context(self.saved(tmp_path), self.METADATA, True)
        assert record["brief"] == self.BRIEF and record["research_status"] == "completed"
        assert record["cost_usd"] == 0.0 and record["requests"] == []

    def test_another_video_setting_or_shape_makes_a_new_one(self, tmp_path):
        assert saved_context(self.saved(tmp_path), self.METADATA, False) is None
        assert saved_context(self.saved(tmp_path, source={"title": "Another"}), self.METADATA, True) is None
        assert saved_context(self.saved(tmp_path, brief={"summary": "only"}), self.METADATA, True) is None
        assert saved_context(self.saved(tmp_path, version=2), self.METADATA, True) is None
        assert saved_context(os.path.join(str(tmp_path), "missing.json"), self.METADATA, True) is None
