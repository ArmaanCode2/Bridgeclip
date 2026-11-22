"""Speech to text → Your endpoint: the person's own OpenAI-compatible /audio/transcriptions service.

Written with unittest so it runs with the engine's Python as installed (pytest also collects it).
"""

import asyncio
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

WORDS = {"text": "Hello world.", "language": "en",
         "words": [{"word": "Hello", "start": 0.1, "end": 0.5}, {"word": "world.", "start": 0.6, "end": 1.0}]}


class FakeEndpoint:
    """A local transcription service that records each request."""

    def __init__(self, status=200, body=None):
        outer = self
        self.requests = []
        self.status = status
        self.body = WORDS if body is None else body

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                outer.requests.append({"path": self.path, "headers": dict(self.headers), "body": self.rfile.read(length)})
                payload = json.dumps(outer.body).encode()
                self.send_response(outer.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/v1"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def service(url, key="sk-test", model="whisper-1", **extra):
    svc = stt.TranscriptionService.__new__(stt.TranscriptionService)
    svc.settings = SimpleNamespace(
        transcription_source="endpoint", transcription_endpoint_url=url, transcription_endpoint_api_key=key,
        transcription_endpoint_model=model, transcription_model=model, openrouter_api_key=None,
        clipping_mode="quality", transcription_diarize=False, **extra)
    svc.progress_callback = None
    return svc


def silent_wav(folder, seconds=2):
    path = os.path.join(folder, "speech.wav")
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(16000)
        out.writeframes(b"\0\0" * 16000 * seconds)
    return path


class EndpointRequestTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.audio = silent_wav(self.folder)
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.close()

    def endpoint(self, **kwargs):
        self.servers.append(FakeEndpoint(**kwargs))
        return self.servers[-1]

    def test_url_is_built_like_main_builds_it(self):
        self.assertEqual(stt.endpoint_transcription_url("https://api.openai.com/v1"), "https://api.openai.com/v1/audio/transcriptions")
        self.assertEqual(stt.endpoint_transcription_url("https://api.groq.com/openai/v1/"), "https://api.groq.com/openai/v1/audio/transcriptions")
        self.assertEqual(stt.endpoint_transcription_url("http://box:8000"), "http://box:8000/v1/audio/transcriptions")
        self.assertEqual(stt.endpoint_transcription_url("https://x.example/v1/audio/transcriptions"), "https://x.example/v1/audio/transcriptions")
        self.assertEqual(stt.endpoint_transcription_url(""), "")

    def test_a_file_upload_with_the_key_model_and_word_timestamps(self):
        fake = self.endpoint()
        svc = service(fake.url)
        result = asyncio.run(svc._request_transcript(self.audio, "en", ["Zernio", "BridgeClip"], "whisper-1"))
        self.assertEqual(result["text"], "Hello world.")
        request = fake.requests[0]
        self.assertEqual(request["path"], "/v1/audio/transcriptions")
        self.assertEqual(request["headers"].get("Authorization"), "Bearer sk-test")
        self.assertIn("multipart/form-data", request["headers"].get("Content-Type", ""))
        body = request["body"].decode("latin-1")
        for part in ('name="model"\r\n\r\nwhisper-1', 'name="response_format"\r\n\r\nverbose_json',
                     'name="timestamp_granularities[]"\r\n\r\nword', 'name="language"\r\n\r\nen',
                     'Vocabulary: Zernio, BridgeClip.', 'filename="speech.wav"'):
            self.assertIn(part, body)

    def test_a_long_vocabulary_prompt_is_kept_short(self):
        fake = self.endpoint()
        terms = [f"Term{i}" for i in range(200)]
        asyncio.run(service(fake.url)._request_transcript(self.audio, None, terms, "whisper-1"))
        body = fake.requests[0]["body"].decode("latin-1")
        prompt = body.split('name="prompt"\r\n\r\n', 1)[1].split("\r\n", 1)[0]
        self.assertLessEqual(len(prompt), 400)

    def test_odd_words_are_cleaned_up_rather_than_failing_the_job(self):
        # A blank word, a word ending past the 2 s chunk and two overlapping words, as some servers send.
        fake = self.endpoint(body={"text": "Hi there friend.", "words": [
            {"word": " ", "start": 0.0, "end": 0.1}, {"word": "Hi", "start": 0.1, "end": 0.6},
            {"word": "there", "start": 0.5, "end": 0.9}, {"word": "friend.", "start": 1.2, "end": 2.6}]})
        result = asyncio.run(service(fake.url).transcribe_audio(self.audio))
        words = [word for segment in result.segments for word in segment.words]
        self.assertEqual([word.word for word in words], ["Hi", "there", "friend."])
        self.assertLessEqual(words[0].end_time_ms, words[1].start_time_ms)
        self.assertLessEqual(words[-1].end_time_ms, 2000)

    def test_endpoint_failures_name_the_endpoint_not_openrouter(self):
        for status, reason, text in [(401, "auth", "Transcription endpoint rejected the API key"),
                                     (413, "too_large", "Transcription endpoint refused the audio as too large"),
                                     (400, "bad_request", "Transcription endpoint rejected the request")]:
            fake = self.endpoint(status=status, body={"error": "x"})
            with self.assertRaises(stt.TranscriptionError) as caught:
                asyncio.run(service(fake.url).transcribe_audio(self.audio))
            self.assertEqual(caught.exception.reason, reason)
            self.assertEqual(safe_processing_error(caught.exception), text)
            sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
            import bridge_runner
            message = bridge_runner.describe_failure(text)["message"]
            self.assertIn("transcription endpoint", message.lower())
            self.assertNotIn("OpenRouter", message)
        fake = self.endpoint(body={"text": "Hello world."})
        with self.assertRaises(stt.TranscriptionError) as caught:
            asyncio.run(service(fake.url).transcribe_audio(self.audio))
        self.assertEqual(safe_processing_error(caught.exception), "Transcription endpoint returned no word timestamps")

    def test_no_key_sends_no_authorization(self):
        fake = self.endpoint()
        asyncio.run(service(fake.url, key="")._request_transcript(self.audio, None, None, "whisper-1"))
        self.assertNotIn("Authorization", fake.requests[0]["headers"])

    def test_words_only_inside_segments_are_gathered(self):
        fake = self.endpoint(body={"text": "Hi there.", "segments": [{"words": [{"word": "Hi", "start": 0.0, "end": 0.3}, {"word": "there.", "start": 0.3, "end": 0.7}]}]})
        result = asyncio.run(service(fake.url)._request_transcript(self.audio, None, None, "m"))
        self.assertEqual([word["word"] for word in result["words"]], ["Hi", "there."])

    def test_a_refused_key_is_an_auth_error_with_the_usual_safe_message(self):
        fake = self.endpoint(status=401, body={"error": "bad key sk-test"})
        with self.assertRaises(stt.TranscriptionProviderError) as caught:
            asyncio.run(service(fake.url)._request_transcript(self.audio, None, None, "m"))
        self.assertEqual(caught.exception.reason, "auth")
        self.assertEqual(safe_processing_error(caught.exception), "Transcription authentication failed")
        self.assertNotIn("sk-test", str(caught.exception))

    def test_a_missing_url_says_so(self):
        with self.assertRaises(stt.TranscriptionError) as caught:
            asyncio.run(service("")._request_transcript(self.audio, None, None, "m"))
        self.assertEqual(caught.exception.reason, "endpoint_missing")
        self.assertEqual(safe_failure_code(caught.exception), "transcription.endpoint_missing")
        self.assertEqual(safe_processing_error(caught.exception), "Transcription endpoint is not set up")

    def test_a_whole_run_uses_only_the_named_model_and_needs_no_openrouter_key(self):
        fake = self.endpoint()
        svc = service(fake.url, model="whisper-large-v3-turbo")
        result = asyncio.run(svc.transcribe_audio(self.audio))
        self.assertEqual(result.full_text, "Hello world.")
        self.assertEqual([word.word for segment in result.segments for word in segment.words], ["Hello", "world."])
        self.assertEqual(result.api_costs.provider, "endpoint")
        self.assertEqual(result.api_costs.model, "whisper-large-v3-turbo")
        # BridgeClip doesn't know this service's price: the cost is marked incomplete, not guessed.
        self.assertTrue(result.api_costs.cost_incomplete)
        self.assertEqual(len(fake.requests), 1)

    def test_text_without_word_timings_fails_without_trying_other_models(self):
        fake = self.endpoint(body={"text": "Hello world."})
        with self.assertRaises(stt.TranscriptionError) as caught:
            asyncio.run(service(fake.url).transcribe_audio(self.audio))
        self.assertEqual(caught.exception.reason, "missing_word_timestamps")
        # Asking the same model again wouldn't add timings (only busy and network errors are retried),
        # and there is no OpenRouter fallback: one request.
        self.assertEqual(len(fake.requests), 1)


class EndpointSettingsTest(unittest.TestCase):
    def test_the_endpoint_model_wins_in_every_clipping_mode(self):
        for mode in ("quality", "economy", "advanced"):
            settings = Settings(transcription_source="endpoint", transcription_endpoint_model="whisper-1", clipping_mode=mode)
            self.assertEqual(settings.transcription_model, "whisper-1")
            self.assertEqual(settings.transcription_provider, "endpoint")

    def test_a_missing_model_is_a_clear_error(self):
        with self.assertRaises(ValueError):
            Settings(transcription_source="endpoint", transcription_endpoint_model="").transcription_model

    def test_cloud_is_unchanged(self):
        settings = Settings(transcription_source="cloud", clipping_mode="economy")
        self.assertEqual(settings.transcription_model, "openai/whisper-large-v3-turbo")
        self.assertEqual(settings.transcription_provider, "openrouter")


if __name__ == "__main__":
    unittest.main()
