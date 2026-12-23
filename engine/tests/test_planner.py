"""
Offline tests for the clip planner's request building, response parsing,
scoring, retry classification and clip finalization. No network calls.
"""

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from clip_engine.config import Settings
from clip_engine.services.intelligence_planner import (
    CLIP_PLAN_SCHEMA,
    ClipPlanSegment,
    IntelligencePlannerService,
    IntelligencePlanningError,
    RUBRIC_DIMENSIONS,
)
from clip_engine.services.transcription_service import (
    TranscriptSegment,
    TranscriptWord,
    TranscriptionResult,
)


def make_planner(**overrides) -> IntelligencePlannerService:
    """A planner on test settings. The clip judge is off unless a test turns it on (test_clip_judge.py)."""
    planner = IntelligencePlannerService()
    planner.settings = Settings(_env_file=None, openrouter_api_key="test", **{"clip_judge": False, **overrides})
    return planner


def make_transcript(seconds: int = 300) -> TranscriptionResult:
    segments = []
    for start in range(0, seconds, 5):
        words = [
            TranscriptWord(word=f"word{start}", start_time_ms=start * 1000, end_time_ms=start * 1000 + 2000),
            TranscriptWord(word="end.", start_time_ms=start * 1000 + 2000, end_time_ms=start * 1000 + 4500),
        ]
        segments.append(TranscriptSegment(
            start_time_ms=start * 1000,
            end_time_ms=start * 1000 + 4500,
            text=f"word{start} end.",
            speaker_label="S1" if (start // 5) % 2 == 0 else "S2",
            words=words,
            audio_events=["(laughter)"] if start == 60 else [],
        ))
    return TranscriptionResult(segments=segments, full_text="", duration_seconds=seconds)


def completion(content, model="google/test-model", cost=0.0123, finish_reason="stop"):
    return {
        "model": model,
        "choices": [{"message": {"content": content}, "finish_reason": finish_reason}],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 200, "total_tokens": 1200, "cost": cost},
    }


def clip(start, end, scores=(8, 8, 8, 8, 8), summary="Great Title Here"):
    return {
        "start_time": start,
        "end_time": end,
        "summary": summary,
        "scores": dict(zip(("hook", "standalone", "arc", "quotability", "ending"), scores)),
        "tags": ["tag"],
    }


class TestRequestPayload:
    def test_advanced_uses_selected_model_limit_and_provider_reasoning_defaults(self):
        planner = make_planner(clipping_mode="advanced", planner_model="custom/model", planner_max_output_tokens=8192)
        payload = planner._build_request_payload(planner.settings.planner_model, planner.settings.get_planner_fallback_models(), [])
        assert payload["model"] == "custom/model"
        assert payload["max_tokens"] == 8192
        assert "models" not in payload
        assert "reasoning" not in payload
        assert "temperature" not in payload
        assert payload["response_format"]["type"] == "json_schema"

    @pytest.mark.parametrize("jev_enabled", [False, True])
    def test_default_planner_is_opus_with_cross_vendor_fallbacks(self, monkeypatch, jev_enabled):
        for name in ("PLANNER_MODEL", "PLANNER_FALLBACK_MODELS", "CLIPPING_MODE"):
            monkeypatch.delenv(name, raising=False)
        planner = make_planner(jev_enabled=jev_enabled)
        fallbacks = planner.settings.get_planner_fallback_models()
        payload = planner._build_request_payload(planner.settings.planner_model, fallbacks, [])
        # Jev review mode uses the same planner; the fallback chain is never empty.
        assert payload["model"] == "anthropic/claude-opus-5.5"
        assert payload["models"] == ["google/gemini-3.8-flash", "openai/gpt-6-sol"]
        assert payload["reasoning"] == {"effort": "medium", "exclude": True}

    def test_reasoning_payload_uses_schema_fallbacks_and_no_temperature(self):
        planner = make_planner(
            planner_model="primary/model",
            planner_fallback_models="fallback/one, primary/model ,fallback/two",
            planner_reasoning_effort="high",
        )
        fallbacks = planner.settings.get_planner_fallback_models()
        payload = planner._build_request_payload("primary/model", fallbacks, [])

        assert fallbacks == ["fallback/one", "fallback/two"]
        assert payload["models"] == ["fallback/one", "fallback/two"]
        assert payload["reasoning"] == {"effort": "high", "exclude": True}
        assert "temperature" not in payload
        assert payload["response_format"]["json_schema"]["schema"] is CLIP_PLAN_SCHEMA
        assert payload["response_format"]["json_schema"]["strict"] is True
        assert payload["provider"] == {"require_parameters": True}

    def test_reasoning_none_sends_temperature_instead(self):
        planner = make_planner(planner_reasoning_effort="none")
        payload = planner._build_request_payload("m", [], [])
        assert "reasoning" not in payload
        assert payload["temperature"] == 0.2
        assert "models" not in payload

    def test_schema_is_strict_compatible(self):
        """Strict structured outputs require every property to be required."""
        def walk(node):
            if node.get("type") == "object":
                assert node["additionalProperties"] is False
                assert set(node["required"]) == set(node["properties"])
                for child in node["properties"].values():
                    walk(child)
            if node.get("type") == "array":
                walk(node["items"])
        walk(CLIP_PLAN_SCHEMA)


