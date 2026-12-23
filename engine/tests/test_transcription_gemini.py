"""Speech to text → Gemini: Google's transcription model through the Gemini Interactions API.

Every request here goes to a fake server on this computer. The Interactions URL is pointed at a
closed local port as soon as this module loads, so a test that forgets its fake server fails
instead of reaching Google.
"""

import asyncio
import base64
import json
import os
import sys
import tempfile
import threading
import unittest
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

from clip_engine.config import Settings
from clip_engine.error_policy import safe_failure_code, safe_processing_error
from clip_engine.services import transcription_service as stt

# Before anything else: no test in this file may reach the real Gemini API.
stt.GEMINI_INTERACTIONS_URL = "http://127.0.0.1:9/v1beta/interactions"

FIXTURE = json.loads((Path(__file__).parents[2] / "tests/fixtures/gemini/transcribe-request.json").read_text(encoding="utf-8"))
REPLY = FIXTURE["reply"]


def reply_with(words, text, status="completed"):
    return {"id": "interactions/x", "status": status, "steps": [
        {"type": "model_output", "content": [{"type": "text", "text": text, "annotations": words}]}]}


def word(text, start, end, speaker=None):
    entry = {"type": "word_info", "text": text, "start_offset": f"{start:.3f}s", "end_offset": f"{end:.3f}s"}
    if speaker is not None:
        entry["speaker"] = speaker
    return entry


class FakeGemini:
    """A local stand-in for the Interactions API. `answers` is a list of (status, body) used in turn;
    the last one repeats."""

    def __init__(self, answers=None):
        outer = self
        self.requests = []
        self.answers = answers or [(200, REPLY)]

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                outer.requests.append({"path": self.path, "headers": dict(self.headers), "body": json.loads(self.rfile.read(length))})
                status, body = outer.answers[min(len(outer.requests), len(outer.answers)) - 1]
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/v1beta/interactions"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def service(key="AIza-test", model="gemini-transcribe-1", diarize=True, **extra):
    svc = stt.TranscriptionService.__new__(stt.TranscriptionService)
    svc.settings = SimpleNamespace(
        transcription_source="gemini", gemini_api_key=key, gemini_transcription_model=model, transcription_model=model,
        openrouter_api_key=None, clipping_mode="quality", transcription_diarize=diarize, **extra)
    svc.progress_callback = None
    return svc


def silent_wav(folder, seconds=2.0, name="speech.wav"):
    path = os.path.join(folder, name)
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(16000)
        out.writeframes(b"\0\0" * int(16000 * seconds))
    return path


class GeminiTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.fake = None
        self.saved = {name: getattr(stt, name) for name in ("GEMINI_INTERACTIONS_URL", "GEMINI_RETRY_WAITS", "TRANSCRIPTION_CHUNK_SECONDS", "GEMINI_CHUNK_SECONDS")}
        stt.GEMINI_RETRY_WAITS = (0.0, 0.0, 0.0, 0.0)

    def tearDown(self):
        for name, value in self.saved.items():
            setattr(stt, name, value)
        if self.fake:
            self.fake.close()

    def serve(self, answers=None):
        self.fake = FakeGemini(answers)
        stt.GEMINI_INTERACTIONS_URL = self.fake.url
        return self.fake


