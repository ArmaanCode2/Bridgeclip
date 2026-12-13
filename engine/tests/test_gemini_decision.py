"""Gemini Decision 1 as the final review: a clip the AI review passes must also pass it, on the same checks."""

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

import clip_engine.services.gemini_decision as gd

# Before anything else: no test here may reach the real Gemini API.
gd.DECISIONS_URL = "http://127.0.0.1:9/v1beta/decisions"

from clip_engine.error_policy import safe_failure_code, safe_processing_error  # noqa: E402
from clip_engine.services.coherence_review import CLIP_QUESTIONS, no_approved_clips_message  # noqa: E402
from tests.test_coherence_review import reviewer  # noqa: E402
from tests.test_editorial_context import response  # noqa: E402

KEEPS = [(0, 8000)]


@pytest.fixture(autouse=True)
def no_waits(monkeypatch):
    monkeypatch.setattr(gd, "_sleep", lambda seconds: asyncio.sleep(0))


def gemini_body(questions, low=None, block=False):
    if block:
        return {"answers": {}, "prompt_feedback": {"block_reason": "safety"}, "usage": {"total_input_tokens": 900}}
    answers = response(questions)["answers"]
    if low:
        answers[low]["noul"] = .2
    return {"answers": answers, "usage": {"total_input_tokens": 1200}}


def service(handler, **options):
    return gd.GeminiDecisionService("AIza-test", transport=httpx.MockTransport(handler), **options)


STATE = {"title": "The result", "retained_dialogue": "Here is the setup. The event happened.", "source_context": "untrusted page text"}


def test_the_request_is_googles_shape_with_the_key_in_its_header():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json=gemini_body(json.loads(request.content)["questions"]))

    record = asyncio.run(service(handler).evaluate(STATE, CLIP_QUESTIONS))
    assert record["status"] == "success" and record["judge"] == "gemini_decision"
    assert set(record["answers"]) == set(CLIP_QUESTIONS)
    request = seen[0]
    assert request.method == "POST" and request.url.path == "/v1beta/decisions"
    assert request.headers["x-goog-api-key"] == "AIza-test"
    body = json.loads(request.content)
    assert body["model"] == "gemini-decision-1"
    # The state as JSON text, without untrusted source context.
    state = json.loads(body["input"])
    assert state["retained_dialogue"] == STATE["retained_dialogue"] and "source_context" not in state
    sponsor = body["questions"]["not_sponsored"]
    assert sponsor["type"] == "noul" and sponsor["instructions"]
    assert set(sponsor["criteria"]) == {"true_description", "false_description"}
    assert body["questions"]["evidence"]["criteria"] == CLIP_QUESTIONS["evidence"]["criteria"]


def test_a_blocked_or_unreadable_answer_rejects_only_that_clip():
    blocked = asyncio.run(service(lambda r: httpx.Response(200, json=gemini_body(None, block=True))).evaluate(STATE, CLIP_QUESTIONS))
    assert blocked["status"] == "blocked"
    garbled = asyncio.run(service(lambda r: httpx.Response(200, json={"answers": {"x": 1}})).evaluate(STATE, CLIP_QUESTIONS))
    assert garbled["status"] == "invalid_response"
    refused = asyncio.run(service(lambda r: httpx.Response(400, json={"error": {"code": "invalid_request"}})).evaluate(STATE, CLIP_QUESTIONS))
    assert refused["status"] == "rejected"


@pytest.mark.parametrize("status, code, reason", [
    (401, "authentication", "auth"), (403, "permission_denied", "auth"), (404, "model_not_found", "model_not_found"),
    (429, "quota_exceeded", "daily_limit"), (402, "payment_required", "quota"),
])
def test_failures_every_clip_would_meet_stop_the_job_with_a_message_naming_gemini_decision_1(status, code, reason):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
    import bridge_runner
    with pytest.raises(gd.GeminiDecisionError) as raised:
        asyncio.run(service(lambda r: httpx.Response(status, json={"error": {"code": code, "message": "secret"}})).evaluate(STATE, CLIP_QUESTIONS))
    assert raised.value.reason == reason
    message = safe_processing_error(raised.value)
    assert message.startswith("Gemini Decision 1") and "secret" not in message
    assert safe_failure_code(raised.value) == f"review.{reason}"
    failure = bridge_runner.describe_failure(message)
    assert "Gemini Decision 1" in failure["message"]
    assert len(failure["hint"]) <= 300 and "/" not in failure["hint"] and "\\" not in failure["hint"]
    if reason == "daily_limit":
        assert "Continue from transcript" in failure["hint"]


