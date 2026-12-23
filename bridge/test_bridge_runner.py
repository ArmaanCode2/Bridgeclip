import asyncio
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import bridge_runner as bridge


def stdin(text, encoding="utf-8"):
    """A piped stdin: UTF-8 bytes underneath, decoded with ``encoding`` in text mode."""
    return io.TextIOWrapper(io.BytesIO(text.encode("utf-8")), encoding=encoding)


class BridgeTests(unittest.TestCase):
    def config(self, **overrides):
        return {"contract_version": 4, "layout_vision_enabled": True, "job_id": "job-123", "video_url": "https://example.com/video", **overrides}

    def test_openrouter_planning_failures_name_their_cause(self):
        # BUG-005: a rejected key, no credits, a rate limit, a missing model or an unreadable reply
        # from planning on OpenRouter all ended as the generic "The clipping pipeline failed."
        import re
        from unittest.mock import AsyncMock
        import httpx
        from clip_engine.config import Settings
        from clip_engine.error_policy import safe_failure_code, safe_job_error_text, safe_processing_error
        from clip_engine.services.intelligence_planner import IntelligencePlannerService
        from clip_engine.services.transcription_service import TranscriptSegment, TranscriptionResult

        def planning_error(status, body):
            planner = IntelligencePlannerService()
            planner.settings = Settings(_env_file=None, openrouter_api_key="test", clip_judge=False)
            # A streamed body, as OpenRouter's reply is read (a `content=` reply counts as already read).
            planner._http_client = httpx.AsyncClient(base_url="https://example.invalid", transport=httpx.MockTransport(
                lambda request: httpx.Response(status, stream=httpx.ByteStream(body))))
            segments = [TranscriptSegment(start_time_ms=s * 1000, end_time_ms=s * 1000 + 4500, text=f"word{s} end.") for s in range(0, 300, 5)]
            with patch("clip_engine.services.intelligence_planner.asyncio.sleep", new=AsyncMock()), self.assertRaises(Exception) as caught:
                asyncio.run(planner.plan_clips(
                    transcript_result=TranscriptionResult(segments=segments, full_text="", duration_seconds=300),
                    video_metadata=types.SimpleNamespace(duration_seconds=300), max_clips=3, auto_clip_count=False,
                    min_duration_seconds=15, max_duration_seconds=60))
            return caught.exception

        private = json.dumps({"error": {"message": "private provider text"}}).encode()
        reply = lambda content: json.dumps({"choices": [{"message": {"content": content}, "finish_reason": "stop"}], "usage": {}}).encode()
        cases = [
            (401, private, "OpenRouter rejected the API key.", "planning.openrouter_auth"),
            (402, private, "Your OpenRouter account is out of credits.", "planning.openrouter_quota"),
            (403, private, "OpenRouter refused the request.", "planning.openrouter_refused"),
            (404, private, "OpenRouter cannot run the chosen model.", "planning.openrouter_no_endpoint"),
            (429, private, "OpenRouter is limiting requests right now.", "planning.openrouter_rate_limit"),
            (503, private, "OpenRouter or the chosen model is unavailable right now.", "planning.openrouter_unavailable"),
            (400, private, "OpenRouter rejected the request.", "planning.openrouter_bad_request"),
            # An error inside a 200 reply carries the status it stands for.
            (200, json.dumps({"error": {"code": 402, "message": "private provider text"}}).encode(),
             "Your OpenRouter account is out of credits.", "planning.openrouter_quota"),
            (200, b"not json", "OpenRouter returned an unusable response.", "planning.openrouter_invalid_response"),
            (200, reply("no plan here"), "The planning model returned a plan BridgeClip could not read.", "planning.unusable_reply"),
        ]
        for status, body, message, code in cases:
            with self.subTest(status=status, code=code):
                error = planning_error(status, body)
                public = safe_processing_error(error)
                failure = bridge.describe_failure(public)
                self.assertEqual(failure["message"], message)
                self.assertEqual(safe_failure_code(error), code)
                self.assertEqual(safe_job_error_text(public), public)
                for text in failure.values():
                    self.assertNotIn("private", text)
                    # What main's safeBridgeText (src/main/pipeline-runner.ts) lets through; anything else becomes a generic line.
                    self.assertLessEqual(len(text), 300)
                    self.assertIsNone(re.search(r"https?://|[\\/]|(?:token|secret|key)\s*[:=]", text, re.I), text)

        from clip_engine.services.openrouter import OpenRouterError as Slow
        slow = Slow("OpenRouter took too long to answer", retryable=True, openrouter_reason="timeout")
        failure = bridge.describe_failure(safe_processing_error(slow))
        self.assertEqual(failure["message"], "OpenRouter took too long to answer.")
        self.assertIn("Press Continue", failure["hint"])
        self.assertEqual(safe_failure_code(slow), "planning.openrouter_timeout")
        # A limit per day says to continue after the reset, not in a minute (BUG-205).
        from clip_engine.services.ai_client import AiClientError
        for error, words in ((Slow("x", openrouter_reason="daily_limit"), "OpenRouter daily limit"), (AiClientError("x", reason="daily_limit"), "provider's daily limit")):
            public = safe_processing_error(error)
            failure = bridge.describe_failure(public)
            self.assertIn(words, failure["message"])
            self.assertIn("Press Continue after it resets", failure["hint"])
            self.assertEqual(safe_job_error_text(public), public)
            self.assertIsNone(re.search(r"https?://|[\\/]|(?:token|secret|key)\s*[:=]", failure["hint"], re.I))

        # The last attempt's own failure wins over an earlier request's error in its context (a resend
        # without pictures runs inside the first request's `except`).
        from clip_engine.services.intelligence_planner import IntelligencePlanningError
        from clip_engine.services.openrouter import OpenRouterError
        try:
            try:
                raise IntelligencePlanningError("first request", retryable=True) from OpenRouterError("400", openrouter_reason="bad_request")
            except IntelligencePlanningError:
                raise IntelligencePlanningError("resend unreadable", retryable=True, unusable_reply=True)
        except IntelligencePlanningError as resent:
            self.assertEqual(safe_failure_code(resent), "planning.unusable_reply")

        # A crash in BridgeClip's own pick handling is not blamed on the model.
        with patch.object(IntelligencePlannerService, "_bounded_clips", side_effect=TypeError("bug")):
            error = planning_error(200, reply(json.dumps({"clips": []})))
        self.assertEqual(bridge.describe_failure(safe_processing_error(error))["message"], "The clipping pipeline failed.")
        self.assertEqual(safe_failure_code(error), "pipeline.failed")

    def test_download_failures_name_their_cause(self):
        # BUG-028: every download failure but Twitch's became "The video could not be downloaded." with
        # link-and-connection advice, also for a playlist, a live stream, a long video or a local file.
        from clip_engine.error_policy import safe_failure_code, safe_job_error_text, safe_processing_error
        from clip_engine.services.video_downloader import VideoDownloadError
        cases = [
            ("playlist", "This link is a playlist or channel, not a single video."),
            ("live", "This video is live or not yet available."),
            ("too_long", "This video is longer than BridgeClip can process."),
            ("too_large", "This video is larger than 20 GB."),
            ("unavailable", "This video is private, removed or unavailable in your region."),
            ("blocked", "The video service refused the download."),
            ("unreadable", "BridgeClip couldn't read this video file."),
            ("local_missing", "BridgeClip couldn't find this video file."),
            ("link_error", "The video link returned an error."),
            ("unreachable", "BridgeClip couldn't reach the video link."),
        ]
        for reason, message in cases:
            with self.subTest(reason=reason):
                error = VideoDownloadError("raw text from https://example.com/private/path.mp4", reason=reason)
                public = safe_processing_error(error)
                self.assertNotIn("example.com", public)
                self.assertEqual(bridge.describe_failure(public)["message"], message)
                self.assertEqual(safe_failure_code(error), f"download.{reason}")
                self.assertEqual(safe_job_error_text(public), public)
        # Without a reason it stays the general download failure.
        general = safe_processing_error(VideoDownloadError("raw text"))
        self.assertEqual(bridge.describe_failure(general)["message"], "The video could not be downloaded.")

    def test_empty_plans_say_why(self):
        # BUG-031: a run that ended with no candidates before any planner request said "The planner returned
        # no clip candidates" and sent the user to a planner response that doesn't exist.
        from clip_engine.error_policy import NoClipCandidatesError, NoRequestedMomentsError, safe_failure_code, safe_job_error_text, safe_processing_error
        cases = [
            ("range_too_short", "This video is shorter than the clip length you chose."),
            ("no_content", "BridgeClip found no speech and no visible change in this video, or in the part you chose."),
            ("sparse_frames", "BridgeClip found no speech and too few visual moments in this video, or in the part you chose."),
        ]
        for reason, message in cases:
            with self.subTest(reason=reason):
                for error in (NoClipCandidatesError(reason), NoRequestedMomentsError(reason)):
                    public = safe_processing_error(error)
                    self.assertEqual(bridge.describe_failure(public)["message"], message)
                    self.assertEqual(safe_failure_code(error), f"planning.{reason}")
                    self.assertEqual(safe_job_error_text(public), public)
        # A planner that answered with no clips, or an unknown reason, keeps the general message.
        for error in (NoClipCandidatesError(), NoClipCandidatesError("private provider text")):
            self.assertEqual(safe_processing_error(error), "The planner returned no clip candidates")
            self.assertEqual(safe_failure_code(error), "planning.no_candidates")
        self.assertEqual(safe_processing_error(NoRequestedMomentsError()), "No moments matched the clip request")

    def test_real_subprocess_loads_in_repo_engine(self):
        repo_root = os.path.dirname(os.path.dirname(os.path.abspath(bridge.__file__)))
        venv_python = os.path.join(repo_root, "engine", ".venv", "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python")
        python = venv_python if os.path.isfile(venv_python) else sys.executable
        if python == sys.executable and any(importlib.util.find_spec(name) is None for name in ("cv2", "boto3", "pydantic_settings")):
            self.skipTest("Install the locked engine dependencies to run the real bridge subprocess test")
        with tempfile.TemporaryDirectory() as work_root:
            env = {
                **os.environ,
                "PYTHONPATH": os.path.join(repo_root, "engine"),
                "BRIDGECLIP_WORK_ROOT": work_root,
                "OPENROUTER_API_KEY": "",
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            with tempfile.TemporaryFile() as log:
                worker = subprocess.Popen([python, os.path.abspath(bridge.__file__)], stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=log, text=True, cwd=work_root, env=env)
                watchdog = threading.Timer(30, worker.kill)
                watchdog.start()
                try:
                    # As Electron sends it: one line, and stdin stays open until the worker ends (BUG-033).
                    worker.stdin.write(json.dumps(self.config()) + "\n")
                    worker.stdin.flush()
                    stdout = worker.stdout.read()
                    returncode = worker.wait()
                finally:
                    watchdog.cancel()
                    worker.stdin.close()
                    worker.stdout.close()
                log.seek(0)
                stderr = log.read().decode("utf-8", "replace")
        self.assertEqual(returncode, 1, stderr)
        messages = [json.loads(line) for line in stdout.splitlines()]
        self.assertEqual(messages, [{"type": "error", "message": "Missing required API keys: OPENROUTER_API_KEY"}])

    def test_openrouter_key_alone_starts_the_pipeline(self):
        from dataclasses import make_dataclass
        Output = make_dataclass("Output", [("clips", list)])
        requests = []
        class Pipeline:
            def __init__(self, **kwargs): pass
            async def process_video(self, request):
                requests.append(request)
                return types.SimpleNamespace(status="completed", output=Output([]), job_id="job-123")
        modules = {
            "clip_engine.config": types.SimpleNamespace(
                get_settings=lambda: types.SimpleNamespace(openrouter_api_key="test-openrouter"),
                get_caption_preset=lambda name: None),
            "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4),
            "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None),
            "clip_engine.services.ai_clipping_pipeline": types.SimpleNamespace(
                AIClippingPipeline=Pipeline, ClippingJobRequest=lambda **kwargs: kwargs,
                JobStatus=types.SimpleNamespace(COMPLETED="completed")),
        }
        with patch.dict(sys.modules, modules), redirect_stdout(io.StringIO()) as output:
            self.assertTrue(asyncio.run(bridge.run(self.config())))
        self.assertIn('"type": "result"', output.getvalue())
        self.assertEqual(requests[-1]["video_speed"], 1)
        with patch.dict(sys.modules, modules), redirect_stdout(io.StringIO()):
            self.assertTrue(asyncio.run(bridge.run(self.config(video_speed=1.5))))
        self.assertEqual(requests[-1]["video_speed"], 1.5)
        self.assertTrue(requests[-1]["include_title"])
        with patch.dict(sys.modules, modules), redirect_stdout(io.StringIO()):
            self.assertTrue(asyncio.run(bridge.run(self.config(include_title=False))))
        self.assertFalse(requests[-1]["include_title"])
        self.assertIsNone(requests[-1]["clip_request"])
        with patch.dict(sys.modules, modules), redirect_stdout(io.StringIO()):
            self.assertTrue(asyncio.run(bridge.run(self.config(clip_request="the pricing debate"))))
        self.assertEqual(requests[-1]["clip_request"], "the pricing debate")

    def test_clip_request_validation_and_no_match_message(self):
        self.assertEqual(bridge.validate_config(self.config(clip_request="x" * 1000))["clip_request"], "x" * 1000)
        # Main counts UTF-16 units, so the most it forwards is never over the limit in code points.
        self.assertEqual(bridge.validate_config(self.config(clip_request="\U0001F600" * 500))["clip_request"], "\U0001F600" * 500)
        for value in ("", "   ", "x" * 1001, "a\0b", 3, ["pricing"]):
            with self.subTest(value=value), self.assertRaises(ValueError):
                bridge.validate_config(self.config(clip_request=value))
        failure = bridge.describe_failure("No moments matched the clip request")
        self.assertEqual(failure["message"], "No moments matched what you asked to clip.")
        self.assertIn("What to clip", failure["hint"])

    def test_video_speed_validation(self):
        for speed in (1, 1.1, 1.25, 1.5, 1.75, 2):
            self.assertEqual(bridge.validate_config(self.config(video_speed=speed))["video_speed"], speed)
        for speed in (None, True, "1.5", 0, 0.5, 2.01, float("nan"), float("inf")):
            with self.subTest(speed=speed), self.assertRaises(ValueError):
                bridge.validate_config(self.config(video_speed=speed))

    def test_rejects_invalid_config_without_importing_bridgeclip(self):
        for value in ([], None, "config", self.config(contract_version=None), self.config(contract_version=1), self.config(layout_vision_enabled=None), self.config(job_id="../escape"), self.config(video_url="file:///etc/passwd"), self.config(max_clips=True), self.config(include_title="false"), self.config(aspect_ratio="1:1"), self.config(layout_style="unknown"), self.config(pacing="unknown"), self.config(clipping_mode="unknown"), self.config(duration_ranges=["unknown"])):
            with self.subTest(value=value), self.assertRaises(ValueError):
                bridge.validate_config(value)

    def test_output_and_local_mode_are_set_before_settings_load(self):
        observed = []
        def get_settings():
            observed.append((os.environ["LOCAL_MODE"], os.environ["LOCAL_OUTPUT_DIR"], os.environ["LAYOUT_VISION_ENABLED"]))
            return types.SimpleNamespace(openrouter_api_key=None)
        config_module = types.SimpleNamespace(get_settings=get_settings, get_caption_preset=lambda name: None)
        pipeline_module = types.SimpleNamespace(AIClippingPipeline=None, ClippingJobRequest=None, JobStatus=None)
        with patch.dict(sys.modules, {"clip_engine.config": config_module, "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4), "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None), "clip_engine.services.ai_clipping_pipeline": pipeline_module}), patch.dict(os.environ, {"LOCAL_MODE": "false"}), redirect_stdout(io.StringIO()):
            self.assertFalse(asyncio.run(bridge.run(self.config(output_dir=os.path.abspath("output")))))
        self.assertEqual(observed, [("true", os.path.abspath("output"), "true")])

    def test_disabling_vision_is_applied_before_engine_settings_load(self):
        observed = []
        def get_settings():
            observed.append(os.environ["LAYOUT_VISION_ENABLED"])
            return types.SimpleNamespace(openrouter_api_key=None)
        config_module = types.SimpleNamespace(get_settings=get_settings, get_caption_preset=lambda name: None)
        pipeline_module = types.SimpleNamespace(AIClippingPipeline=None, ClippingJobRequest=None, JobStatus=None)
        modules = {"clip_engine.config": config_module, "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4), "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None), "clip_engine.services.ai_clipping_pipeline": pipeline_module}
        with patch.dict(sys.modules, modules), redirect_stdout(io.StringIO()):
            self.assertFalse(asyncio.run(bridge.run(self.config(layout_vision_enabled=False))))
        self.assertEqual(observed, ["false"])

    def test_economy_models_are_selected_before_engine_settings_load(self):
        observed = []
        def get_settings():
            observed.append({key: os.environ.get(key) for key in (
                "CLIPPING_MODE", "PLANNER_MODEL", "EDITORIAL_REPAIR_MODEL", "PLANNER_FALLBACK_MODELS", "LAYOUT_VISION_ENABLED"
            )})
            return types.SimpleNamespace(openrouter_api_key=None)
        modules = {
            "clip_engine.config": types.SimpleNamespace(get_settings=get_settings, get_caption_preset=lambda name: None),
            "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4),
            "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None),
            "clip_engine.services.ai_clipping_pipeline": types.SimpleNamespace(AIClippingPipeline=None, ClippingJobRequest=None, JobStatus=None),
        }
        with patch.dict(sys.modules, modules), patch.dict(os.environ, {}, clear=True), redirect_stdout(io.StringIO()):
            self.assertFalse(asyncio.run(bridge.run(self.config(clipping_mode="economy"))))
        self.assertEqual(observed, [{
            "CLIPPING_MODE": "economy", "PLANNER_MODEL": "z-ai/glm-5.3-flash",
            "EDITORIAL_REPAIR_MODEL": "google/gemini-3.8-flash",
            "PLANNER_FALLBACK_MODELS": "", "LAYOUT_VISION_ENABLED": "false",
        }])

    def test_malformed_json_has_structured_error_and_failure_exit(self):
        output = io.StringIO()
        with patch.object(sys, "argv", ["bridge_runner.py", "[]"]), redirect_stdout(output):
            self.assertEqual(bridge.main(), 1)
        self.assertEqual(json.loads(output.getvalue())["type"], "error")

    def test_advanced_models_are_applied_before_cached_settings_load(self):
        observed = []
        keys = ("CLIPPING_MODE", "PLANNER_MODEL", "ADVANCED_TRANSCRIPTION_MODEL", "PLANNER_FALLBACK_MODELS", "PLANNER_MAX_OUTPUT_TOKENS", "PLANNER_SUPPORTS_IMAGES")
        def get_settings():
            observed.append({key: os.environ.get(key) for key in keys})
            return types.SimpleNamespace(openrouter_api_key=None)
        modules = {
            "clip_engine.config": types.SimpleNamespace(get_settings=get_settings, get_caption_preset=lambda name: None),
            "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4),
            "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None),
            "clip_engine.services.ai_clipping_pipeline": types.SimpleNamespace(AIClippingPipeline=None, ClippingJobRequest=None, JobStatus=None),
        }
        config = self.config(clipping_mode="advanced", planner_model="vendor/planner", transcription_model="vendor/speech",
                             planner_max_output_tokens=8192, planner_supports_images=False)
        with patch.dict(sys.modules, modules), patch.dict(os.environ, {}, clear=True), redirect_stdout(io.StringIO()):
            self.assertFalse(asyncio.run(bridge.run(config)))
        self.assertEqual(observed, [dict(zip(keys, ["advanced", "vendor/planner", "vendor/speech", "", "8192", "false"]))])

    def test_advanced_model_ids_and_capabilities_are_validated(self):
        config = self.config(clipping_mode="advanced", planner_model="vendor/planner", transcription_model="vendor/speech")
        self.assertEqual(bridge.validate_config(config), config)
        for patch_values in [{"planner_model": ""}, {"transcription_model": None}, {"planner_model": "a/b,c/d"},
                             {"planner_model": "vendor/model\n"}, {"planner_model": "https://example.com/model"},
                             {"planner_max_output_tokens": 32001}, {"planner_supports_images": "true"},
                             {"planner_input_price": float("nan")}, {"clipping_mode": "quality"}]:
            with self.subTest(patch=patch_values), self.assertRaises(ValueError):
                bridge.validate_config({**config, **patch_values})

    def test_stdin_transport_and_size_limit(self):
        async def success(config):
            return True
        with patch.object(sys, "argv", ["bridge_runner.py"]), patch.object(sys, "stdin", stdin(json.dumps(self.config()))), patch.object(bridge, "run", success):
            self.assertEqual(bridge.main(), 0)
        for raw in (" " * 65537, "\U0001F7E5" * 65537):
            with patch.object(sys, "argv", ["bridge_runner.py"]), patch.object(sys, "stdin", stdin(raw)), redirect_stdout(io.StringIO()):
                self.assertEqual(bridge.main(), 1)

    def test_stdin_is_read_as_utf8_whatever_the_console_code_page(self):
        # Windows gives a piped stdin the ANSI code page (cp1252); Electron writes UTF-8.
        with tempfile.TemporaryDirectory() as folder:
            video = os.path.join(folder, "stream \U0001F7E5 café क्लिप.mp4")
            open(video, "wb").close()
            received = []

            async def success(config):
                received.append(config)
                return True
            raw = json.dumps(self.config(video_url=video, clip_request="the café bit \U0001F600"), ensure_ascii=False)
            with patch.object(sys, "argv", ["bridge_runner.py"]), patch.object(sys, "stdin", stdin(raw, "cp1252")), \
                    patch.object(bridge, "run", success):
                self.assertEqual(bridge.main(), 0)
        self.assertEqual(received[0]["video_url"], video)
        self.assertEqual(received[0]["clip_request"], "the café bit \U0001F600")

    def test_provider_errors_do_not_disclose_exception_text(self):
        output = io.StringIO()
        async def fail(config):
            raise RuntimeError("private-provider-token")
        with patch.object(sys, "argv", ["bridge_runner.py", json.dumps(self.config())]), patch.object(bridge, "run", fail), redirect_stdout(output), self.assertLogs(bridge.logger) as logs:
            self.assertEqual(bridge.main(), 1)
        self.assertNotIn("private-provider-token", output.getvalue() + str(logs.output))

    def test_server_proxies_are_cleared_before_settings_load(self):
        observed = []
        def get_settings():
            observed.append((os.environ["YTDLP_PROXIES"], os.environ["YTDLP_PROXY"]))
            return types.SimpleNamespace(openrouter_api_key=None)
        config_module = types.SimpleNamespace(get_settings=get_settings, get_caption_preset=lambda name: None)
        pipeline_module = types.SimpleNamespace(AIClippingPipeline=None, ClippingJobRequest=None, JobStatus=None)
        with patch.dict(sys.modules, {"clip_engine.config": config_module, "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4), "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None), "clip_engine.services.ai_clipping_pipeline": pipeline_module}), patch.dict(os.environ, {"YTDLP_PROXIES": "socks5h://user:pass@proxy:1"}), redirect_stdout(io.StringIO()):
            asyncio.run(bridge.run(self.config()))
        self.assertEqual(observed, [("", "")])

    def test_ytdlp_plugins_are_disabled_before_engine_loads(self):
        observed = []
        def get_settings():
            observed.append(os.environ.get("YTDLP_NO_PLUGINS"))
            return types.SimpleNamespace(openrouter_api_key=None)
        config_module = types.SimpleNamespace(get_settings=get_settings, get_caption_preset=lambda name: None)
        pipeline_module = types.SimpleNamespace(AIClippingPipeline=None, ClippingJobRequest=None, JobStatus=None)
        with patch.dict(sys.modules, {"clip_engine.config": config_module, "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4), "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None), "clip_engine.services.ai_clipping_pipeline": pipeline_module}), patch.dict(os.environ, {}, clear=True), redirect_stdout(io.StringIO()):
            asyncio.run(bridge.run(self.config()))
        self.assertEqual(observed, ["1"])

    def test_failures_map_to_fixed_messages(self):
        blocked = bridge.describe_failure("YouTube download failed after trying all 5 proxies. Last error: ERROR: unable to download video data: HTTP Error 403: Forbidden")
        self.assertEqual(blocked["message"], "The video service refused the download.")
        secret = "socks5h://user:secret-pass@10.0.0.1:1 /Users/someone/private.mp4"
        fallback = bridge.describe_failure(RuntimeError(secret))
        self.assertEqual(fallback["message"], "The clipping pipeline failed.")
        self.assertNotIn("secret-pass", json.dumps(fallback))
        self.assertEqual(bridge.describe_failure(None)["message"], "The clipping pipeline failed.")
        incomplete = bridge.describe_failure('No clips were approved. Review could not finish for 10 of 11 candidates. ' + secret)
        self.assertEqual(incomplete['message'], 'Clip review could not finish; no clips were exported.')
        self.assertIn('does not mean the video has no suitable clips', incomplete['hint'])
        self.assertNotIn('secret-pass', json.dumps(incomplete))
        self.assertEqual(bridge.describe_failure('No clips passed the coherence review.')['message'], 'No clips passed the coherence review.')
        # BUG-010: a candidate the review could not read is not reported as one that failed it.
        unread = bridge.describe_failure('No clips were approved because the review could not read any of the 3 candidates: 3 were too long for the review to read. ' + secret)
        self.assertEqual(unread['message'], 'The clips were too long for Jev review to read, so no clips were exported.')
        self.assertIn('Choose a shorter clip length', unread['hint'])
        self.assertNotIn('secret-pass', json.dumps(unread))
        silent = bridge.describe_failure('No clips were approved because the review could not read any of the 2 candidates: 2 had no speech to review.')
        self.assertEqual(silent['message'], 'Jev review had no speech to read, so no clips were exported.')
        self.assertNotIn('shorter clip length', silent['hint'], 'a silent video is not fixed by shorter clips')
        unavailable = bridge.describe_failure('No clips were approved because Jev review was unavailable for every candidate (3 of 3). ' + secret)
        self.assertEqual(unavailable['message'], 'Jev review was unavailable, so no clips were exported.')
        self.assertIn('turn off Jev review in Settings → TypeSafe Jev', unavailable['hint'])
        credits = bridge.describe_failure('No clips were approved. OpenRouter reported insufficient credits for Jev review, so 2 of 3 candidates could not be reviewed.')
        self.assertEqual(credits['message'], 'OpenRouter ran out of credits during Jev review; no clips were exported.')
        self.assertIn('turn off Jev review in Settings → TypeSafe Jev', credits['hint'])
        for failure in (unavailable, credits):
            # The desktop app drops hints with slashes, URLs or more than 300 characters.
            self.assertLessEqual(len(failure['hint']), 300)
            self.assertNotRegex(failure['hint'], r'https?://|[\\/]')
        empty = bridge.describe_failure("No clip-worthy moments found (the video may have no speech, or the selected time range is too short for the chosen clip length)")
        self.assertEqual(empty["message"], "BridgeClip couldn't find any clips in this video.")
        no_candidates = bridge.describe_failure('The planner returned no clip candidates ' + secret)
        self.assertEqual(no_candidates['message'], 'The planner returned no clip candidates.')
        self.assertIn('planner response', no_candidates['hint'])
        self.assertNotIn('secret-pass', json.dumps(no_candidates))
        self.assertEqual(bridge.describe_failure("Transcription authentication failed")["message"], "OpenRouter rejected the transcription request.")
        self.assertEqual(bridge.describe_failure("Transcription account credit limit reached")["message"], "OpenRouter could not transcribe the video because the account has insufficient credit or a spending limit.")
        self.assertEqual(bridge.describe_failure("Transcription providers are temporarily rate limited")["message"], "Transcription providers are busy after automatic recovery attempts.")
        self.assertEqual(bridge.describe_failure("Transcription service unavailable")["message"], "OpenRouter could not be reached for transcription.")
        self.assertEqual(bridge.describe_failure("Transcription request rejected by provider")["message"], "OpenRouter rejected the transcription audio request.")
        self.assertEqual(bridge.describe_failure("Transcription response lacked word timestamps")["message"], "OpenRouter returned a transcript without word timestamps.")
        self.assertEqual(bridge.describe_failure("Video render failed")["message"], "Clip rendering failed.")
        self.assertEqual(bridge.describe_failure("Video render took too long")["message"], "Making the clips took too long, so none was finished.")
        self.assertEqual(bridge.describe_failure("Not enough disk space to save clips")["message"],
                         "There is not enough free disk space to finish this video.")
        self.assertEqual(bridge.describe_failure("Video download failed")["message"], "The video could not be downloaded.")

    def test_twitch_failures_are_actionable_and_safe_for_the_desktop(self):
        cases = {
            "Unsupported Twitch source": "Choose a public, completed Twitch VOD.",
            "Twitch VOD is not completed": "This Twitch video is still live or processing.",
            "Twitch VOD duration is invalid or too long": "This Twitch video has no usable duration or exceeds the ten hour limit.",
            "Twitch VOD unavailable": "The Twitch VOD could not be downloaded.",
        }
        for error, message in cases.items():
            with self.subTest(error=error):
                result = bridge.describe_failure(error)
                self.assertEqual(result["message"], message)
                self.assertTrue(result["hint"])
                for value in result.values():
                    self.assertNotIn("/", value)
                    self.assertNotIn("https:", value)
        self.assertIn("signed out", bridge.describe_failure("Twitch VOD unavailable")["hint"])

    def test_engine_stdout_cannot_corrupt_protocol(self):
        script = (
            "import os, subprocess, sys; import bridge_runner as b\n"
            "b.reserve_stdout_for_protocol()\n"
            "sys.stdout.write('[download]   6.0% of 166MiB\\r'); sys.stdout.flush()\n"
            "subprocess.run([sys.executable, '-c', 'print(\"child noise\")'])\n"
            "b.emit({'type': 'error', 'message': 'x'})\n"
        )
        done = subprocess.run([sys.executable, "-c", script], cwd=os.path.dirname(os.path.abspath(bridge.__file__)), capture_output=True, text=True, timeout=30)
        self.assertEqual(done.stdout, json.dumps({"type": "error", "message": "x"}) + "\n")
        self.assertIn("child noise", done.stderr)