class RequestShapeTest(GeminiTest):
    def test_the_engine_builds_the_same_request_as_main(self):
        given = FIXTURE["input"]
        body = stt.gemini_transcription_body(given["audio"], given["model"], given["language"], given["vocabulary"],
                                             words=given["words"], diarize=given["diarize"])
        self.assertEqual(body, FIXTURE["body"])
        plain = FIXTURE["plainInput"]
        self.assertEqual(stt.gemini_transcription_body(plain["audio"], plain["model"], plain["language"], plain["vocabulary"],
                                                       words=plain["words"], diarize=plain["diarize"]), FIXTURE["plainBody"])

    def test_a_chunk_goes_to_the_interactions_api_with_the_key_in_its_header_and_the_audio_inline(self):
        fake = self.serve()
        path = silent_wav(self.folder)
        result = asyncio.run(service(key="AIza-secret")._request_transcript(path, "en", ["BridgeClip"], "gemini-transcribe-1"))
        self.assertEqual(len(fake.requests), 1)
        sent = fake.requests[0]
        self.assertEqual(sent["path"], "/v1beta/interactions")
        self.assertEqual(sent["headers"].get("x-goog-api-key"), "AIza-secret")
        self.assertNotIn("Authorization", sent["headers"])
        audio = sent["body"]["input"][0]
        self.assertEqual(audio["type"], "audio")
        self.assertEqual(audio["mime_type"], "audio/wav")
        self.assertEqual(base64.b64decode(audio["data"]), Path(path).read_bytes())
        config = sent["body"]["generation_config"]["transcription_config"]
        self.assertEqual(config["mode"], {"type": "verbatim", "timestamp_granularities": ["word"], "diarization_mode": "speaker"})
        self.assertEqual(config["language_codes"], ["en"])
        self.assertEqual(config["custom_vocabulary"], ["BridgeClip"])
        # The reply comes back in the shape the shared parser reads.
        self.assertEqual(result["text"], "Hello world. Welcome back!")
        self.assertEqual([w["word"] for w in result["words"]], ["Hello", "world.", "Welcome", "back!"])

    def test_diarization_is_asked_for_only_when_the_setting_is_on(self):
        fake = self.serve()
        asyncio.run(service(diarize=False)._request_transcript(silent_wav(self.folder), None, None, "gemini-transcribe-1"))
        config = fake.requests[0]["body"]["generation_config"]["transcription_config"]
        self.assertEqual(config["mode"], {"type": "verbatim", "timestamp_granularities": ["word"]})
        self.assertNotIn("language_codes", config)
        self.assertNotIn("custom_vocabulary", config)


