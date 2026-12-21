"""Gemini Decision as the final review: a clip the AI review passes must also pass it, on the same checks."""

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


class _RawStream(httpx.AsyncByteStream):
    def __init__(self, data: bytes):
        self._data = data

    async def __aiter__(self):
        yield self._data

    async def aclose(self):
        pass


def mock_transport(handler):
    def wrapped(request):
        res = handler(request)
        if not res.is_stream_consumed:
            return res
        return httpx.Response(res.status_code, headers=res.headers, stream=_RawStream(res.content))
    return httpx.MockTransport(wrapped)


def service(handler, **options):
    return gd.GeminiDecisionService("AIza-test", transport=mock_transport(handler), **options)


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
    assert message.startswith("Gemini Decision") and "secret" not in message
    assert safe_failure_code(raised.value) == f"review.{reason}"
    failure = bridge_runner.describe_failure(message)
    assert "Gemini Decision" in failure["message"]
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
    """CoherenceReviewer.judge: the AI review first, then Gemini Decision for a clip it passed."""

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
        assert bridge_runner.describe_failure(message)["message"] == "Gemini Decision could not review the clips your AI review passed."

    def test_answers_that_keep_being_unusable_stop_the_job_instead_of_rejecting_every_clip(self):
        judge = service(lambda r: httpx.Response(200, json={"answers": {"not": "usable"}}))
        statuses = [asyncio.run(judge.evaluate({**STATE, "title": f"Clip {n}"}, CLIP_QUESTIONS))["status"] for n in range(2)]
        assert statuses == ["invalid_response", "invalid_response"]
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(judge.evaluate({**STATE, "title": "Clip 3"}, CLIP_QUESTIONS))
        assert raised.value.reason == "unusable"
        assert safe_processing_error(raised.value).startswith("Gemini Decision")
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
        assert all(q["id"].startswith("gemini_decision_") and q["prompt"].startswith("Gemini Decision: ") for q in shown)
        assert final_review_questions(None, None) == []
        from clip_engine.services.manual_editor import review_candidate
        judge, _ = self.gated(lambda: None)
        c = {"title": "Title", "ranges": [[0, 8000]], "scenes": [], "requires_visual_context": False}
        record = asyncio.run(review_candidate(c, judge))
        assert record["status"] == "success" and record["model"] == "gemini-decision-1" and c["review"]["decision"] == "passes"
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
        assert "Gemini Decision turned down" in message and "3 of 3" in message
        failure = bridge_runner.describe_failure(message)
        assert failure["message"] == "Gemini Decision turned down every clip your AI review passed."
        assert "Review by Gemini Decision" in failure["hint"]



# Gemini Decision as the only review (Jev off): CoherenceReviewer.decide_alone, the model choice, and the run's models.

SEGMENT = dict(start_time_ms=0, end_time_ms=8000, summary="Title", moment=None, skip_ranges_ms=[(4000, 5000)])


def alone(handler, model="gemini-decision-1"):
    """A reviewer whose only review is Gemini Decision: its Jev service and repairs must never be used."""
    judge, _ = reviewer()

    async def never(*args, **kwargs):
        raise AssertionError("Jev and repairs are never used when Gemini Decision reviews alone")

    judge.service.evaluate = never
    judge.repair = never
    judge.decision = gd.GeminiDecisionService("AIza-test", model=model, transport=mock_transport(handler))
    return judge


def recording(sent, low=None, status=200, body=None):
    def handler(request):
        payload = json.loads(request.content)
        sent.append(payload)
        return httpx.Response(status, json=body if body is not None else gemini_body(payload["questions"], low=low))
    return handler