class TestTranscriptFormatting:
    def test_includes_speakers_and_audio_events(self):
        planner = make_planner()
        text = planner._build_transcript_text(make_transcript(70).segments)
        assert "[0.0 - 4.5] (S1) word0 end." in text
        assert "[60.0 - 64.5] (S1) word60 end. (laughter)" in text

    def test_text_only_messages_do_not_mention_frames(self):
        planner = make_planner()
        segs = make_transcript(30).segments
        messages = planner._build_vision_messages("sys", "transcript", [], 3, segs)
        user_text = " ".join(part["text"] for part in messages[1]["content"])
        assert "frame" not in user_text.lower()


class TestScoring:
    def test_scores_are_averaged(self):
        assert IntelligencePlannerService._score_clip(clip(0, 30, (10, 8, 6, 4, 2))) == 0.6

    def test_scores_are_clamped(self):
        assert IntelligencePlannerService._score_clip(clip(0, 30, (15, 15, 15, 15, 15))) == 1.0

    def test_legacy_virality_score_fallback(self):
        assert IntelligencePlannerService._score_clip({"virality_score": 0.7}) == 0.7
        assert IntelligencePlannerService._score_clip({}) == 0.5


class TestFinalizeClips:
    def test_drops_overlaps_keeps_best_and_caps(self):
        planner = make_planner()
        clips = [
            ClipPlanSegment(start_time_ms=0, end_time_ms=30000, virality_score=0.6),
            ClipPlanSegment(start_time_ms=10000, end_time_ms=40000, virality_score=0.9),  # overlaps both
            ClipPlanSegment(start_time_ms=60000, end_time_ms=90000, virality_score=0.7),
            ClipPlanSegment(start_time_ms=100000, end_time_ms=130000, virality_score=0.5),
        ]
        kept = planner._finalize_clips(clips, clip_count=2)
        assert [c.virality_score for c in kept] == [0.9, 0.7]

    def test_small_overlap_is_allowed(self):
        planner = make_planner()
        clips = [
            ClipPlanSegment(start_time_ms=0, end_time_ms=30000, virality_score=0.8),
            ClipPlanSegment(start_time_ms=26000, end_time_ms=56000, virality_score=0.7),
        ]
        assert len(planner._finalize_clips(clips, clip_count=5)) == 2