class ReplyTest(GeminiTest):
    def parse(self, reply, seconds=2.0):
        self.serve([(200, reply)])
        svc = service()
        path = silent_wav(self.folder, seconds)
        raw = asyncio.run(svc._request_transcript(path, None, None, "gemini-transcribe-1"))
        return svc._parse_openrouter_response(raw, seconds, "gemini-transcribe-1")

    def test_words_keep_their_times_their_punctuation_and_their_speaker(self):
        parsed = self.parse(REPLY)
        words = [w for segment in parsed.segments for w in segment.words]
        self.assertEqual([(w.word, w.start_time_ms, w.end_time_ms) for w in words],
                         [("Hello", 100, 400), ("world.", 450, 900), ("Welcome", 1200, 1600), ("back!", 1650, 1950)])
        # A sentence end closes a segment, as it does for every other source.
        self.assertEqual([s.text for s in parsed.segments], ["Hello world.", "Welcome back!"])
        # Both speaker spellings Google documents (spk_0 and spk:1) are read.
        self.assertEqual([s.speaker_label for s in parsed.segments], ["S1", "S2"])
        self.assertEqual(parsed.full_text, "Hello world. Welcome back!")
        self.assertEqual(parsed.model, "gemini-transcribe-1")

    def test_punctuation_already_on_a_word_is_not_doubled(self):
        parsed = self.parse(reply_with([word("Done.", 0.1, 0.5), word("Next?", 0.6, 1.0)], "Done. Next?"))
        self.assertEqual([w.word for s in parsed.segments for w in s.words], ["Done.", "Next?"])

    def test_a_word_slightly_past_the_end_or_overlapping_the_next_is_cleaned_not_fatal(self):
        parsed = self.parse(reply_with([word("one", 0.1, 0.9), word("two", 0.8, 2.6)], "one two"), seconds=2.0)
        words = [w for s in parsed.segments for w in s.words]
        self.assertEqual([w.word for w in words], ["one", "two"])
        self.assertLessEqual(words[0].end_time_ms, words[1].start_time_ms)
        self.assertLessEqual(words[1].end_time_ms, 2000)

    def test_words_without_times_fail_as_missing_word_timestamps(self):
        untimed = reply_with([{"type": "word_info", "text": "Hello world."}], "Hello world.")
        with self.assertRaises(stt.TranscriptionError) as raised:
            self.parse(untimed)
        self.assertEqual(raised.exception.reason, "missing_word_timestamps")
        # Speech with no word entries at all can't be timed either.
        with self.assertRaises(stt.TranscriptionError) as raised:
            self.parse(reply_with([], "Hello world."))
        self.assertEqual(raised.exception.reason, "missing_word_timestamps")

    def test_silence_or_music_is_an_empty_part_not_the_end_of_a_long_run(self):
        # A part of a long video can be silent or music only. Gemini may send no text, no text block,
        # or only a sound tag; none of these may stop a 60-part run.
        for reply in (reply_with([], ""), reply_with([], "[music]"), reply_with([], "(silence) [applause]"),
                      {"id": "x", "status": "completed", "steps": [{"type": "model_output", "content": []}]},
                      {"id": "x", "status": "completed", "steps": []}):
            with self.subTest(reply=reply):
                self.fake and self.fake.close()
                self.assertEqual(self.parse(reply).segments, [])

    def test_a_first_word_at_zero_may_come_without_its_start(self):
        # Google's JSON leaves out a zero Duration, so a word at the very start can lack start_offset.
        parsed = self.parse(reply_with([{"type": "word_info", "text": "So", "end_offset": "0.300s"}, word("then.", 0.35, 0.8)], "So then."))
        self.assertEqual([(w.word, w.start_time_ms, w.end_time_ms) for s in parsed.segments for w in s.words],
                         [("So", 0, 300), ("then.", 350, 800)])

    def test_a_decimal_or_a_web_address_split_into_words_gets_no_sentence_end(self):
        parsed = self.parse(reply_with([word("about", 0.1, 0.3), word("3", 0.35, 0.5), word("5", 0.55, 0.7),
                                        word("percent", 0.75, 1.0)], "about 3.5 percent"))
        self.assertEqual([w.word for s in parsed.segments for w in s.words], ["about", "3", "5", "percent"])
        self.assertEqual(len(parsed.segments), 1)

    def test_an_unreadable_time_or_reply_is_an_invalid_response(self):
        bad_offset = reply_with([{"type": "word_info", "text": "Hi", "start_offset": "soon", "end_offset": "0.4s"}], "Hi")
        for reply in (bad_offset, {"status": "completed"}, ["no"]):
            with self.subTest(reply=reply), self.assertRaises(stt.TranscriptionProviderError) as raised:
                self.fake and self.fake.close()
                self.parse(reply)
            self.assertEqual(raised.exception.reason, "invalid_response")

    def test_an_unfinished_interaction_is_retried_like_a_busy_service(self):
        for status in ("in_progress", "failed", "incomplete"):
            with self.subTest(status=status), self.assertRaises(stt.TranscriptionProviderError) as raised:
                self.fake and self.fake.close()
                self.parse(reply_with([word("Hi", 0.1, 0.4)], "Hi", status=status))
            self.assertEqual(raised.exception.reason, "network")