class TestDecisionAlone:
    def test_a_clip_gemini_passes_is_kept_as_planned_with_one_request_and_no_jev(self):
        sent = []
        segment = SimpleNamespace(**SEGMENT)
        report = {}
        assert asyncio.run(alone(recording(sent)).decide_alone(segment, report)) is True
        assert len(sent) == 1 and set(sent[0]["questions"]) == set(CLIP_QUESTIONS) and sent[0]["model"] == "gemini-decision-1"
        trace = report["coherence"]
        attempt = trace["attempts"][-1]
        assert (trace["reviewer"], trace["status"], trace["accepted_interval"]) == ("gemini_decision", "accepted", [0, 8000])
        assert attempt["judgment"] is None and attempt["policy_judgment"] is None
        assert (attempt["reason"], attempt["decision"], attempt["decision_judgment"]["status"]) == ("approved", "accept", "success")
        # Its planned cuts stay: nothing is repaired or moved.
        assert (segment.start_time_ms, segment.end_time_ms, segment.skip_ranges_ms) == (0, 8000, [(4000, 5000)])

    def test_the_clip_is_read_as_it_will_be_made_with_its_planned_cuts_taken_out(self):
        from clip_engine.services.coherence_review import without_cuts
        assert without_cuts(0, 8000, [(4000, 5000)]) == [(0, 4000), (5000, 8000)]
        assert without_cuts(0, 8000, [(6000, 9000), (-50, 1000), (2000, 3000), (2500, 3500)]) == [(1000, 2000), (3500, 6000)]
        assert without_cuts(0, 8000, []) == [(0, 8000)] and without_cuts(0, 8000, None) == [(0, 8000)]
        assert without_cuts(0, 8000, [(0, 8000)]) == []
        sent = []
        report = {}
        assert asyncio.run(alone(recording(sent)).decide_alone(SimpleNamespace(**SEGMENT), report)) is True
        read = json.loads(sent[0]["input"])["retained_dialogue"]
        assert read.startswith("[source 0..4000 ms]") and "[EDIT JOIN]\n[source 5000..8000 ms]" in read
        assert report["coherence"]["attempts"][-1]["keeps"] == [[0, 4000], [5000, 8000]]
        assert (report["coherence"]["original_interval"], report["coherence"]["accepted_interval"]) == ([0, 8000], [0, 8000])

    def test_a_clip_gemini_turns_down_is_dropped_without_repairs(self):
        sent = []
        report = {}
        assert asyncio.run(alone(recording(sent, low="self_contained")).decide_alone(SimpleNamespace(**SEGMENT), report)) is False
        assert (report["coherence"]["status"], report["coherence"]["reason"]) == ("rejected", "decision_rejected")
        assert len(sent) == 1

    def test_a_clip_with_no_speech_is_turned_down_without_a_request(self):
        sent = []
        report = {}
        silent = SimpleNamespace(**{**SEGMENT, "start_time_ms": 20000, "end_time_ms": 30000})
        assert asyncio.run(alone(recording(sent)).decide_alone(silent, report)) is False
        assert report["coherence"]["reason"] == "missing_transcript" and sent == []
        assert "decision_judgment" not in report["coherence"]["attempts"][-1]

    def test_an_outage_turns_the_clip_down_unreviewed_and_never_passes_it(self):
        report = {}
        assert asyncio.run(alone(recording([], status=503, body={})).decide_alone(SimpleNamespace(**SEGMENT), report)) is False
        assert report["coherence"]["reason"] == "decision_unavailable"

    def test_too_much_text_is_not_sent_and_the_clip_is_turned_down(self, monkeypatch):
        monkeypatch.setattr(gd, "MAX_REQUEST_BYTES", 100)
        sent = []
        report = {}
        assert asyncio.run(alone(recording(sent)).decide_alone(SimpleNamespace(**SEGMENT), report)) is False
        assert report["coherence"]["reason"] == "request_size_limit" and sent == []

    def test_the_days_limit_stops_the_job(self):
        judge = alone(recording([], status=429, body={"error": {"code": "quota_exceeded"}}))
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(judge.decide_alone(SimpleNamespace(**SEGMENT), {}))
        assert raised.value.reason == "daily_limit"


def test_gemini_decision_2_is_sent_by_name_and_its_whole_range_answers_are_read():
    sent = []

    def certain(request):
        payload = json.loads(request.content)
        sent.append(payload)
        body = gemini_body(payload["questions"])
        for answer in body["answers"].values():
            if answer["type"] == "noul":
                answer["noul"] = 1.0  # Decision 2 answers on the whole 0-1 range; Decision 1 stays inside 0.01-0.99.
        return httpx.Response(200, json=body)

    report = {}
    assert asyncio.run(alone(certain, model="gemini-decision-2").decide_alone(SimpleNamespace(**SEGMENT), report)) is True
    assert sent[0]["model"] == "gemini-decision-2"
    assert report["coherence"]["attempts"][-1]["decision_judgment"]["model"] == "gemini-decision-2"

    def certain_no(request):
        payload = json.loads(request.content)
        body = gemini_body(payload["questions"])
        body["answers"]["self_contained"]["noul"] = 0.0
        return httpx.Response(200, json=body)

    report = {}
    assert asyncio.run(alone(certain_no, model="gemini-decision-2").decide_alone(SimpleNamespace(**SEGMENT), report)) is False
    # A 0 is read as an answer (turned down), not as an unreadable one.
    assert report["coherence"]["reason"] == "decision_rejected"
    # The settings choose the model; anything but Google's two reviews with Decision 1.
    chosen = gd.decision_for(SimpleNamespace(gemini_decision_enabled=True, gemini_api_key="AIza", gemini_decision_model="gemini-decision-2"))
    assert chosen.model == "gemini-decision-2"
    assert gd.decision_for(SimpleNamespace(gemini_decision_enabled=True, gemini_api_key="AIza")).model == "gemini-decision-1"
    assert gd.GeminiDecisionService("AIza", model="gemini-decision-9").model == "gemini-decision-1"