class AdvancedModeWithLocalWhisperTests(unittest.TestCase):
    def config(self, **overrides):
        return {"contract_version": 4, "layout_vision_enabled": True, "job_id": "job-123",
                "video_url": "https://example.com/video", "clipping_mode": "advanced",
                "planner_model": "vendor/planner", **overrides}

    def test_no_cloud_transcription_model_is_needed_when_transcription_is_local(self):
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "local"}):
            self.assertEqual(bridge.validate_config(self.config())["planner_model"], "vendor/planner")

    def test_a_cloud_model_is_still_required_for_cloud_transcription(self):
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "cloud"}), self.assertRaises(ValueError):
            bridge.validate_config(self.config())

    def test_a_malformed_model_is_rejected_even_when_transcription_is_local(self):
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "local"}), self.assertRaises(ValueError):
            bridge.validate_config(self.config(transcription_model="not a model id"))

    def test_the_planner_model_is_still_required(self):
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "local"}), self.assertRaises(ValueError):
            bridge.validate_config(self.config(planner_model=""))

    def test_your_endpoint_needs_no_openrouter_transcription_model(self):
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "endpoint"}):
            self.assertEqual(bridge.validate_config(self.config())["planner_model"], "vendor/planner")

    def test_gemini_transcription_needs_no_openrouter_transcription_model(self):
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "gemini"}):
            self.assertEqual(bridge.validate_config(self.config())["planner_model"], "vendor/planner")
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "gemini"}), self.assertRaises(ValueError):
            bridge.validate_config(self.config(planner_model=""))
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "gemini"}), self.assertRaises(ValueError):
            bridge.validate_config(self.config(transcription_model="not a model id"))

    def test_a_partial_transcript_still_transcribes_so_cloud_needs_its_model(self):
        # BUG-029: Continue from transcript.partial.json transcribes the rest.
        partial = os.path.abspath(os.path.join("run", "transcript.partial.json"))
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "cloud"}):
            with self.assertRaises(ValueError):
                bridge.validate_config(self.config(resume_transcript=partial))
            whole = os.path.abspath(os.path.join("run", "transcript.json"))
            self.assertEqual(bridge.validate_config(self.config(resume_transcript=whole))["resume_transcript"], whole)
            self.assertEqual(bridge.validate_config(self.config(resume_transcript=partial, transcription_model="vendor/speech"))["resume_transcript"], partial)
        with self.assertRaises(ValueError):
            bridge.validate_config(self.config(resume_transcript=os.path.abspath("notes.json")))