def test_busy_replies_are_retried_and_a_lasting_outage_rejects_the_clip():
    replies = [httpx.Response(429, json={"error": {"code": "rate_limit_exceeded"}}), httpx.Response(503, json={})]
    calls = []

    def handler(request):
        calls.append(1)
        return replies.pop(0) if replies else httpx.Response(200, json=gemini_body(json.loads(request.content)["questions"]))

    assert asyncio.run(service(handler).evaluate(STATE, CLIP_QUESTIONS))["status"] == "success"
    assert len(calls) == 3
    down = asyncio.run(service(lambda r: httpx.Response(503, json={})).evaluate(STATE, CLIP_QUESTIONS))
    assert down["status"] == "unavailable" and down["attempts"] == len(gd.RETRY_WAITS) + 1


def test_the_persons_daily_limit_stops_the_job_and_every_request_is_counted(tmp_path):
    log = str(tmp_path / "usage.log")
    answer = lambda r: httpx.Response(200, json=gemini_body(json.loads(r.content)["questions"]))  # noqa: E731
    judge = service(answer, rpd=1, usage_log=log)
    assert asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))["status"] == "success"
    with pytest.raises(gd.GeminiDecisionError) as raised:
        asyncio.run(judge.evaluate({**STATE, "title": "Another clip"}, CLIP_QUESTIONS))
    assert raised.value.reason == "daily_limit"
    lines = [json.loads(line) for line in Path(log).read_text(encoding="utf-8").splitlines()]
    assert [line["m"] for line in lines if not line.get("fix")] == ["decision"]
    # Google's own count replaced the estimate.
    assert any(line.get("fix") for line in lines)


def test_the_same_clip_is_asked_once():
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(200, json=gemini_body(json.loads(request.content)["questions"]))

    judge = service(handler)
    asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))
    again = asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))
    assert again["cache_hit"] is True and len(calls) == 1


def test_it_runs_only_when_turned_on_with_a_gemini_key():
    assert gd.decision_for(SimpleNamespace()) is None
    judge = gd.decision_for(SimpleNamespace(gemini_decision_enabled=True, gemini_api_key="AIza", gemini_decision_rpm=200,
                                            gemini_decision_tpm=50_000, gemini_decision_rpd=10_000, gemini_usage_log=""))
    assert isinstance(judge, gd.GeminiDecisionService)
    assert (judge.pacer.rpm, judge.pacer.tpm, judge.pacer.rpd) == (200, 50_000, 10_000)