def test_each_send_is_listed_in_the_runs_models():
    from clip_engine.services.run_diagnostics import CURRENT, RunDiagnostics
    diagnostics = RunDiagnostics()
    token = CURRENT.set(diagnostics)
    try:
        ok = service(lambda r: httpx.Response(200, json=gemini_body(json.loads(r.content)["questions"])), model="gemini-decision-2")
        assert asyncio.run(ok.evaluate(STATE, CLIP_QUESTIONS))["status"] == "success"
        down = service(lambda r: httpx.Response(503, json={}), model="gemini-decision-2")
        assert asyncio.run(down.evaluate({**STATE, "title": "Another"}, CLIP_QUESTIONS))["status"] == "unavailable"
    finally:
        CURRENT.reset(token)
    row = next(r for r in diagnostics.snapshot()["models"] if r["model"] == "gemini-decision-2")
    # One send that answered, then a first try and three retries that didn't.
    assert (row["requests"], row["failed"], row["input_tokens"]) == (5, 4, 1200)


class TestNoClipsWhenGeminiDecisionReviewedAlone:
    @staticmethod
    def reports(*reasons):
        return [{"coherence": {"reviewer": "gemini_decision", "attempts": [{"judgment": None, "policy_judgment": None, "reason": reason,
                 **({"decision_judgment": {"status": "success" if reason == "decision_rejected" else "unavailable"}} if reason.startswith("decision") else {})}]}}
                for reason in reasons]

    @staticmethod
    def shown(message):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
        import bridge_runner
        return bridge_runner.describe_failure(message)

    def test_every_clip_turned_down(self):
        message = no_approved_clips_message(self.reports("decision_rejected", "decision_rejected", "decision_rejected"))
        assert "Gemini Decision turned down 3 of 3 candidates" in message
        assert "AI review" not in message and "Jev" not in message
        failure = self.shown(message)
        assert failure["message"] == "Gemini Decision didn't approve any clip."
        assert "Review by Gemini Decision" in failure["hint"] and "Jev" not in failure["hint"]

    def test_some_turned_down_and_some_unreadable(self):
        message = no_approved_clips_message(self.reports("decision_rejected", "decision_rejected", "missing_transcript"))
        assert "turned down 2 of 3 candidates and could not read 1 (no speech, or too long to send)" in message
        assert self.shown(message)["message"] == "Gemini Decision didn't approve any clip."

    def test_judged_clips_win_over_one_it_couldnt_review(self):
        # Nine judged on their merits and one outage: it did turn them down, so "retry later" would mislead.
        message = no_approved_clips_message(self.reports(*["decision_rejected"] * 9, "decision_unavailable"))
        assert "turned down 9 of 10 candidates and could not review 1" in message and "Retry later" not in message

    def test_an_outage_is_not_called_turned_down(self):
        message = no_approved_clips_message(self.reports("decision_unavailable", "missing_transcript"))
        assert "could not review 1 of 2 candidates" in message and "turned down" not in message
        assert self.shown(message)["message"] == "Gemini Decision could not review the clips."

    def test_nothing_could_be_read(self):
        message = no_approved_clips_message(self.reports("missing_transcript", "request_size_limit"))
        assert "could not read any of the 2 candidates" in message
        assert self.shown(message)["message"] == "Gemini Decision could not read any of the clips."