class ProviderConfigurationTests(unittest.TestCase):
    """Which settings each AI provider and transcription source needs."""

    def settings(self, **values):
        base = dict(ai_provider="openrouter", openrouter_api_key="", gemini_api_key="", openai_compatible_url="",
                    openai_compatible_model="", transcription_source="cloud", local_whisper_mode="builtin",
                    local_whisper_url="")
        base.update(values)
        return types.SimpleNamespace(**base)

    def test_matrix(self):
        cases = [
            (dict(), ["OPENROUTER_API_KEY"]),
            (dict(openrouter_api_key="k"), []),
            # Gemini with cloud transcription still needs OpenRouter for the transcript.
            (dict(ai_provider="gemini", gemini_api_key="g"), ["OPENROUTER_API_KEY"]),
            (dict(ai_provider="gemini", gemini_api_key="g", transcription_source="local"), []),
            (dict(ai_provider="gemini", transcription_source="local"), ["GEMINI_API_KEY"]),
            (dict(ai_provider="openai-compatible", transcription_source="local"),
             ["OPENAI_COMPATIBLE_URL", "OPENAI_COMPATIBLE_MODEL"]),
            (dict(ai_provider="openai-compatible", openai_compatible_url="http://h/v1",
                  openai_compatible_model="m", transcription_source="local"), []),
            (dict(ai_provider="gemini", gemini_api_key="g", transcription_source="local",
                  local_whisper_mode="server"), ["LOCAL_WHISPER_URL"]),
            (dict(ai_provider="gemini", gemini_api_key="g", transcription_source="local",
                  local_whisper_mode="server", local_whisper_url="http://127.0.0.1:8000/v1"), []),
            # OpenRouter planning with local transcription needs only the key.
            (dict(openrouter_api_key="k", transcription_source="local"), []),
            # The Claude plan needs no key, only a way to start Claude Code.
            (dict(ai_provider="claude-plan", claude_plan_runner='{"command": ["claude"]}', transcription_source="local"), []),
            (dict(ai_provider="claude-plan", transcription_source="local"), ["CLAUDE_PLAN_RUNNER"]),
            # Cloud transcription still runs on OpenRouter.
            (dict(ai_provider="claude-plan", claude_plan_runner='{"command": ["claude"]}'), ["OPENROUTER_API_KEY"]),
            # The Google plan likewise needs only a way to start agy.
            (dict(ai_provider="agy-plan", agy_plan_runner='{"command": ["agy"]}', transcription_source="local"), []),
            (dict(ai_provider="agy-plan", transcription_source="local"), ["AGY_PLAN_RUNNER"]),
            (dict(ai_provider="agy-plan", agy_plan_runner='{"command": ["agy"]}'), ["OPENROUTER_API_KEY"]),
            # Your endpoint needs its URL and model, never an OpenRouter key; its own key is optional.
            (dict(ai_provider="gemini", gemini_api_key="g", transcription_source="endpoint"),
             ["TRANSCRIPTION_ENDPOINT_URL", "TRANSCRIPTION_ENDPOINT_MODEL"]),
            (dict(ai_provider="gemini", gemini_api_key="g", transcription_source="endpoint",
                  transcription_endpoint_url="https://api.example.com/v1", transcription_endpoint_model="whisper-1"), []),
            # Gemini transcription needs the Gemini key, never an OpenRouter key, whoever picks the clips.
            (dict(ai_provider="gemini", gemini_api_key="g", transcription_source="gemini"), []),
            (dict(ai_provider="gemini", transcription_source="gemini"), ["GEMINI_API_KEY"]),
            (dict(ai_provider="claude-plan", claude_plan_runner='{"command": ["claude"]}', transcription_source="gemini", gemini_api_key="g"), []),
            (dict(ai_provider="claude-plan", claude_plan_runner='{"command": ["claude"]}', transcription_source="gemini"), ["GEMINI_API_KEY"]),
            (dict(openrouter_api_key="k", transcription_source="gemini"), ["GEMINI_API_KEY"]),
            (dict(openrouter_api_key="k", transcription_source="gemini", gemini_api_key="g"), []),
        ]
        for values, expected in cases:
            with self.subTest(values=values):
                self.assertEqual(bridge.missing_configuration(self.settings(**values)), expected)

    def test_claude_plan_failures_say_what_to_do_next(self):
        from clip_engine.error_policy import safe_failure_code, safe_processing_error
        from clip_engine.services.ai_client import AiClientError
        from clip_engine.services.claude_plan import _error

        # From the error the provider raises to what the person reads, through the pipeline's own filter.
        for reason, message, words in (("claude_auth", "not signed in", "sign in"), ("not_installed", "could not start", "installed"),
                                       ("outdated", "too old", "claude update"), ("plan_limit", "usage limit", "after it resets"),
                                       ("claude_model", "cannot use", "another model"), ("too_long", "too long", "larger model"),
                                       ("claude_billing", "not using your Claude plan", "sign in with your plan"),
                                       ("claude_timeout", "too long", "lower effort"), ("images_off", "no speech", "Read images")):
            with self.subTest(reason=reason):
                error = _error(reason, "words from Claude Code, with a secret")
                self.assertIsInstance(error, AiClientError)
                failure = bridge.describe_failure(safe_processing_error(error))
                self.assertIn(message, failure["message"])
                self.assertIn(words, failure["hint"])
                self.assertEqual(safe_failure_code(error), f"planning.ai_{reason}")
                self.assertNotIn("secret", json.dumps(failure))

    def test_google_plan_failures_say_what_to_do_next(self):
        import re
        from clip_engine.error_policy import safe_failure_code, safe_job_error_text, safe_processing_error
        from clip_engine.services.agy_plan import _error

        # From the error the provider raises to what the person reads, through the pipeline's own filter.
        for reason, message, words in (("agy_auth", "not signed in to your Google account", "run agy and sign in"),
                                       ("agy_limit", "Google plan reached its usage limit", "after it resets"),
                                       ("agy_model", "cannot use the chosen model", "another model on the Google plan card"),
                                       ("agy_timeout", "agy took too long", "lower effort"),
                                       ("agy_not_installed", "could not start agy", "Antigravity CLI is installed"),
                                       ("agy_images", "can't read its frames", "reads images")):
            with self.subTest(reason=reason):
                error = _error(reason, "words from agy, with a secret")
                public = safe_processing_error(error)
                failure = bridge.describe_failure(public)
                self.assertIn(message, failure["message"])
                self.assertIn(words, failure["hint"])
                self.assertEqual(safe_failure_code(error), f"planning.ai_{reason}")
                self.assertEqual(safe_job_error_text(public), public)
                self.assertNotIn("secret", json.dumps(failure))
                # What main's safeBridgeText lets through; anything else would become a generic line.
                for text in failure.values():
                    self.assertIsNone(re.search(r"https?://|[\\/]|(?:token|secret|key)\s*[:=]", text, re.I), text)

    def test_local_whisper_failures_are_not_reported_as_openrouter_problems(self):
        for error in ("Local Whisper is not installed", "Local Whisper model could not be loaded",
                      "Local Whisper server could not be reached", "Local Whisper server did not return word timestamps",
                      "Local Whisper transcription failed", "Local Whisper could not use the GPU"):
            with self.subTest(error=error):
                message = bridge.describe_failure(error)["message"]
                self.assertNotIn("OpenRouter", message)
                self.assertNotEqual(message, "Audio transcription failed.")

    def test_ai_provider_failures_have_specific_actionable_messages(self):
        # Must match AI_PROVIDER_ERRORS in engine/clip_engine/error_policy.py.
        texts = ("AI provider rejected the API key", "AI provider account is out of credit", "AI model was not found",
                 "AI provider rate limit or quota reached", "AI provider could not be reached",
                 "AI provider is temporarily unavailable", "AI provider rejected the request",
                 "AI provider returned an invalid response", "AI model is not configured",
                 "AI endpoint URL is not configured", "AI endpoint was not found", "AI provider took too long to answer")
        seen = set()
        for text in texts:
            with self.subTest(text=text):
                failure = bridge.describe_failure(text)
                self.assertNotEqual(failure["message"], "The clipping pipeline failed.")
                self.assertNotIn("OpenRouter", failure["message"] + failure["hint"])
                seen.add(failure["message"])
        self.assertGreaterEqual(len(seen), 9)
        # It points at the example under the URL field without a slash: main replaces any hint with one (BUG-027).
        hint = bridge.describe_failure("AI endpoint was not found")["hint"]
        self.assertIn("endpoint URL", hint)
        self.assertNotIn("/", hint)

    def test_an_own_model_review_failure_names_the_ai_review_not_openrouter(self):
        for text in ("No clips were approved because the AI review was unavailable for every candidate (3 of 3).",
                     "No clips were approved. Your AI provider reported insufficient credit for the AI review, so 2 of 4"):
            with self.subTest(text=text):
                failure = bridge.describe_failure(text)
                self.assertIn("AI review", failure["message"])
                self.assertNotIn("OpenRouter", failure["message"] + failure["hint"])
        jev = bridge.describe_failure("No clips were approved because Jev review was unavailable for every candidate (3 of 3).")
        self.assertEqual(jev["message"], "Jev review was unavailable, so no clips were exported.")

    def test_gemini_decision_needs_the_gemini_key_in_every_run_whether_jev_reviews_or_not(self):
        base = dict(openrouter_api_key="k", gemini_decision_enabled=True)
        self.assertEqual(bridge.missing_configuration(self.settings(**base), reviews=True), ["GEMINI_API_KEY"])
        self.assertEqual(bridge.missing_configuration(self.settings(**base, gemini_api_key="g"), reviews=True), [])
        # Jev off: Gemini Decision is the only review, and still needs the key.
        self.assertEqual(bridge.missing_configuration(self.settings(**base)), ["GEMINI_API_KEY"])
        self.assertEqual(bridge.missing_configuration(self.settings(**base, gemini_api_key="g")), [])
        self.assertEqual(bridge.missing_configuration(self.settings(openrouter_api_key="k"), reviews=True), [])
        # Named once when Gemini also picks the clips.
        self.assertEqual(bridge.missing_configuration(self.settings(ai_provider="gemini", transcription_source="local", gemini_decision_enabled=True), reviews=True),
                         ["GEMINI_API_KEY"])

    def test_existing_openrouter_failures_are_unchanged(self):
        self.assertEqual(bridge.describe_failure("Transcription authentication failed")["message"],
                         "OpenRouter rejected the transcription request.")
        self.assertEqual(bridge.describe_failure("Transcription failed")["message"], "Audio transcription failed.")

    def test_a_run_from_a_saved_transcript_needs_nothing_for_transcription(self):
        cases = [
            # Gemini planning no longer needs OpenRouter when nothing is transcribed.
            (dict(ai_provider="gemini", gemini_api_key="g"), []),
            (dict(ai_provider="gemini", gemini_api_key="g", transcription_source="local",
                  local_whisper_mode="server"), []),
            # Nor the Gemini key for transcription when the clips are planned elsewhere.
            (dict(openrouter_api_key="k", transcription_source="gemini"), []),
            # The planner's own settings are still required.
            (dict(), ["OPENROUTER_API_KEY"]),
            (dict(ai_provider="openai-compatible"), ["OPENAI_COMPATIBLE_URL", "OPENAI_COMPATIBLE_MODEL"]),
        ]
        for values, expected in cases:
            with self.subTest(values=values):
                self.assertEqual(bridge.missing_configuration(self.settings(**values), transcribes=False), expected)

    def test_an_unusable_saved_transcript_has_its_own_message(self):
        # Must match SAVED_TRANSCRIPT_ERROR in engine/clip_engine/error_policy.py.
        failure = bridge.describe_failure("Saved transcript could not be reused")
        self.assertEqual(failure["message"], "The transcript from the earlier run could not be used.")
        self.assertIn("Run again", failure["hint"])