class FailureTest(GeminiTest):
    def fail_with(self, status, code):
        self.serve([(status, {"error": {"code": code, "message": "provider text that must never be shown"}})])
        with self.assertRaises(stt.TranscriptionProviderError) as raised:
            asyncio.run(service()._request_transcript(silent_wav(self.folder), None, None, "gemini-transcribe-1"))
        return raised.exception

    def test_google_error_codes_become_fixed_reasons(self):
        for status, code, reason in [
            (401, "authentication", "auth"), (403, "permission_denied", "auth"), (402, "payment_required", "quota"),
            (429, "quota_exceeded", "daily_limit"), (429, "rate_limit_exceeded", "rate_limit"), (429, "too_many_requests", "rate_limit"),
            (404, "model_not_found", "model_not_found"), (404, None, "model_not_found"),
            (400, "invalid_request", "bad_request"), (413, "payload_too_large", "too_large"),
            (503, "service_unavailable", "network"), (504, "deadline_exceeded", "network"),
        ]:
            with self.subTest(code=code):
                self.assertEqual(self.fail_with(status, code).reason, reason)
                self.fake.close()
                self.fake = None

    def test_failures_name_gemini_on_the_job_page_and_never_show_google_text(self):
        # From Google's reply, through the engine's filter, to what the desktop shows (bridge_runner).
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
        import bridge_runner
        for status, code, engine_text, shown, hint in [
            (401, "authentication", "Gemini transcription rejected the API key", "Gemini rejected the API key for transcription.", "Test transcription"),
            (429, "quota_exceeded", "Gemini transcription daily limit reached", "You've used today's Gemini transcription limit.", "Continue from transcript"),
            (402, "payment_required", "Gemini transcription quota or credit is used up", "Gemini's quota or credit for transcription is used up.", "Continue from transcript"),
            (429, "rate_limit_exceeded", "Gemini transcription is rate limiting", "Gemini kept limiting transcription requests after several waits.", "Continue from transcript"),
            (503, "service_unavailable", "Gemini transcription could not be reached", "Gemini could not be reached for transcription, or stayed busy.", "Continue from transcript"),
            (404, "model_not_found", "Gemini transcription model was not found", "Gemini has no transcription model by that name.", "gemini-transcribe-1"),
            (400, "invalid_request", "Gemini transcription rejected the request", "Gemini rejected the transcription request.", "Test transcription"),
        ]:
            with self.subTest(code=code):
                self.serve([(status, {"error": {"code": code, "message": "secret provider text"}})])
                with self.assertRaises(stt.TranscriptionError) as raised:
                    asyncio.run(service().transcribe_audio(silent_wav(self.folder)))
                message = safe_processing_error(raised.exception)
                self.assertEqual(message, engine_text)
                self.assertTrue(safe_failure_code(raised.exception).startswith("transcription."))
                failure = bridge_runner.describe_failure(message)
                self.assertEqual(failure["message"], shown)
                self.assertIn(hint, failure["hint"])
                for text in (failure["message"], failure["hint"]):
                    self.assertNotIn("secret", text)
                    self.assertNotIn("OpenRouter", text)
                    self.assertTrue(len(text) <= 300 and "/" not in text and "\\" not in text, text)
                self.fake.close()
                self.fake = None

    def test_without_a_gemini_key_nothing_is_sent_and_the_message_names_gemini(self):
        fake = self.serve()
        with self.assertRaises(stt.TranscriptionProviderError) as raised:
            asyncio.run(service(key="")._request_transcript(silent_wav(self.folder), None, None, "gemini-transcribe-1"))
        self.assertEqual(raised.exception.reason, "auth")
        with self.assertRaises(stt.TranscriptionProviderError) as raised:
            asyncio.run(service(key="").transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(safe_processing_error(raised.exception), "Gemini transcription rejected the API key")
        self.assertEqual(fake.requests, [])


class LongRunTest(GeminiTest):
    def test_a_long_recording_is_sent_in_parts_and_comes_back_on_one_timeline(self):
        stt.GEMINI_CHUNK_SECONDS = 2
        # 1.3-1.7 s into each part is inside that part's own two seconds, whatever its one-second lead-in.
        fake = self.serve([(200, reply_with([word("Part.", 1.3, 1.7)], "Part."))])
        result = asyncio.run(service().transcribe_audio(silent_wav(self.folder, 5.0)))
        self.assertEqual(len(fake.requests), 3)
        self.assertEqual(result.api_costs.provider, "gemini")
        # Each part's words move onto the source's clock (a part starts one second early for overlap).
        starts = [w.start_time_ms for s in result.segments for w in s.words]
        self.assertEqual(starts, sorted(starts))
        self.assertEqual(len(starts), 3)

    def test_googles_high_demand_is_waited_out_for_several_minutes_before_the_run_stops(self):
        # Google: "experiencing high demand, spikes in demand are usually temporary. Please try again later."
        self.assertEqual(self.saved["GEMINI_RETRY_WAITS"], (10.0, 20.0, 40.0, 60.0, 90.0, 120.0))
        self.assertGreaterEqual(sum(self.saved["GEMINI_RETRY_WAITS"]), 300)

    def test_busy_or_rate_limited_parts_are_retried_with_waits_before_the_run_gives_up(self):
        fake = self.serve([(503, {"error": {"code": "service_unavailable"}}), (429, {"error": {"code": "rate_limit_exceeded"}}),
                           (200, REPLY)])
        result = asyncio.run(service().transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(len(fake.requests), 3)
        self.assertTrue(result.segments)

    def test_rate_limiting_that_never_ends_fails_after_the_last_wait(self):
        fake = self.serve([(429, {"error": {"code": "rate_limit_exceeded"}})])
        with self.assertRaises(stt.TranscriptionProviderError) as raised:
            asyncio.run(service().transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(raised.exception.reason, "rate_limit")
        self.assertEqual(len(fake.requests), len(stt.GEMINI_RETRY_WAITS) + 1)

    def test_a_used_up_daily_quota_is_not_retried(self):
        fake = self.serve([(429, {"error": {"code": "quota_exceeded"}})])
        with self.assertRaises(stt.TranscriptionProviderError):
            asyncio.run(service().transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(len(fake.requests), 1)

    def test_a_vocabulary_gemini_refuses_is_dropped_for_this_part_and_the_rest_of_the_run(self):
        stt.GEMINI_CHUNK_SECONDS = 2
        fake = self.serve([(400, {"error": {"code": "invalid_request"}}), (200, REPLY)])
        asyncio.run(service().transcribe_audio(silent_wav(self.folder, 3.0), keyterms=["BridgeClip"]))
        configs = [r["body"]["generation_config"]["transcription_config"] for r in fake.requests]
        self.assertIn("custom_vocabulary", configs[0])
        self.assertTrue(all("custom_vocabulary" not in c for c in configs[1:]))
        self.assertEqual(len(configs), 3)

    def test_speakers_gemini_refuses_are_dropped_after_the_vocabulary_and_the_run_keeps_going(self):
        stt.TRANSCRIPTION_CHUNK_SECONDS = stt.GEMINI_CHUNK_SECONDS = 2
        fake = self.serve([(400, {"error": {"code": "invalid_request"}}), (400, {"error": {"code": "invalid_request"}}), (200, REPLY)])
        asyncio.run(service().transcribe_audio(silent_wav(self.folder, 3.0), keyterms=["BridgeClip"]))
        configs = [r["body"]["generation_config"]["transcription_config"] for r in fake.requests]
        self.assertEqual(len(configs), 4)
        self.assertEqual(("custom_vocabulary" in configs[0], "diarization_mode" in configs[0]["mode"]), (True, True))
        self.assertEqual(("custom_vocabulary" in configs[1], "diarization_mode" in configs[1]["mode"]), (False, True))
        self.assertEqual(("custom_vocabulary" in configs[2], "diarization_mode" in configs[2]["mode"]), (False, False))
        # The next part starts from what worked.
        self.assertEqual(("custom_vocabulary" in configs[3], "diarization_mode" in configs[3]["mode"]), (False, False))

    def test_a_bad_request_with_nothing_left_to_drop_is_not_resent(self):
        fake = self.serve([(400, {"error": {"code": "invalid_request"}})])
        with self.assertRaises(stt.TranscriptionProviderError) as raised:
            asyncio.run(service(diarize=False).transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(raised.exception.reason, "bad_request")
        self.assertEqual(len(fake.requests), 1)

    def test_a_reply_lost_on_the_way_back_gets_the_gemini_waits_too(self):
        # If Google closes a long request, the connection breaks while the answer is awaited. That
        # is retried with the same waits as a busy service, not given up after one try.
        calls = []

        async def flaky(audio_path, language, keyterms, model):
            calls.append(1)
            if len(calls) < 4:
                raise stt._lost_reply()
            return {"text": "Hello world.", "words": [{"word": "Hello", "start": 0.1, "end": 0.4}, {"word": "world.", "start": 0.5, "end": 0.9}]}

        svc = service()
        svc._request_gemini_transcript = flaky
        result = asyncio.run(svc.transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(len(calls), 4)
        self.assertTrue(result.segments)

    def test_persistent_lost_reply_caps_gemini_posts_at_one_per_outer_attempt(self):
        stt.GEMINI_RETRY_WAITS = (0.0,) * 6
        calls = []

        async def always_lost(audio_path, language, keyterms, model):
            calls.append(1)
            raise stt._lost_reply()

        svc = service()
        svc._request_gemini_transcript = always_lost
        with self.assertRaises(stt.TranscriptionProviderError):
            asyncio.run(svc.transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(len(calls), len(stt.GEMINI_RETRY_WAITS) + 1)

    def test_gemini_parts_have_their_own_length(self):
        # Two minutes: under Google's "high demand" 503s, 1- and 2-minute parts went through and every 5-minute one
        # was refused (the owner's check, 2026-12-13). A four-to-five-hour video is 120-150 requests of 300 a day.
        self.assertEqual(stt.GEMINI_CHUNK_SECONDS, 120)
        self.assertEqual(stt.TRANSCRIPTION_CHUNK_SECONDS, 300, "the other sources keep their five-minute parts")
        stt.GEMINI_CHUNK_SECONDS = 1
        fake = self.serve([(200, reply_with([], ""))])
        asyncio.run(service().transcribe_audio(silent_wav(self.folder, 3.0)))
        self.assertEqual(len(fake.requests), 3)


class LimitsTest(GeminiTest):
    """The person's own limits (gemini_limits.py), shared with main through one file."""

    def test_each_part_is_counted_in_the_shared_file_with_its_estimated_tokens(self):
        stt.GEMINI_CHUNK_SECONDS = 2
        self.serve([(200, reply_with([word("Part.", 1.3, 1.7)], "Part."))])
        log = os.path.join(self.folder, "usage.log")
        asyncio.run(service(gemini_usage_log=log).transcribe_audio(silent_wav(self.folder, 3.0)))
        lines = [json.loads(line) for line in Path(log).read_text(encoding="utf-8").splitlines()]
        sends = [line for line in lines if not line.get("fix")]
        self.assertEqual(len(sends), 2)
        self.assertTrue(all(line["m"] == "transcribe" for line in sends))
        # About 25 tokens a second of audio: a part of 3 s (2 s and a 1 s lead-in) counts about 75, plus its text.
        self.assertTrue(all(50 <= line["k"] <= 2000 for line in sends), sends)

    def test_the_day_used_up_stops_the_run_with_the_transcript_so_far_saved(self):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
        import bridge_runner
        stt.GEMINI_CHUNK_SECONDS = 2
        fake = self.serve([(200, reply_with([word("Part.", 1.3, 1.7)], "Part."))])
        log = os.path.join(self.folder, "usage.log")
        svc = service(gemini_usage_log=log, gemini_transcription_rpd=1)
        saved = []
        svc.chunk_callback = lambda segments, language, until, left_out: saved.append((len(segments), until))
        with self.assertRaises(stt.TranscriptionProviderError) as raised:
            asyncio.run(svc.transcribe_audio(silent_wav(self.folder, 5.0)))
        self.assertEqual(raised.exception.reason, "daily_limit")
        self.assertEqual(len(fake.requests), 1, "the second part is never sent")
        self.assertEqual(saved, [(1, 2.0)], "the first part is saved, so the job can continue from it")
        message = safe_processing_error(raised.exception)
        self.assertEqual(message, "Gemini transcription daily limit reached")
        self.assertEqual(safe_failure_code(raised.exception), "transcription.daily_limit")
        failure = bridge_runner.describe_failure(message)
        self.assertEqual(failure["message"], "You've used today's Gemini transcription limit.")
        self.assertIn("Continue from transcript", failure["hint"])
        self.assertIn("midnight Pacific time", failure["hint"])

    def test_requests_main_already_sent_today_count_too(self):
        log = os.path.join(self.folder, "usage.log")
        import time as clock
        Path(log).write_text(json.dumps({"t": int(clock.time() * 1000), "m": "transcribe", "k": 150}) + "\n", encoding="utf-8")
        fake = self.serve()
        with self.assertRaises(stt.TranscriptionProviderError) as raised:
            asyncio.run(service(gemini_usage_log=log, gemini_transcription_rpd=1).transcribe_audio(silent_wav(self.folder)))
        self.assertEqual(raised.exception.reason, "daily_limit")
        self.assertEqual(fake.requests, [])


class SettingsTest(unittest.TestCase):
    def test_gemini_is_a_transcription_source_with_its_own_model(self):
        settings = Settings(transcription_source="gemini", gemini_api_key="AIza-x", gemini_transcription_model="gemini-transcribe-1")
        self.assertEqual(settings.transcription_provider, "gemini")
        self.assertEqual(settings.transcription_model, "gemini-transcribe-1")
        # Clip planning keeps its own Gemini model.
        self.assertNotEqual(settings.gemini_model, "gemini-transcribe-1")

    def test_the_model_comes_from_the_environment_main_sets(self):
        saved = {name: os.environ.get(name) for name in ("TRANSCRIPTION_SOURCE", "GEMINI_TRANSCRIPTION_MODEL")}
        try:
            os.environ["TRANSCRIPTION_SOURCE"] = "gemini"
            os.environ["GEMINI_TRANSCRIPTION_MODEL"] = "gemini-3.5-transcribe"
            settings = Settings()
            self.assertEqual(settings.transcription_model, "gemini-3.5-transcribe")
        finally:
            for name, value in saved.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value

    def test_an_empty_model_name_is_refused_when_a_job_asks_for_it(self):
        settings = Settings(transcription_source="gemini", gemini_api_key="AIza-x", gemini_transcription_model="")
        with self.assertRaises(ValueError):
            settings.transcription_model


if __name__ == "__main__":
    unittest.main()


def test_sentence_ends_of_other_scripts_reach_their_words():
    """BUG-225: without them, Hindi, Urdu and Japanese clips ended in the middle of a sentence."""
    from clip_engine.services.transcription_service import _with_punctuation
    for text, words, expected in [
        ("यह अच्छा है। अब चलो।", ["यह", "अच्छा", "है", "अब", "चलो"], ["यह", "अच्छा", "है।", "अब", "चलो।"]),
        ("یہ کیا ہے؟ چلو۔", ["یہ", "کیا", "ہے", "چلو"], ["یہ", "کیا", "ہے؟", "چلو۔"]),
        ("今日は晴れ。行こう！はい。", ["今日は", "晴れ", "行こう", "はい"], ["今日は", "晴れ。", "行こう！", "はい。"]),
        ("It is 3.5 now.", ["It", "is", "3", "5", "now"], ["It", "is", "3", "5", "now."]),
    ]:
        entries = [{"word": word} for word in words]
        _with_punctuation(text, entries)
        assert [entry["word"] for entry in entries] == expected