@pytest.mark.parametrize("case", ["keeps_some", "keeps_first", "turns_down_all", "daily_limit", "off", "both"])
def test_an_automatic_run_with_jev_off_is_reviewed_by_gemini_decision_alone(monkeypatch, tmp_path, case):
    from unittest.mock import AsyncMock
    from clip_engine.services import ai_clipping_pipeline as module
    from clip_engine.services.ai_clipping_pipeline import AIClippingPipeline, ClippingJobRequest, JobStatus
    from clip_engine.services.coherence_review import CoherenceReviewer
    from clip_engine.services.intelligence_planner import ClipPlanResponse, ClipPlanSegment
    from clip_engine.services.jev_service import JevService
    from clip_engine.services.rendering_service import RenderingService, RenderResult
    from clip_engine.services.transcription_service import TranscriptionResult, TranscriptSegment
    settings = module.get_settings()
    for name, value in {"local_mode": True, "jev_enabled": False, "openrouter_api_key": "fixture", "local_output_dir": str(tmp_path / "out"),
                        "gemini_decision_enabled": case != "off", "gemini_api_key": "AIza-test",
                        "gemini_decision_model": "both" if case == "both" else "gemini-decision-2", "gemini_decision_rpm": 0, "gemini_decision_tpm": 0,
                        # Both: one request a day for each model, counted in one usage file.
                        "gemini_decision_rpd": 1 if case == "both" else 0,
                        "gemini_usage_log": str(tmp_path / "usage.log") if case == "both" else ""}.items():
        monkeypatch.setattr(settings, name, value)
    monkeypatch.setattr(settings.__class__, "temp_directory", property(lambda self: str(tmp_path / "work")))
    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)

    async def no_jev(self, state, questions):
        if self.enabled:
            raise AssertionError("Jev is off: it must not be asked")
        return {"status": "disabled", "questions": questions, "answers": {}}

    monkeypatch.setattr(JevService, "evaluate", no_jev)
    monkeypatch.setattr(CoherenceReviewer, "repair", AsyncMock(side_effect=AssertionError("No repairs when Gemini Decision reviews alone")))
    monkeypatch.setattr(module.EditorialVision, "observe", AsyncMock(side_effect=AssertionError("No frame checks")))
    sent = []

    async def post(self, encoded):
        payload = json.loads(encoded)
        sent.append(payload)
        if case == "daily_limit":
            return 429, {"error": {"code": "quota_exceeded"}}
        low = "self_contained" if case == "turns_down_all" or (case == "keeps_some" and "[source 0..4000 ms]" in payload["input"]) else None
        return 200, gemini_body(payload["questions"], low=low)

    monkeypatch.setattr(gd.GeminiDecisionService, "_post", post)
    pipeline = AIClippingPipeline()
    source = SimpleNamespace(video_path=str(tmp_path / "source.mp4"), file_size_bytes=1,
                             metadata=SimpleNamespace(title="Synthetic source", duration_seconds=360, width=1920, height=1080))
    monkeypatch.setattr(pipeline.video_downloader, "download_video", AsyncMock(return_value=source))
    transcript = TranscriptionResult(segments=[TranscriptSegment(0, 20000, "A complete first idea."),
        TranscriptSegment(40000, 60000, "A complete second idea."), TranscriptSegment(80000, 100000, "A third idea.")], full_text="Source")
    monkeypatch.setattr(pipeline.transcription_service, "transcribe", AsyncMock(return_value=transcript))
    monkeypatch.setattr(pipeline.source_context_service, "build", AsyncMock(return_value={
        "status": "metadata_only", "source": {}, "brief": None, "research_status": "not_applicable",
        "citations": [], "cost_usd": 0, "cost_incomplete": False, "requests": []}))
    monkeypatch.setattr(pipeline.intelligence_planner, "plan_clips", AsyncMock(return_value=ClipPlanResponse(segments=[
        ClipPlanSegment(0, 11000, .9, skip_ranges_ms=[(4000, 5000)]), ClipPlanSegment(2000, 13000, .8),
        ClipPlanSegment(40000, 51000, .7), ClipPlanSegment(80000, 91000, .6)], total_clips=4)))
    rendered = []

    async def render(request):
        assert request.coherence_reviewer is None and request.editorial_service is None  # Render-time re-checks are Jev's.
        rendered.append(request)
        Path(request.output_path).write_bytes(b"fixture")
        return RenderResult(output_path=request.output_path, file_size_bytes=7, duration_ms=11000)

    monkeypatch.setattr(pipeline.rendering_service, "render_clip", AsyncMock(side_effect=render))
    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url="fixture.mp4", job_id="fixture",
                                                                   max_clips=3 if case == "both" else 2, auto_clip_count=False)))
    audit = json.loads((tmp_path / "out/fixture/edit_audit.json").read_text())
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
    import bridge_runner

    if case == "off":
        assert sent == [] and result.status == JobStatus.COMPLETED, result.error
        assert [c["report"]["coherence"]["reason"] for c in audit["candidates"][:3]] == ["disabled_by_user"] * 3
        return
    if case == "both":
        # Decision 2 reviews the first clip and its day is used; Decision 1 reviews the next and its day is used; the last is made
        # without review. The overlapping alternative of the kept first clip is never sent.
        assert result.status == JobStatus.COMPLETED, result.error
        assert [payload["model"] for payload in sent] == ["gemini-decision-2", "gemini-decision-1"]
        assert [c["status"] for c in audit["candidates"]] == ["rendered", "overlap_not_selected", "rendered", "rendered"]
        assert [r.start_time_ms for r in rendered] == [0, 40000, 80000]
        last = audit["candidates"][3]["report"]["coherence"]
        assert (last["status"], last["attempts"][-1]["reason"], last["attempts"][-1]["decision"], last["attempts"][-1]["decision_judgment"]["status"]) == (
            "accepted", "decision_limits_used", "accept", "limits_used")
        lines = [json.loads(line) for line in (tmp_path / "usage.log").read_text(encoding="utf-8").splitlines()]
        assert [line["m"] for line in lines if not line.get("fix")] == ["decision-2", "decision"]
        output = json.loads((tmp_path / "out/fixture/job_output.json").read_text())
        assert output["metrics"]["gemini_review"] == ("Gemini Decision checked 2 clips (1 with Decision 2, 1 with Decision 1). Today's Gemini "
                                                      "Decision limits were used, so 1 clip was kept without its review.")
        return
    assert all(payload["model"] == "gemini-decision-2" and set(payload["questions"]) == set(CLIP_QUESTIONS) for payload in sent)
    if case == "daily_limit":
        assert result.status == JobStatus.FAILED and rendered == [] and len(sent) == 1
        assert audit["outcome"] == "review_failed" and audit["gemini_decision_only"] is True
        assert bridge_runner.describe_failure(result.error)["message"] == "You've used today's Gemini Decision limit."
        return
    if case == "turns_down_all":
        assert result.status == JobStatus.FAILED and rendered == [] and audit["outcome"] == "no_approved_clips"
        assert len(sent) == 4
        assert bridge_runner.describe_failure(result.error)["message"] == "Gemini Decision didn't approve any clip."
        return
    assert result.status == JobStatus.COMPLETED, result.error
    if case == "keeps_first":
        # The first is kept, so its overlapping alternative is never sent (its edges can't move without Jev).
        assert len(sent) == 2 and all("[source 2000..13000 ms]" not in payload["input"] for payload in sent)
        assert [c["status"] for c in audit["candidates"]] == ["rendered", "overlap_not_selected", "rendered", "selection_limit"]
        assert audit["candidates"][1]["report"]["coherence"]["reason"] == "overlaps_a_chosen_clip"
        assert [r.start_time_ms for r in rendered] == [0, 40000] and rendered[0].skip_ranges_ms == [(4000, 5000)]
        return
    # The first is turned down, so its overlapping alternative is asked about and kept; the fourth isn't needed.
    assert len(sent) == 3
    # Gemini read the first clip as it would be made: its planned cut taken out, the join marked.
    first_read = json.loads(sent[0]["input"])["retained_dialogue"]
    assert first_read.startswith("[source 0..4000 ms]") and "[EDIT JOIN]\n[source 5000..11000 ms]" in first_read
    assert [c["status"] for c in audit["candidates"]] == ["rejected", "rendered", "rendered", "selection_limit"]
    assert [r.start_time_ms for r in rendered] == [2000, 40000]
    first = audit["candidates"][0]["report"]["coherence"]
    assert (first["reviewer"], first["reason"], first["attempts"][-1]["judgment"]) == ("gemini_decision", "decision_rejected", None)
    output = json.loads((tmp_path / "out/fixture/job_output.json").read_text())
    assert next(row for row in output["metrics"]["pipeline_stages"] if row["id"] == "reviewing")["state"] != "skipped"
    row = next(r for r in output["metrics"]["diagnostics"]["models"] if r["model"] == "gemini-decision-2")
    assert row["requests"] == 3 and row["failed"] == 0