class ResumeTranscriptConfigTests(unittest.TestCase):
    def config(self, **overrides):
        return {"contract_version": 4, "layout_vision_enabled": True, "job_id": "job-123",
                "video_url": "https://example.com/video", **overrides}

    def test_only_an_absolute_transcript_json_path_is_accepted(self):
        path = os.path.abspath(os.path.join("clips", "earlier-run", "transcript.json"))
        self.assertEqual(bridge.validate_config(self.config(resume_transcript=path))["resume_transcript"], path)
        for value in ("transcript.json", os.path.join("relative", "transcript.json"),
                      os.path.abspath("edit_audit.json"), path + "\0", 3, "", os.path.abspath("x" * 4100 + "/transcript.json")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                bridge.validate_config(self.config(resume_transcript=value))

    def test_advanced_mode_needs_no_cloud_transcription_model_when_continuing(self):
        path = os.path.abspath(os.path.join("clips", "earlier-run", "transcript.json"))
        config = self.config(clipping_mode="advanced", planner_model="vendor/planner", resume_transcript=path)
        with patch.dict(os.environ, {"TRANSCRIPTION_SOURCE": "cloud"}):
            self.assertEqual(bridge.validate_config(config)["planner_model"], "vendor/planner")
            with self.assertRaises(ValueError):
                bridge.validate_config({**config, "planner_model": ""})

    def test_the_saved_transcript_reaches_the_pipeline_without_an_openrouter_key(self):
        from dataclasses import make_dataclass
        Output = make_dataclass("Output", [("clips", list)])
        requests = []

        class Pipeline:
            def __init__(self, **kwargs): pass

            async def process_video(self, request):
                requests.append(request)
                return types.SimpleNamespace(status="completed", output=Output([]), job_id="job-123")
        settings = types.SimpleNamespace(ai_provider="gemini", gemini_api_key="g", openrouter_api_key="",
                                         transcription_source="cloud")
        modules = {
            "clip_engine.config": types.SimpleNamespace(get_settings=lambda: settings, get_caption_preset=lambda name: None),
            "clip_engine.bridge_contract": types.SimpleNamespace(BRIDGE_CONTRACT_VERSION=4),
            "clip_engine.logging_safety": types.SimpleNamespace(install_safe_logging=lambda: None),
            "clip_engine.services.ai_clipping_pipeline": types.SimpleNamespace(
                AIClippingPipeline=Pipeline, ClippingJobRequest=lambda **kwargs: kwargs,
                JobStatus=types.SimpleNamespace(COMPLETED="completed")),
        }
        path = os.path.abspath(os.path.join("clips", "earlier-run", "transcript.json"))
        with patch.dict(sys.modules, modules), redirect_stdout(io.StringIO()) as output:
            self.assertTrue(asyncio.run(bridge.run(self.config(resume_transcript=path))))
        self.assertIn('"type": "result"', output.getvalue())
        self.assertEqual(requests[-1]["resume_transcript_path"], path)
        # Without a saved transcript, cloud transcription still needs the OpenRouter key.
        with patch.dict(sys.modules, modules), redirect_stdout(io.StringIO()) as output:
            self.assertFalse(asyncio.run(bridge.run(self.config())))
        self.assertIn("OPENROUTER_API_KEY", output.getvalue())


if __name__ == '__main__':
    unittest.main()