class TestParsing:
    def test_empty_content_is_retryable(self):
        planner = make_planner()
        planner._current_transcript = []
        with pytest.raises(IntelligencePlanningError) as exc:
            planner._parse_clip_plan_response(completion(None, finish_reason="length"))
        assert exc.value.retryable

    def test_malformed_json_is_retryable(self):
        planner = make_planner()
        planner._current_transcript = []
        with pytest.raises(IntelligencePlanningError) as exc:
            planner._parse_clip_plan_response(completion("not json at all"))
        assert exc.value.retryable

    def test_json_wrapped_in_prose_is_extracted(self):
        planner = make_planner()
        planner._current_transcript = []
        plan = planner._parse_clip_plan_response(completion('Plan: {"insights": "ok", "clips": []} done'))
        assert plan.insights == "ok" and plan.segments == []

    @pytest.mark.parametrize("reply", ['{"insights": "nothing here"}', '{"clips": null}', '{"clips": {"start_time": 1}}', '"clips"', "7"])
    def test_a_reply_without_a_list_of_clips_is_asked_again(self, reply):
        """BUG-315: it was read as "no clips found"."""
        planner = make_planner()
        planner._current_transcript = []
        with pytest.raises(IntelligencePlanningError) as exc:
            planner._parse_clip_plan_response(completion(reply))
        assert exc.value.retryable and exc.value.unusable_reply

    def test_a_chat_moment_without_a_list_of_clips_holds_nothing(self):
        planner = make_planner()
        planner._current_transcript = []
        planner._chat_moment = {"reaction_at_seconds": 5}
        assert planner._parse_clip_plan_response(completion('{"insights": "nothing here"}')).segments == []
        with pytest.raises(IntelligencePlanningError):
            planner._parse_clip_plan_response(completion('{"clips": null}'))

    def test_scores_out_of_100_are_read_as_such_for_the_whole_reply(self):
        """BUG-315: they gave every clip full marks. A low one there (7 of 100) must not read as 7 of 10."""
        usable = IntelligencePlannerService._with_usable_scores

        def rated(score, **extra):
            return {"start_time": 0, "end_time": 20, "scores": dict.fromkeys(RUBRIC_DIMENSIONS, score), **extra}

        assert usable([rated(85), rated(7), "odd"]) == [
            {"start_time": 0, "end_time": 20, "virality_score": 0.85}, {"start_time": 0, "end_time": 20, "virality_score": 0.07}, "odd"]
        # On our scale nothing is touched, whatever else the model adds.
        ours = [rated(7, virality_score=92), rated(11), {"start_time": 1, "virality_score": 0.7}]
        assert usable(ours) is ours
        # On no scale we know the picks stay, unscored.
        assert usable([rated(700), rated(8)]) == [{"start_time": 0, "end_time": 20}] * 2
        # A whole score instead of the rubric, as text too.
        assert usable([{"start_time": 1, "virality_score": "92"}, {"start_time": 2, "virality_score": 7}]) == [
            {"start_time": 1, "virality_score": 0.92}, {"start_time": 2, "virality_score": 0.07}]
        assert usable([{"start_time": 1, "virality_score": 8}]) == [{"start_time": 1, "virality_score": 0.8}]
        # One odd number doesn't move the scale: an eager 1.05 of 1, a 10.5 of 10, or a stray 85 among sevens.
        eager = [{"start_time": 1, "virality_score": 0.9}, {"start_time": 2, "virality_score": 1.05}]
        assert usable(eager) is eager
        assert usable([{"start_time": 1, "virality_score": 9}, {"start_time": 2, "virality_score": 10.5}]) == [
            {"start_time": 1, "virality_score": 0.9}, {"start_time": 2, "virality_score": 1.0}]
        stray = [rated(7), rated(8)]
        stray[0]["scores"][RUBRIC_DIMENSIONS[0]] = 85
        assert usable(stray) is stray and IntelligencePlannerService._score_clip(stray[0]) == 0.76

    def test_unclosed_hostile_json_fails_in_linear_time(self):
        import time

        planner = make_planner()
        planner._current_transcript = []
        started = time.perf_counter()
        with pytest.raises(IntelligencePlanningError):
            planner._parse_clip_plan_response(completion('{"insights": "' + "{" * 50_000))
        assert time.perf_counter() - started < 5


class FakeClient(httpx.AsyncClient):
    """Exercise the actual streaming client against queued offline responses."""

    def __init__(self, responses):
        self.responses = list(responses)
        self.payloads = []

        class Body(httpx.AsyncByteStream):
            def __init__(self, body):
                self.body = body
            async def __aiter__(self):
                yield json.dumps(self.body).encode()

        async def handle(request):
            self.payloads.append(json.loads(request.content))
            item = self.responses.pop(0)
            if isinstance(item, Exception):
                raise item
            status, body, *headers = item
            return httpx.Response(status, stream=Body(body), headers=headers[0] if headers else None)

        super().__init__(base_url="https://example.invalid", transport=httpx.MockTransport(handle))


@pytest.fixture
def no_sleep(monkeypatch):
    async def instant(_):
        return None
    monkeypatch.setattr("clip_engine.services.intelligence_planner.asyncio.sleep", instant)


@pytest.fixture
def sleeps(monkeypatch):
    """Records each wait between planner attempts instead of waiting."""
    waited = []
    async def record(seconds):
        waited.append(seconds)
    monkeypatch.setattr("clip_engine.services.intelligence_planner.asyncio.sleep", record)
    return waited