def test_three_clips_in_a_row_without_an_answer_stop_the_job_instead_of_waiting_out_every_clip():
    assert gd.UNAVAILABLE_BEFORE_STOP == 3
    replies = []

    def flaky(request):
        replies.append(1)
        return httpx.Response(503, json={}) if len(replies) <= 4 or len(replies) > 5 else httpx.Response(200, json=gemini_body(json.loads(request.content)["questions"]))

    judge = service(flaky)
    assert asyncio.run(judge.evaluate({**STATE, "title": "One"}, CLIP_QUESTIONS))["status"] == "unavailable"  # Four tries, no answer.
    assert asyncio.run(judge.evaluate({**STATE, "title": "Two"}, CLIP_QUESTIONS))["status"] == "success"  # Answered: the count starts again.
    assert asyncio.run(judge.evaluate({**STATE, "title": "Three"}, CLIP_QUESTIONS))["status"] == "unavailable"
    assert asyncio.run(judge.evaluate({**STATE, "title": "Four"}, CLIP_QUESTIONS))["status"] == "unavailable"  # Two in a row: not yet.
    with pytest.raises(gd.GeminiDecisionError) as raised:
        asyncio.run(judge.evaluate({**STATE, "title": "Five"}, CLIP_QUESTIONS))  # The third in a row stops the job.
    assert raised.value.reason == "unavailable"
    message = safe_processing_error(raised.value)
    assert message == "Gemini Decision kept being unavailable" and safe_failure_code(raised.value) == "review.unavailable"
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
    import bridge_runner
    failure = bridge_runner.describe_failure(message)
    assert failure["message"] == "Gemini Decision kept being unavailable." and "Continue from transcript" in failure["hint"]
    # A refused request (400, as Google answers unsafe input) is an answer, not an outage: any number of them only reject their clips.
    refusing = service(lambda r: httpx.Response(400, json={"error": {"code": "safety"}}))
    assert [asyncio.run(refusing.evaluate({**STATE, "title": f"Unsafe {n}"}, CLIP_QUESTIONS))["status"] for n in range(4)] == ["rejected"] * 4


def answering(sent, model_status=None):
    """A handler that records which model was asked, and answers 200 unless model_status gives that model (status, code)."""
    def handler(request):
        payload = json.loads(request.content)
        sent.append(payload["model"])
        if model_status and payload["model"] in model_status:
            status, code = model_status[payload["model"]]
            return httpx.Response(status, json={"error": {"code": code}})
        return httpx.Response(200, json=gemini_body(payload["questions"]))
    return handler


def both(handler, **options):
    """Both, as decision_for builds it: Decision 2 first, then Decision 1."""
    return gd.FallbackDecision([service(handler, model="gemini-decision-2", **options), service(handler, model="gemini-decision-1", **options)])