class TestTheGate:
    """CoherenceReviewer.judge: the AI review first, then Gemini Decision 1 for a clip it passed."""

    def gated(self, decide):
        first, first_calls = reviewer()
        asked = []

        def handler(request):
            questions = json.loads(request.content)["questions"]
            asked.append(questions)
            return httpx.Response(200, json=gemini_body(questions, low=decide()))

        first.decision = service(handler)
        return first, asked

    def test_a_clip_both_reviews_pass_is_kept_with_both_answers_on_record(self):
        judge, asked = self.gated(lambda: None)
        report = {}
        assert asyncio.run(judge.judge("Title", KEEPS, report, "candidate")) is True
        attempt = report["coherence"]["attempts"][-1]
        assert attempt["decision"] == "accept" and attempt["decision_judgment"]["status"] == "success"
        # All the clip's checks in one request.
        assert set(asked[0]) == set(CLIP_QUESTIONS)

    def test_a_clip_the_ai_passed_but_gemini_decision_1_doesnt_is_dropped_without_repairs(self):
        judge, _ = self.gated(lambda: "self_contained")

        async def no_repair(*args, **kwargs):
            raise AssertionError("a final-review rejection must not start a repair (it would call OpenRouter)")

        judge.repair = no_repair
        report = {}
        segment = SimpleNamespace(start_time_ms=0, end_time_ms=8000, summary="Title", moment=None, skip_ranges_ms=[])
        assert asyncio.run(judge.prepare(segment, report)) is False
        assert report["coherence"]["attempts"][-1]["reason"] == "decision_rejected"
        assert report["coherence"]["reason"] == "decision_rejected"

    def test_gemini_decision_1_is_never_asked_about_a_clip_the_ai_turned_down(self):
        first, _ = reviewer(decide=lambda state, questions: False)
        asked = []
        first.decision = service(lambda r: (asked.append(1), httpx.Response(200, json=gemini_body(json.loads(r.content)["questions"])))[1])
        assert asyncio.run(first.judge("Title", KEEPS, {}, "candidate")) is False
        assert asked == []

    def test_turned_off_the_review_is_as_before(self):
        first, _ = reviewer()
        assert first.decision is None
        report = {}
        assert asyncio.run(first.judge("Title", KEEPS, report, "candidate")) is True
        assert "decision_judgment" not in report["coherence"]["attempts"][-1]

    def test_only_the_candidate_check_goes_to_gemini_decision_1_never_the_render_time_rechecks(self):
        judge, asked = self.gated(lambda: None)
        for stage in ("final_edit", "natural_repair", "render_fallback"):
            report = {}
            assert asyncio.run(judge.judge("Title", KEEPS, report, stage)) is True
            assert "decision_judgment" not in report["coherence"]["attempts"][-1]
        assert asked == []

    def test_an_outage_is_not_a_verdict_and_is_never_called_turned_down(self):
        from clip_engine.services.coherence_review import turned_down_unreachable
        judge, _ = reviewer()
        judge.decision = service(lambda r: httpx.Response(503, json={}))
        report = {}
        assert asyncio.run(judge.judge("Title", KEEPS, report, "candidate")) is False
        assert report["coherence"]["attempts"][-1]["reason"] == "decision_unavailable"
        # It already waited out its retries: not sent round again at once (the AI review's outages are).
        report["coherence"]["status"] = "rejected"
        assert turned_down_unreachable(report) is False
        reports = [{"coherence": {"attempts": [{"judgment": {"status": "success"}, "policy_judgment": {"status": "success"},
                                                "decision_judgment": {"status": "unavailable"}, "reason": "decision_unavailable"}]}}]
        message = no_approved_clips_message(reports)
        assert "turned down" not in message and "could not review" in message
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
        import bridge_runner
        assert bridge_runner.describe_failure(message)["message"] == "Gemini Decision 1 could not review the clips your AI review passed."

    def test_answers_that_keep_being_unusable_stop_the_job_instead_of_rejecting_every_clip(self):
        judge = service(lambda r: httpx.Response(200, json={"answers": {"not": "usable"}}))
        statuses = [asyncio.run(judge.evaluate({**STATE, "title": f"Clip {n}"}, CLIP_QUESTIONS))["status"] for n in range(2)]
        assert statuses == ["invalid_response", "invalid_response"]
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(judge.evaluate({**STATE, "title": "Clip 3"}, CLIP_QUESTIONS))
        assert raised.value.reason == "unusable"
        assert safe_processing_error(raised.value).startswith("Gemini Decision 1")
        # Refused requests (Google refuses unsafe input with a 400) reject only their clips, however many.
        refusing = service(lambda r: httpx.Response(400, json={"error": {"code": "invalid_request"}}))
        assert [asyncio.run(refusing.evaluate({**STATE, "title": f"Unsafe {n}"}, CLIP_QUESTIONS))["status"] for n in range(5)] == ["rejected"] * 5
        # Once an answer was usable, a later odd one only rejects its clip.
        ok = {"n": 0}

        def mostly_good(request):
            ok["n"] += 1
            return httpx.Response(200, json=gemini_body(json.loads(request.content)["questions"]) if ok["n"] == 1 else {"answers": {}})

        steady = service(mostly_good)
        assert asyncio.run(steady.evaluate(STATE, CLIP_QUESTIONS))["status"] == "success"
        for n in range(4):
            assert asyncio.run(steady.evaluate({**STATE, "title": f"Odd {n}"}, CLIP_QUESTIONS))["status"] == "invalid_response"

    def test_turned_on_without_a_gemini_key_it_stops_when_a_clip_needs_it_never_passes_it_unchecked(self):
        missing = gd.decision_for(SimpleNamespace(gemini_decision_enabled=True, gemini_api_key=""))
        assert missing is not None
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(missing.evaluate(STATE, CLIP_QUESTIONS))
        assert raised.value.reason == "auth"

    def test_the_clip_editor_shows_gemini_decision_1s_answers_and_names_its_stops(self):
        from clip_engine.services.manual_editor import final_review_questions
        decision = {"status": "success", "questions": CLIP_QUESTIONS, "answers": response(CLIP_QUESTIONS)["answers"]}
        shown = final_review_questions(decision, None)
        assert len(shown) == len(CLIP_QUESTIONS)
        assert all(q["id"].startswith("gemini_decision_") and q["prompt"].startswith("Gemini Decision 1: ") for q in shown)
        assert final_review_questions(None, None) == []
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
        import editor_runner
        assert editor_runner.failure_code(gd.GeminiDecisionError("daily_limit")) == "gemini_decision"

    def test_the_days_limit_during_review_stops_the_job(self):
        judge, _ = reviewer()
        judge.decision = service(lambda r: httpx.Response(429, json={"error": {"code": "quota_exceeded"}}))
        with pytest.raises(gd.GeminiDecisionError):
            asyncio.run(judge.judge("Title", KEEPS, {}, "candidate"))

    def test_when_gemini_decision_1_turned_every_clip_down_the_job_says_so(self):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
        import bridge_runner
        reports = [{"coherence": {"attempts": [{"judgment": {"status": "success"}, "policy_judgment": {"status": "success"},
                                                "decision_judgment": {"status": "success"}, "reason": "decision_rejected"}]}} for _ in range(3)]
        message = no_approved_clips_message(reports)
        assert "Gemini Decision 1 turned down" in message and "3 of 3" in message
        failure = bridge_runner.describe_failure(message)
        assert failure["message"] == "Gemini Decision 1 turned down every clip your AI review passed."
        assert "Final review by Gemini Decision 1" in failure["hint"]