class TestPlanClips:
    def test_advanced_text_only_model_explains_silent_video_incompatibility(self):
        from clip_engine.services.intelligence_planner import VisualPlanningUnsupportedError
        from clip_engine.error_policy import safe_processing_error, safe_failure_code
        planner = make_planner(clipping_mode="advanced", planner_supports_images=False)
        with pytest.raises(VisualPlanningUnsupportedError) as failure:
            asyncio.run(planner.plan_clips(
                transcript_result=TranscriptionResult(segments=[], full_text="", duration_seconds=300),
                video_metadata=SimpleNamespace(duration_seconds=300), max_clips=3, auto_clip_count=False,
                min_duration_seconds=15, max_duration_seconds=60,
                frames=[SimpleNamespace(timestamp_ms=time) for time in (0, 10000, 20000)],
            ))
        assert safe_processing_error(failure.value) == "Selected planner requires a video with speech"
        assert safe_failure_code(failure.value) == "planning.images_unsupported"

    def test_a_silent_video_on_the_claude_plan_says_read_images_is_off(self):
        from clip_engine.error_policy import safe_failure_code, safe_processing_error
        from clip_engine.services.ai_client import AiClientError
        planner = make_planner(ai_provider="claude-plan", claude_plan_vision=False)
        with pytest.raises(AiClientError) as failure:
            asyncio.run(planner.plan_clips(
                transcript_result=TranscriptionResult(segments=[], full_text="", duration_seconds=300),
                video_metadata=SimpleNamespace(duration_seconds=300), max_clips=3, auto_clip_count=False,
                min_duration_seconds=15, max_duration_seconds=60,
                frames=[SimpleNamespace(timestamp_ms=time) for time in (0, 10000, 20000)],
            ))
        assert safe_processing_error(failure.value) == "Read images is off for your Claude plan"
        assert safe_failure_code(failure.value) == "planning.ai_images_off"

    def test_advanced_cost_estimate_uses_selected_model_catalog_price(self, no_sleep):
        planner = make_planner(clipping_mode="advanced", planner_model="custom/model", planner_input_price=0.000001, planner_output_price=0.000005)
        result = self._plan(planner, [(200, completion(json.dumps({"clips": [clip(10, 40)]}), model="custom/model", cost=None))])
        assert result.api_costs.estimated_cost_usd == 0.002
        assert not result.api_costs.cost_incomplete

    def _plan(self, planner, responses):
        planner._http_client = FakeClient(responses)
        return asyncio.run(planner.plan_clips(
            transcript_result=make_transcript(300),
            video_metadata=SimpleNamespace(duration_seconds=300),
            max_clips=3,
            auto_clip_count=False,
            min_duration_seconds=15,
            max_duration_seconds=60,
        ))

    def test_one_malformed_pick_is_skipped_and_the_rest_kept_in_one_attempt(self, no_sleep):
        """BUG-041: a pick with a string or null time failed the whole reply, and then its retries."""
        planner = make_planner()
        reply = {"clips": [
            clip(10, 40),
            {**clip(100, 140), "start_time": "12:30"},
            {**clip(150, 190), "end_time": None},
            {**clip(200, 240), "start_time": True},
            {**clip(245, 280), "end_time": float("inf")},
            "not an object",
            {**clip(60, 90), "tags": [2024, " ai ", "", None, {"x": 1}, "x" * 200, "ai"]},
        ]}
        planner._http_client = FakeClient([(200, completion(json.dumps(reply)))])
        result = asyncio.run(planner.plan_clips(
            transcript_result=make_transcript(300), video_metadata=SimpleNamespace(duration_seconds=300),
            max_clips=3, auto_clip_count=False, min_duration_seconds=15, max_duration_seconds=60,
        ))
        assert len(planner._http_client.payloads) == 1, "no retry for one bad pick"
        starts = sorted(round(s.start_time_ms / 1000) for s in result.segments)
        assert len(starts) == 2 and abs(starts[0] - 10) <= 5 and abs(starts[1] - 60) <= 5
        tagged = next(s for s in result.segments if abs(s.start_time_ms / 1000 - 60) <= 5)
        assert tagged.tags == ["2024", "ai", "x" * 64]
        reasons = [d["reason"] for d in planner.audit["discarded"]]
        assert reasons.count("invalid timestamps") == 4 and reasons.count("not an object") == 1

    @pytest.mark.parametrize("reported_first", [True, False])
    def test_retry_preserves_reported_cost_when_another_attempt_needs_an_estimate(self, no_sleep, reported_first):
        planner = make_planner(clipping_mode="advanced", planner_model="custom/model", planner_input_price=0.000001, planner_output_price=0.000005)
        result = self._plan(planner, [
            (200, completion("{{not json", model="custom/model", cost=0.01 if reported_first else None)),
            (200, completion(json.dumps({"clips": [clip(10, 40)]}), model="custom/model", cost=None if reported_first else 0.01)),
        ])
        assert result.api_costs.estimated_cost_usd == 0.012
        assert not result.api_costs.cost_incomplete

    def test_unknown_retry_price_keeps_known_charges_and_marks_total_incomplete(self, no_sleep):
        planner = make_planner(clipping_mode="advanced", planner_model="custom/model")
        result = self._plan(planner, [
            (200, completion("{{not json", model="custom/model", cost=None)),
            (200, completion(json.dumps({"clips": [clip(10, 40)]}), model="custom/model", cost=0.01)),
        ])
        assert result.api_costs.estimated_cost_usd == 0.01
        assert result.api_costs.cost_incomplete

    @pytest.mark.parametrize("clip_request", [None, "  every time they talk about pricing\n" + "x" * 2000], ids=["none", "long-request"])
    def test_clip_request_reaches_the_planner_and_replaces_the_exact_count(self, no_sleep, clip_request):
        planner = make_planner()
        planner._http_client = FakeClient([(200, completion(json.dumps({"insights": "One pricing moment", "clips": [clip(10, 40)]})))])
        result = asyncio.run(planner.plan_clips(
            transcript_result=make_transcript(300), video_metadata=SimpleNamespace(duration_seconds=300),
            max_clips=3, auto_clip_count=False, min_duration_seconds=15, max_duration_seconds=60,
            clip_request=clip_request,
        ))
        assert len(result.segments) == 1
        system, user = planner._http_client.payloads[0]["messages"]
        texts = [part["text"] for part in user["content"] if part["type"] == "text"]
        requests = [text for text in texts if text.startswith("USER CLIP REQUEST")]
        if clip_request is None:
            assert "Return up to 3 clips as JSON. Return fewer" in system["content"] and "USER CLIP REQUEST" not in system["content"]
            assert "Return exactly" not in system["content"]
            assert requests == [] and "up to 3 of the most viral-worthy" in texts[-1]
            return
        assert "USER CLIP REQUEST" in system["content"] and "Return up to 3 clips that match" in system["content"]
        assert "Return exactly" not in system["content"]
        # Trimmed and bounded, then sent as JSON data rather than spliced into the instructions.
        assert json.loads(requests[0].split("\n", 1)[1]) == clip_request.strip()[:1000]
        assert "match the user clip request" in texts[-1]

    @pytest.mark.parametrize("mode,base", [
        ("longform", "complete, self-contained longform episodes"),
        ("jev", "coherent, self-contained segments"),
        ("visual", "visually compelling segments"),
    ])
    def test_every_mode_narrows_its_final_instruction_to_the_clip_request(self, mode, base):
        planner = make_planner()
        planner._jev_enabled = mode == "jev"
        planner._clip_request = "the pricing debate"
        transcript = [] if mode == "visual" else make_transcript(30).segments
        frames = [{"timestamp_ms": t, "mime_type": "image/jpeg", "base64": "AA=="} for t in (0, 5000, 10000)] if mode == "visual" else []
        messages = planner._build_vision_messages("sys", "transcript", frames, 3, transcript, longform=mode == "longform")
        final = messages[1]["content"][-1]["text"]
        assert base in final
        assert "Include only moments that match the user clip request" in final

    def test_clip_request_does_not_carry_over_to_the_next_plan(self, no_sleep):
        planner = make_planner()
        payloads = []
        for clip_request in ("the pricing debate", "   "):
            planner._http_client = FakeClient([(200, completion(json.dumps({"clips": [clip(10, 40)]})))])
            asyncio.run(planner.plan_clips(
                transcript_result=make_transcript(300), video_metadata=SimpleNamespace(duration_seconds=300),
                max_clips=3, auto_clip_count=False, min_duration_seconds=15, max_duration_seconds=60,
                clip_request=clip_request,
            ))
            payloads += planner._http_client.payloads
        system, user = payloads[1]["messages"]
        assert "USER CLIP REQUEST" not in system["content"] and "Return up to 3 clips as JSON. Return fewer" in system["content"]
        assert not any("clip request" in part.get("text", "").lower() for part in user["content"])

    def test_a_start_only_trim_plans_from_that_start_to_the_source_end(self, no_sleep):
        # BUG-002: a trim with a start and no end turned the open end into int(float('inf')),
        # an OverflowError after the video was already downloaded and transcribed.
        planner = make_planner()
        # The model also offers a clip from before the start; none may come back from there.
        planner._http_client = FakeClient([(200, completion(json.dumps({"clips": [clip(5, 40), clip(100, 130)]})))])
        result = asyncio.run(planner.plan_clips(
            transcript_result=make_transcript(300), video_metadata=SimpleNamespace(duration_seconds=300),
            max_clips=3, auto_clip_count=False, min_duration_seconds=15, max_duration_seconds=60,
            start_time_seconds=30, end_time_seconds=None, jev_enabled=False,
        ))
        assert result.segments and all(c.start_time_ms >= 30000 for c in result.segments)
        # Only the chosen part reaches the model: from 30 s through the end of the source.
        user = planner._http_client.payloads[0]["messages"][1]
        text = " ".join(part["text"] for part in user["content"] if part["type"] == "text")
        assert "word30 end." in text and "word295 end." in text
        assert "word25 end." not in text

    def test_happy_path_records_real_cost_and_serving_model(self, no_sleep):
        planner = make_planner(planner_model="primary/model")
        content = json.dumps({
            "insights": "Podcast",
            "clips": [clip(10, 40, (6, 6, 6, 6, 6)), clip(100, 130, (9, 9, 9, 9, 9)), clip(200, 230)],
        })
        result = self._plan(planner, [(200, completion(content, model="fallback/served"))])

        assert [round(c.virality_score, 2) for c in result.segments] == [0.9, 0.8, 0.6]
        assert result.api_costs.model == "fallback/served"
        assert result.api_costs.estimated_cost_usd == 0.0123
        assert result.api_costs.attempts == 1

    def test_retries_rate_limit_then_succeeds(self, no_sleep):
        planner = make_planner()
        content = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        result = self._plan(planner, [
            (429, {"error": {"message": "rate limited"}}),
            httpx.ConnectTimeout("slow"),
            (200, completion(content)),
        ])
        assert result.api_costs.attempts == 3
        assert len(result.segments) == 1

    @pytest.mark.parametrize("reply", [
        (429, {"error": {"message": "Rate limit exceeded: free-models-per-day"}}),
        (429, {"error": {"message": "slow down"}}, {"Retry-After": "40000"}),
        (200, {"error": {"code": 429, "message": "Rate limit exceeded: free-models-per-day"}}),
    ])
    def test_a_daily_limit_on_openrouter_stops_at_once(self, sleeps, reply):
        from clip_engine.error_policy import safe_failure_code, safe_processing_error
        planner = make_planner()
        with pytest.raises(IntelligencePlanningError) as caught:
            self._plan(planner, [reply])
        assert sleeps == [] and caught.value.kind == "limit"
        assert safe_processing_error(caught.value) == "OpenRouter daily limit reached"
        assert safe_failure_code(caught.value) == "planning.openrouter_daily_limit"

    def test_a_request_that_timed_out_is_not_sent_again(self, no_sleep):
        # BUG-255: it may already be billed, and would only wait as long again.
        planner = make_planner()
        with pytest.raises(IntelligencePlanningError) as caught:
            self._plan(planner, [httpx.ReadTimeout("slow")])
        assert caught.value.timed_out and len(planner._http_client.payloads) == 1

    # BUG-030: a rate limit waits as long as OpenRouter asks, within the same bound as other providers.
    def test_rate_limit_waits_as_long_as_openrouter_asks(self, sleeps):
        planner = make_planner()
        content = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        limited = (429, {"error": {"message": "rate limited"}}, {"Retry-After": "20"})
        result = self._plan(planner, [limited, limited, (200, completion(content))])
        assert sleeps == [20.0, 20.0]
        assert len(result.segments) == 1

    def test_rate_limit_without_a_wait_backs_off_long_enough_to_matter(self, sleeps):
        planner = make_planner()
        content = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        limited = (429, {"error": {"message": "rate limited"}})
        result = self._plan(planner, [limited, limited, (200, completion(content))])
        assert sleeps == [15, 30]
        assert len(result.segments) == 1

    def test_rate_limit_asking_for_a_long_wait_fails_at_once(self, sleeps):
        planner = make_planner()
        with pytest.raises(IntelligencePlanningError):
            self._plan(planner, [(429, {"error": {"message": "rate limited"}}, {"Retry-After": "600"})])
        assert sleeps == []
        assert len(planner._http_client.payloads) == 1

    def test_rate_limit_reported_inside_a_200_reply_waits_too(self, sleeps):
        planner = make_planner()
        content = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        busy = (200, {"error": {"code": 429, "message": "upstream busy"}})
        result = self._plan(planner, [busy, (200, completion(content))])
        assert sleeps == [15]
        assert len(result.segments) == 1

    def test_a_zero_retry_after_still_waits_a_second(self, sleeps):
        planner = make_planner()
        content = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        result = self._plan(planner, [(429, {"error": {"message": "rate limited"}}, {"Retry-After": "0"}), (200, completion(content))])
        assert sleeps == [1.0]
        assert len(result.segments) == 1

    def test_the_rate_limit_reset_header_is_used_when_retry_after_is_missing(self, sleeps):
        import time
        planner = make_planner()
        content = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        reset = str(int((time.time() + 20) * 1000))
        result = self._plan(planner, [(429, {"error": {"message": "rate limited"}}, {"X-RateLimit-Reset": reset}), (200, completion(content))])
        assert len(sleeps) == 1 and 18 <= sleeps[0] <= 21
        assert len(result.segments) == 1

    def test_other_failures_keep_their_short_backoff(self, sleeps):
        planner = make_planner()
        content = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        down = (503, {"error": {"message": "unavailable"}})
        result = self._plan(planner, [down, down, (200, completion(content))])
        assert sleeps == [1, 2]
        assert len(result.segments) == 1

    def test_non_retryable_error_fails_fast(self, no_sleep):
        planner = make_planner()
        with pytest.raises(IntelligencePlanningError) as exc:
            self._plan(planner, [(401, {"error": {"message": "bad key"}})])
        assert not exc.value.retryable
        assert len(planner._http_client.payloads) == 1

    def test_retries_malformed_output_and_sums_cost(self, no_sleep):
        planner = make_planner()
        good = json.dumps({"insights": "x", "clips": [clip(10, 40)]})
        result = self._plan(planner, [
            (200, completion("{{not json", cost=0.01)),
            (200, completion(good, cost=0.02)),
        ])
        assert result.api_costs.attempts == 2
        assert result.api_costs.estimated_cost_usd == 0.03