class TestBoth:
    """Review by Gemini Decision set to Both: Decision 2, then Decision 1 when its day is used, then no review."""

    def test_decision_1_takes_over_the_same_clip_when_decision_2s_day_is_used_then_the_rest_are_made_without_review(self, tmp_path):
        log = str(tmp_path / "usage.log")
        sent = []
        judge = both(answering(sent), rpd=1, usage_log=log)
        first = asyncio.run(judge.evaluate({**STATE, "title": "One"}, CLIP_QUESTIONS))
        assert (first["status"], first["model"]) == ("success", "gemini-decision-2")
        second = asyncio.run(judge.evaluate({**STATE, "title": "Two"}, CLIP_QUESTIONS))  # Decision 2's day is used: Decision 1 answers it.
        assert (second["status"], second["model"]) == ("success", "gemini-decision-1")
        third = asyncio.run(judge.evaluate({**STATE, "title": "Three"}, CLIP_QUESTIONS))
        assert (third["status"], third["answers"], third["questions"]) == ("limits_used", {}, {})
        assert asyncio.run(judge.evaluate({**STATE, "title": "Four"}, CLIP_QUESTIONS))["status"] == "limits_used"
        # The used-up models were never sent anything more: the local count stopped them before any request.
        assert sent == ["gemini-decision-2", "gemini-decision-1"] and judge.exhausted
        assert judge.moved_on == [("gemini-decision-2", "daily_limit"), ("gemini-decision-1", "daily_limit")]
        lines = [json.loads(line) for line in Path(log).read_text(encoding="utf-8").splitlines()]
        assert [line["m"] for line in lines if not line.get("fix")] == ["decision-2", "decision"]

    def test_googles_own_daily_limit_moves_on_too_and_decision_2_isnt_asked_again(self):
        sent = []
        judge = both(answering(sent, {"gemini-decision-2": (429, "quota_exceeded")}))
        assert asyncio.run(judge.evaluate({**STATE, "title": "One"}, CLIP_QUESTIONS))["model"] == "gemini-decision-1"
        assert asyncio.run(judge.evaluate({**STATE, "title": "Two"}, CLIP_QUESTIONS))["model"] == "gemini-decision-1"
        assert sent == ["gemini-decision-2", "gemini-decision-1", "gemini-decision-1"]

    def test_a_key_that_cant_use_decision_2_moves_to_decision_1_but_without_decision_1_the_job_stops(self):
        sent = []
        judge = both(answering(sent, {"gemini-decision-2": (404, "model_not_found")}), rpd=1)
        assert asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))["model"] == "gemini-decision-1"
        # Decision 2's day was never used, so Decision 1's used day stops the job, as with Decision 1 alone: no clip goes
        # ahead unreviewed.
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(judge.evaluate({**STATE, "title": "Two"}, CLIP_QUESTIONS))
        assert raised.value.reason == "daily_limit" and not judge.exhausted
        assert sent == ["gemini-decision-2", "gemini-decision-1"]
        none = both(answering([], {"gemini-decision-2": (404, "model_not_found"), "gemini-decision-1": (404, "model_not_found")}))
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(none.evaluate(STATE, CLIP_QUESTIONS))
        assert raised.value.reason == "model_not_found"

    @pytest.mark.parametrize("status, code, reason", [(401, "authentication", "auth"), (402, "payment_required", "quota")])
    def test_a_refused_key_or_used_up_credit_still_stops_the_job_and_decision_1_isnt_asked(self, status, code, reason):
        sent = []
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(both(answering(sent, {"gemini-decision-2": (status, code)})).evaluate(STATE, CLIP_QUESTIONS))
        assert raised.value.reason == reason and sent == ["gemini-decision-2"]

    def test_google_not_answering_still_stops_the_job_and_doesnt_count_as_a_used_day(self):
        sent = []
        judge = both(answering(sent, {"gemini-decision-2": (503, "unavailable")}))
        for title in ("One", "Two"):
            assert asyncio.run(judge.evaluate({**STATE, "title": title}, CLIP_QUESTIONS))["status"] == "unavailable"
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(judge.evaluate({**STATE, "title": "Three"}, CLIP_QUESTIONS))
        assert raised.value.reason == "unavailable" and set(sent) == {"gemini-decision-2"} and judge.current == 0

    def test_three_clips_in_a_row_without_an_answer_stop_the_job_across_the_switch(self):
        # Decision 2 doesn't answer for two clips, then its day is used on the third, where Decision 1 doesn't answer either.
        sent = []
        replies = {"gemini-decision-2": 0}

        def handler(request):
            payload = json.loads(request.content)
            sent.append(payload["model"])
            if payload["model"] == "gemini-decision-2":
                replies["gemini-decision-2"] += 1
                if replies["gemini-decision-2"] > 8:  # Four tries for each of the first two clips.
                    return httpx.Response(429, json={"error": {"code": "quota_exceeded"}})
            return httpx.Response(503, json={})

        judge = both(handler)
        for title in ("One", "Two"):
            assert asyncio.run(judge.evaluate({**STATE, "title": title}, CLIP_QUESTIONS))["status"] == "unavailable"
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(judge.evaluate({**STATE, "title": "Three"}, CLIP_QUESTIONS))
        assert raised.value.reason == "unavailable" and "gemini-decision-1" in sent

    def test_decision_1s_unreadable_answers_still_stop_the_job_after_decision_2s_good_ones(self):
        sent = []

        def handler(request):
            payload = json.loads(request.content)
            sent.append(payload["model"])
            if payload["model"] == "gemini-decision-1":
                return httpx.Response(200, json={"answers": {"self_contained": {"type": "nonsense"}}})
            if sent.count("gemini-decision-2") > 2:  # Decision 2 answers two clips, then Google says its day is used.
                return httpx.Response(429, json={"error": {"code": "quota_exceeded"}})
            return httpx.Response(200, json=gemini_body(payload["questions"]))

        judge = both(handler)
        for title in ("One", "Two"):
            assert asyncio.run(judge.evaluate({**STATE, "title": title}, CLIP_QUESTIONS))["model"] == "gemini-decision-2"
        statuses = []
        with pytest.raises(gd.GeminiDecisionError) as raised:
            for n in range(10):
                statuses.append(asyncio.run(judge.evaluate({**STATE, "title": f"Later {n}"}, CLIP_QUESTIONS))["status"])
        assert raised.value.reason == "unusable" and statuses == ["invalid_response"] * (gd.UNUSABLE_BEFORE_STOP - 1)

    def test_one_chosen_model_still_stops_the_job_when_its_day_is_used(self):
        judge = service(answering([]), model="gemini-decision-2", rpd=1)
        asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))
        with pytest.raises(gd.GeminiDecisionError) as raised:
            asyncio.run(judge.evaluate({**STATE, "title": "Another"}, CLIP_QUESTIONS))
        assert raised.value.reason == "daily_limit"

    def test_each_model_has_its_own_count_and_decision_1_keeps_todays_earlier_lines(self, tmp_path):
        import time
        log = tmp_path / "usage.log"
        log.write_text(json.dumps({"t": int(time.time() * 1000), "m": "decision-2", "k": 900}) + "\n", encoding="utf-8")
        assert asyncio.run(service(answering([]), model="gemini-decision-1", rpd=1, usage_log=str(log)).evaluate(STATE, CLIP_QUESTIONS))["status"] == "success"
        with pytest.raises(gd.GeminiDecisionError):
            asyncio.run(service(answering([]), model="gemini-decision-2", rpd=1, usage_log=str(log)).evaluate(STATE, CLIP_QUESTIONS))
        # Decision 1's own line from before this change ("decision") still counts for it.
        with pytest.raises(gd.GeminiDecisionError):
            asyncio.run(service(answering([]), model="gemini-decision-1", rpd=1, usage_log=str(log)).evaluate({**STATE, "title": "Two"}, CLIP_QUESTIONS))

    def test_decision_for_builds_the_chosen_review(self):
        def chosen(model):
            return gd.decision_for(SimpleNamespace(gemini_decision_enabled=True, gemini_api_key="AIza-test", gemini_decision_model=model))
        fallback = chosen("both")
        assert isinstance(fallback, gd.FallbackDecision) and [s.model for s in fallback.services] == ["gemini-decision-2", "gemini-decision-1"]
        assert [s.pacer.model for s in fallback.services] == ["decision-2", "decision"]
        assert chosen("gemini-decision-2").model == "gemini-decision-2" and chosen("gemini-decision-1").model == "gemini-decision-1"
        # Anything else reviews with Decision 1, never with no review.
        assert isinstance(chosen("gemini-decision-9"), gd.GeminiDecisionService) and chosen("gemini-decision-9").model == "gemini-decision-1"

    def test_with_jev_on_and_both_days_used_jevs_verdict_stands(self):
        judge, _ = reviewer()
        judge.decision = both(answering([], {"gemini-decision-2": (429, "quota_exceeded"), "gemini-decision-1": (429, "quota_exceeded")}))
        report = {}
        assert asyncio.run(judge.judge("Title", KEEPS, report, "candidate")) is True
        attempt = report["coherence"]["attempts"][-1]
        assert attempt["decision"] == "accept" and attempt["decision_judgment"]["status"] == "limits_used"
        assert attempt["judgment"]["status"] == "success"  # Jev's own answers are on record.

    def test_reviewed_alone_and_both_days_used_the_clip_is_made_as_planned_even_without_speech(self):
        sent = []
        judge = alone(recording(sent))
        judge.decision = both(answering(sent, {"gemini-decision-2": (429, "quota_exceeded"), "gemini-decision-1": (429, "quota_exceeded")}))
        report = {}
        segment = SimpleNamespace(**SEGMENT)
        assert asyncio.run(judge.decide_alone(segment, report)) is True
        assert (report["coherence"]["status"], report["coherence"]["attempts"][-1]["reason"]) == ("accepted", "decision_limits_used")
        assert (segment.start_time_ms, segment.end_time_ms, segment.skip_ranges_ms) == (0, 8000, [(4000, 5000)])
        silent, report = SimpleNamespace(**{**SEGMENT, "start_time_ms": 20000, "end_time_ms": 30000}), {}
        assert asyncio.run(judge.decide_alone(silent, report)) is True and report["coherence"]["attempts"][-1]["reason"] == "decision_limits_used"
        assert sent == ["gemini-decision-2", "gemini-decision-1"]

    def test_the_clip_editor_says_gemini_didnt_check_a_clip_that_went_ahead_without_its_review(self):
        from clip_engine.services.manual_editor import final_review_questions
        rows = final_review_questions(gd.limits_used_record(), {"threshold": .5})
        assert [(row["id"], row["probability"], row["status"]) for row in rows] == [("gemini_decision_not_checked", None, "limits_used")]
        assert rows[0]["prompt"].startswith("Gemini Decision: not checked.") and rows[0]["threshold"] == .5


@pytest.mark.parametrize("make_response, expected_cached", [
    (lambda: httpx.Response(200, content=b"not json"), False),
    (lambda: httpx.Response(200, content=b"[]"), True),
    (lambda: httpx.Response(200, stream=_RawStream(b'{"answers":{}}'), headers={"content-encoding": "gzip"}), False),
    (lambda: httpx.Response(200, content=b"x" * (gd.MAX_RESPONSE_BYTES + 1)), False),
])
def test_http_200_bad_bodies_count_as_invalid_response_not_outage(make_response, expected_cached):
    calls = 0

    def handler(request):
        nonlocal calls
        calls += 1
        return make_response()

    judge = service(handler)
    first = asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))
    assert first["status"] == "invalid_response"
    assert judge.unusable == 1
    assert judge.outages == 0
    second = asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))
    assert second["status"] == "invalid_response"
    assert second["cache_hit"] is expected_cached
    assert calls == (1 if expected_cached else 2)


def test_post_uses_aiter_raw_instead_of_aiter_bytes(monkeypatch):
    def fail_aiter_bytes(self, *args, **kwargs):
        raise AssertionError("aiter_bytes must not be used")

    monkeypatch.setattr(httpx.Response, "aiter_bytes", fail_aiter_bytes)
    judge = service(lambda request: httpx.Response(200, json=gemini_body(json.loads(request.content)["questions"])))
    result = asyncio.run(judge.evaluate(STATE, CLIP_QUESTIONS))
    assert result["status"] == "success"