def test_retry_after_reads_seconds_and_http_dates():
    """BUG-030: the wait a 429 asks for, in either form Retry-After allows."""
    from datetime import datetime, timedelta, timezone
    from email.utils import format_datetime
    from clip_engine.services.openrouter import retry_after_seconds

    assert retry_after_seconds({"retry-after": "20"}) == 20.0
    soon = format_datetime(datetime.now(timezone.utc) + timedelta(seconds=45), usegmt=True)
    assert 40 <= retry_after_seconds({"retry-after": soon}) <= 46
    assert retry_after_seconds({"retry-after": "Wed, 21 Oct 2015 07:28:00 GMT"}) == 0.0
    assert retry_after_seconds({"retry-after": "soon"}) is None
    assert retry_after_seconds({}) is None


def test_only_an_openrouter_rate_limit_makes_the_planner_wait(monkeypatch):
    """BUG-030: other providers already waited out their rate limit inside ai_client."""
    import clip_engine.services.intelligence_planner as planner_module
    from clip_engine.services.ai_client import AiClientError

    async def limited(*_args, **_kwargs):
        raise AiClientError("rate limited", retryable=True, reason="rate_limit", status=429, retry_after=20.0)

    monkeypatch.setattr(planner_module, "uses_openrouter", lambda _settings: False)
    monkeypatch.setattr(planner_module, "ai_chat_completion", limited)
    planner = make_planner()
    planner._http_client = FakeClient([])
    with pytest.raises(IntelligencePlanningError) as caught:
        asyncio.run(planner._call_openrouter("test/model", [{"role": "user", "content": "x"}]))
    # Not asked again by the planner either, or the waits would be multiplied (BUG-205); other parts go on.
    assert not caught.value.retryable and caught.value.kind == "passing"
    assert not caught.value.rate_limited
    assert caught.value.retry_after is None