def test_fallback_does_not_leak_decision_2_http_200_parse_errors_into_outages():
    sent = []
    d2_calls = 0

    def handler(request):
        nonlocal d2_calls
        payload = json.loads(request.content)
        sent.append(payload["model"])
        if payload["model"] == "gemini-decision-2":
            d2_calls += 1
            if d2_calls > 2:
                return httpx.Response(429, json={"error": {"code": "quota_exceeded"}})
            return httpx.Response(200, content=b"not json")
        return httpx.Response(503, json={})

    judge = both(handler)
    assert asyncio.run(judge.evaluate({**STATE, "title": "One"}, CLIP_QUESTIONS))["status"] == "invalid_response"
    assert asyncio.run(judge.evaluate({**STATE, "title": "Two"}, CLIP_QUESTIONS))["status"] == "invalid_response"
    # Decision 1 sees its first 503 outage here; Decision 2's invalid HTTP 200 replies must not count as outages.
    third = asyncio.run(judge.evaluate({**STATE, "title": "Three"}, CLIP_QUESTIONS))
    assert third["status"] == "unavailable" and "gemini-decision-1" in sent


def test_the_runs_line_says_which_model_checked_how_many_and_how_many_were_made_without_review():
    from clip_engine.services.coherence_review import gemini_review_summary

    def candidate(status, *decisions):
        attempts = [{"stage": "candidate", "decision_judgment": {"status": s, "model": m}} for s, m in decisions]
        return {"status": status, "report": {"coherence": {"attempts": attempts}}}

    two, one = "gemini-decision-2", "gemini-decision-1"
    assert gemini_review_summary([candidate("rendered", ("success", two)), candidate("rejected", ("success", two))]) == \
        "Gemini Decision 2 checked 2 clips."
    assert gemini_review_summary([candidate("rendered", ("success", one)), candidate("rendered", ("success", two)),
                                  candidate("rendered", ("limits_used", "both")), candidate("rendered", ("limits_used", "both"))]) == (
        "Gemini Decision checked 2 clips (1 with Decision 2, 1 with Decision 1). Today's Gemini Decision limits were used, so 2 clips were kept "
        "without its review.")
    assert gemini_review_summary([candidate("rendered", ("limits_used", "both"))]) == \
        "Today's Gemini Decision limits were used, so 1 clip was kept without its review."
    # An Automatic candidate counts as kept once it is made; one that wasn't (an overlap) isn't counted.
    assert gemini_review_summary([candidate("rendered", ("limits_used", "both")), candidate("overlap_not_selected", ("limits_used", "both"))]) == \
        "Today's Gemini Decision limits were used, so 1 clip was kept without its review."
    # Review & edit: every prepared candidate is kept for editing (manual_editor.prepare_project's records).
    from clip_engine.services.coherence_review import gemini_review_line
    assert gemini_review_line([(True, {"status": "success", "model": one}), (True, gd.limits_used_record())]) == \
        "Gemini Decision 1 checked 1 clip. Today's Gemini Decision limits were used, so 1 clip was kept without its review."
    # Gemini didn't take part (Jev only, or the review off), or every request failed: no line.
    assert gemini_review_summary([candidate("rendered"), candidate("rejected", ("unavailable", one))]) is None
