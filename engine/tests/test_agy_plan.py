"""Offline tests for the Google plan provider. A fake `agy` program replays what agy 1.5.20 prints.

The event shapes come from real `agy -p= --input-format stream-json --output-format stream-json` runs
(2026-11-30): an `init` event with the conversation id first, `step_update` events, then one `result`.
"""

import asyncio
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from clip_engine.config import Settings
from clip_engine.error_policy import AI_PROVIDER_ERRORS
from clip_engine.services import agy_plan, ai_client, claude_plan
from clip_engine.services.ai_client import (
    AiClientError,
    active_model,
    get_ai_client,
    has_credentials,
    own_model_chat,
    provider_of,
    request_timeout,
    supports_images,
)
from clip_engine.services.openrouter import json_schema_format

FAKE_AGY = r'''
import json, os, sys, time

argv = sys.argv[1:]
spec = json.load(open(os.environ["FAKE_SPEC"], encoding="utf-8"))
record = {"argv": argv, "cwd": os.getcwd(), "env": dict(os.environ), "stdin": sys.stdin.read(), "started": time.time()}
for flag in ("--settings", "--json-schema"):
    if flag in argv:
        path = argv[argv.index(flag) + 1]
        record[flag] = {"path": path, "text": open(path, encoding="utf-8").read()}
if "--log-file" in argv:
    # agy writes its log where it was told.
    open(argv[argv.index("--log-file") + 1], "w", encoding="utf-8").write("I1130 agy log\n")
folder = os.environ["FAKE_RECORDS"]
name = f"{os.getpid()}-{time.time_ns()}"
with open(os.path.join(folder, name + ".json"), "w", encoding="utf-8") as file:
    json.dump(record, file)
sys.stdout.reconfigure(encoding="utf-8")
lines = spec.get("stdout", [])
# The init event comes at once, like agy's; the rest after the run's work.
if lines and isinstance(lines[0], dict) and lines[0].get("event") == "init":
    print(json.dumps(lines[0]), flush=True)
    lines = lines[1:]
time.sleep(spec.get("sleep", 0))
with open(os.path.join(folder, name + ".done"), "w") as file:
    file.write("finished")
for line in lines:
    print(json.dumps(line) if isinstance(line, dict) else line, flush=True)
sys.stderr.write(spec.get("stderr", ""))
sys.exit(spec.get("exit", 0))
'''

CONVERSATION = "a5547b8c-e09f-4cfe-9df6-f4e95c6dc9eb"
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SCHEMA = {"type": "object", "properties": {"answer": {"type": "string"}}, "required": ["answer"], "additionalProperties": False}
USAGE = {"input_tokens": 14571, "output_tokens": 12, "thinking_tokens": 3, "cache_read_tokens": 40, "total_tokens": 14586}


def init(conversation=CONVERSATION):
    return {"event": "init", "conversation_id": conversation, "init": {"model": "gemini-3.8-flash-high", "cwd": "x", "tools": [],
                                                                       "permission_mode": "request-review"}}


def result(conversation=CONVERSATION, **fields):
    return {"event": "result", "result": {"conversation_id": conversation, "status": "SUCCESS", "response": '{"answer":"yes"}',
                                          "duration_seconds": 5.0, "num_turns": 1, "usage": USAGE, **fields}}


def answered(response='{"answer":"yes"}', conversation=CONVERSATION, **fields):
    return [init(conversation),
            {"event": "step_update", "step_update": {"conversation_id": conversation, "step_index": 1, "state": "DONE",
                                                     "step_type": "agent_response", "text_delta": response}},
            result(conversation, response=response, **fields)]


def failed(error, conversation=CONVERSATION):
    return [init(conversation),
            result(conversation, status="ERROR", response="", error=error, finished_reason="error",
                   usage={key: 0 for key in USAGE})]


@pytest.fixture(autouse=True)
def fresh_job(monkeypatch):
    """One process runs one job, so a stopped job would otherwise carry into the next test."""
    monkeypatch.setattr(claude_plan, "_stopped_by", None)


class FakeAgy:
    def __init__(self, folder: Path):
        self.folder = folder
        self.records_folder = folder / "records"
        self.records_folder.mkdir()
        self.workspace = folder / "workspace"
        self.workspace.mkdir()
        self.work_root = folder / "work"
        self.work_root.mkdir()
        self.sessions = folder / "run" / "agy-sessions.txt"
        self.sessions.parent.mkdir()
        self.program = folder / "fake_agy.py"
        self.program.write_text(FAKE_AGY, encoding="utf-8")
        self.spec = folder / "spec.json"
        self.answers(answered())

    def answers(self, stdout, stderr="", code=0, sleep=0):
        self.spec.write_text(json.dumps({"stdout": stdout, "stderr": stderr, "exit": code, "sleep": sleep}), encoding="utf-8")

    def runner(self, **overrides):
        env = {key: os.environ[key] for key in ("SYSTEMROOT", "PATH") if key in os.environ}
        value = {"command": [sys.executable, str(self.program)], "cwd": str(self.workspace),
                 "env": {**env, "FAKE_SPEC": str(self.spec), "FAKE_RECORDS": str(self.records_folder)}, "sessions": str(self.sessions)}
        value.update(overrides)
        return json.dumps(value)

    def settings(self, **overrides):
        values = dict(ai_provider="agy-plan", agy_plan_model="gemini-3.8-flash-high", agy_plan_effort="medium",
                      agy_plan_runner=self.runner())
        values.update(overrides)
        return SimpleNamespace(**values)

    def records(self):
        return [json.loads(path.read_text(encoding="utf-8")) for path in sorted(self.records_folder.glob("*.json"))]

    def finished(self):
        return len(list(self.records_folder.glob("*.done")))

    def last(self):
        return self.records()[-1]

    def listed(self):
        return self.sessions.read_text(encoding="utf-8").split() if self.sessions.exists() else []


@pytest.fixture
def agy(tmp_path, monkeypatch):
    fake = FakeAgy(tmp_path)
    monkeypatch.setenv("BRIDGECLIP_WORK_ROOT", str(fake.work_root))
    return fake


def payload(**overrides):
    return {"model": "ignored", "max_tokens": 100, "temperature": 0.2, "messages": [
        {"role": "system", "content": "Pick the best clips."},
        {"role": "user", "content": "Here is the transcript."},
    ], "response_format": json_schema_format("answer", SCHEMA), **overrides}


def ask(settings, request=None, timeout=30.0, limit=None):
    return asyncio.run(own_model_chat(settings, request or payload(), timeout=timeout, limit=limit))


def after(argv, flag):
    return argv[argv.index(flag) + 1]


class TestRun:
    def test_a_request_runs_agy_in_print_mode_with_the_chosen_model_and_effort(self, agy):
        ask(agy.settings(agy_plan_model="gemini-4-hydrogen-xhigh", agy_plan_effort="max"))
        argv = agy.last()["argv"]
        assert argv[0] == "-p="
        assert after(argv, "--model") == "gemini-4-hydrogen-xhigh"
        assert after(argv, "--effort") == "max"
        assert after(argv, "--input-format") == "stream-json"
        assert after(argv, "--output-format") == "stream-json"
        # A word in a transcript must never turn into a skill or a slash command.
        assert "--disable-slash-commands" in argv
        assert "--dangerously-skip-permissions" not in argv

    def test_a_run_may_use_no_tools(self, agy):
        ask(agy.settings())
        settings = agy.last()["--settings"]
        assert json.loads(settings["text"]) == {"permissions": {"allow": []}}
        # In the run's own folder inside the work folder, and gone afterwards.
        assert Path(settings["path"]).resolve().parent.parent == agy.work_root.resolve()
        assert not Path(settings["path"]).exists()

    def test_a_runs_settings_and_log_share_one_folder_that_is_removed_after_the_run(self, agy):
        # The log names the Google account, so it never outlives the run (review finding: logs piled up in the shared work root).
        ask(agy.settings())
        record = agy.last()
        log = Path(after(record["argv"], "--log-file"))
        folder = log.parent
        assert folder.name.startswith("agy-run-")
        assert folder.resolve().parent == agy.work_root.resolve()
        assert Path(record["--settings"]["path"]).parent == folder
        assert not folder.exists()
        assert list(agy.work_root.iterdir()) == []

    def test_without_a_job_work_folder_agys_log_is_removed_after_the_run(self, agy, monkeypatch, tmp_path):
        # Review & edit runs have no job work folder; their logs must not pile up in the temp folder.
        monkeypatch.delenv("BRIDGECLIP_WORK_ROOT")
        monkeypatch.setattr(agy_plan.tempfile, "gettempdir", lambda: str(tmp_path / "temp"))
        (tmp_path / "temp").mkdir()
        ask(agy.settings())
        log = Path(after(agy.last()["argv"], "--log-file"))
        assert log.parent.resolve().parent == (tmp_path / "temp").resolve()
        assert not log.parent.exists()

    def test_a_run_starts_in_the_folder_the_app_chose(self, agy):
        ask(agy.settings())
        assert Path(agy.last()["cwd"]).resolve() == agy.workspace.resolve()
        assert list(agy.workspace.iterdir()) == []

    def test_only_the_environment_the_app_chose_reaches_agy(self, agy, monkeypatch):
        # A Gemini key here would move the run off the Google plan, onto paid use.
        monkeypatch.setenv("GEMINI_API_KEY", "gemini-secret")
        monkeypatch.setenv("GOOGLE_API_KEY", "google-secret")
        monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-secret")
        ask(agy.settings())
        assert not {"GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY"} & set(agy.last()["env"])

    def test_the_request_goes_in_on_stdin_as_one_text_message(self, agy):
        ask(agy.settings())
        lines = agy.last()["stdin"].strip().split("\n")
        assert len(lines) == 1
        message = json.loads(lines[0])
        assert message["event"] == "user"
        assert message["message"]["role"] == "user"
        text = message["message"]["content"]
        # agy print mode takes text only: the instructions and the request travel together, labelled.
        assert isinstance(text, str)
        assert "Pick the best clips." in text and "Here is the transcript." in text
        assert text.index("Pick the best clips.") < text.index("Here is the transcript.")
        assert "Pick the best clips." not in agy.last()["argv"]

    def test_text_parts_of_one_message_stay_in_order(self, agy):
        request = payload(messages=[{"role": "user", "content": [{"type": "text", "text": "First"}, {"type": "text", "text": "Second"}]}],
                          response_format=None)
        ask(agy.settings(), request)
        text = json.loads(agy.last()["stdin"])["message"]["content"]
        assert text.index("First") < text.index("Second")

    def test_a_long_prompt_never_goes_on_the_command_line(self, agy):
        long = "word " * 20000
        ask(agy.settings(), payload(messages=[{"role": "user", "content": long}], response_format=None))
        assert long.strip() in json.loads(agy.last()["stdin"])["message"]["content"]
        assert all(len(part) < 2000 for part in agy.last()["argv"])

    def test_an_image_is_refused_without_a_run(self, agy):
        request = payload(messages=[{"role": "user", "content": [
            {"type": "text", "text": "What is this?"},
            {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,QUJD"}},
        ]}], response_format=None)
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings(), request)
        assert caught.value.reason == "agy_images"
        assert caught.value.retryable is False
        assert agy.records() == []


class TestAnswer:
    def test_a_schema_request_hands_agy_the_schema_in_a_file(self, agy):
        body, _ = ask(agy.settings())
        record = agy.last()
        assert json.loads(record["--json-schema"]["text"]) == SCHEMA
        assert Path(record["--json-schema"]["path"]).resolve().parent.parent == agy.work_root.resolve()
        assert not Path(record["--json-schema"]["path"]).exists()
        assert json.loads(body["choices"][0]["message"]["content"]) == {"answer": "yes"}

    def test_a_schema_agy_would_refuse_is_left_out(self, agy):
        # agy accepts only a schema whose root is an object.
        request = payload(response_format={"type": "json_schema", "json_schema": {"name": "x", "schema": {"type": "array", "items": {}}}})
        ask(agy.settings(), request)
        assert "--json-schema" not in agy.last()["argv"]

    def test_a_request_without_a_schema_returns_the_text(self, agy):
        agy.answers(answered("Plain words."))
        body, _ = ask(agy.settings(), payload(response_format=None))
        assert "--json-schema" not in agy.last()["argv"]
        assert body["choices"][0]["message"]["content"] == "Plain words."

    def test_tokens_are_counted_and_no_price_is_claimed(self, agy):
        body, usage = ask(agy.settings())
        assert body["usage"]["prompt_tokens"] == 14571
        assert body["usage"]["completion_tokens"] == 12
        assert body["model"] == "gemini-3.8-flash-high"
        assert usage["cost"] is None

    def test_lines_that_are_not_json_are_skipped(self, agy):
        agy.answers([init(), "warning: something", *answered()[1:]])
        assert json.loads(ask(agy.settings())[0]["choices"][0]["message"]["content"]) == {"answer": "yes"}

    @pytest.mark.parametrize("character", [" ", " ", "\x85"])
    def test_a_line_separator_inside_an_answer_does_not_lose_it(self, agy, character):
        agy.answers(answered(f'{{"answer":"a{character}b"}}'))
        assert json.loads(ask(agy.settings())[0]["choices"][0]["message"]["content"]) == {"answer": f"a{character}b"}

    def test_an_empty_answer_can_be_retried(self, agy):
        agy.answers(answered(""))
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings())
        assert caught.value.reason == "invalid_response"
        assert caught.value.retryable is True

    def test_a_cut_off_answer_is_not_taken_as_complete(self, agy):
        agy.answers(answered('{"answer":"ye', finished_reason="error"))
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings())
        assert caught.value.retryable is True

    def test_an_answer_cut_off_by_agys_time_limit_is_not_sent_again(self, agy):
        # Retrying would repeat the whole long request (review finding).
        agy.answers(answered('{"answer":"ye', finished_reason="print_timeout"))
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings())
        assert caught.value.reason == "agy_timeout"
        assert caught.value.retryable is False


class TestFailures:
    @pytest.mark.parametrize("stdout, stderr, reason, retryable", [
        (failed("You have exhausted your capacity on this model. Your quota will reset after 4h53m24s."), "", "agy_limit", False),
        (failed("model request failed"), 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429,"retryable":true}\n', "agy_limit", False),
        (failed("Request had invalid authentication credentials. Expected OAuth 2 access token"), "", "agy_auth", False),
        (failed("model request failed"), 'AGY_ERROR: {"status":"UNAUTHENTICATED","code":401}\n', "agy_auth", False),
        (failed('unknown model "gemini-9"'), "", "agy_model", False),
        (failed("Internal error encountered."), 'AGY_ERROR: {"status":"INTERNAL","code":500,"retryable":true}\n', "unavailable", True),
        # Offline: the error names Google's sign-in host, but agy is not signed out (review finding).
        (failed('Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host'), "", "unavailable", True),
        (failed("credential refresh failed: connection reset"), "", "unavailable", True),
        ([init()], "", "unavailable", True),
    ])
    def test_a_failed_run_becomes_a_plain_app_error(self, agy, stdout, stderr, reason, retryable):
        agy.answers(stdout, stderr=stderr, code=1)
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings())
        assert caught.value.reason == reason
        assert caught.value.retryable is retryable
        assert str(caught.value) == AI_PROVIDER_ERRORS[reason]

    def test_agys_own_words_are_kept_for_logs_only(self, agy):
        agy.answers(failed("Internal error encountered: secret transcript words"), code=1)
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings())
        assert "secret" not in str(caught.value)
        assert "secret" in caught.value.detail

    def test_a_run_that_reports_an_error_and_exits_zero_still_fails(self, agy):
        agy.answers(failed("Internal error encountered."), code=0)
        with pytest.raises(AiClientError):
            ask(agy.settings())

    def test_a_program_that_cannot_be_started_is_reported_as_not_installed(self, agy, tmp_path):
        missing = agy.settings(agy_plan_runner=agy.runner(command=[str(tmp_path / "no-such-agy.exe")]))
        with pytest.raises(AiClientError) as caught:
            ask(missing)
        assert caught.value.reason == "agy_not_installed"
        assert caught.value.retryable is False

    @pytest.mark.parametrize("runner", [None, "", "not json", "[]", '{"command": []}', '{"command": ["agy"], "cwd": "x"}',
                                        '{"command": "agy", "cwd": "x", "env": {}}', '{"command": ["agy"], "env": {}, "cwd": ""}'])
    def test_missing_launch_details_never_fall_back_to_the_engines_environment(self, agy, runner):
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings(agy_plan_runner=runner))
        assert caught.value.reason == "agy_not_installed"
        assert agy.records() == []

    def test_a_run_that_takes_too_long_is_stopped(self, agy):
        agy.answers(answered(), sleep=20)
        started = time.monotonic()
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings(), limit=1.0)
        assert caught.value.reason == "agy_timeout"
        assert time.monotonic() - started < 10
        time.sleep(0.5)
        assert agy.finished() == 0

    def test_cancelling_a_request_stops_the_run(self, agy):
        agy.answers(answered(), sleep=3)

        async def scenario():
            task = asyncio.create_task(own_model_chat(agy.settings(), payload(), timeout=30))
            await asyncio.sleep(1.2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            await asyncio.sleep(3)

        asyncio.run(scenario())
        assert agy.finished() == 0


class TestStoppingTheJob:
    @pytest.mark.parametrize("stdout, reason", [
        (failed("You have exhausted your capacity on this model."), "agy_limit"),
        (failed("Request had invalid authentication credentials."), "agy_auth"),
        (failed('unknown model "gemini-9"'), "agy_model"),
    ])
    def test_after_a_fatal_failure_no_more_runs_start(self, agy, stdout, reason):
        agy.answers(stdout, code=1)
        with pytest.raises(AiClientError):
            ask(agy.settings())
        started = len(agy.records())
        agy.answers(answered())
        with pytest.raises(AiClientError) as caught:
            ask(agy.settings())
        assert caught.value.reason == reason
        assert len(agy.records()) == started

    def test_a_step_that_swallowed_the_failure_cannot_hide_it(self, agy):
        agy.answers(failed("You have exhausted your capacity on this model."), code=1)
        with pytest.raises(AiClientError):
            ask(agy.settings())
        # The pipeline's own check, the same one that guards the Claude plan.
        with pytest.raises(AiClientError) as caught:
            claude_plan.raise_if_stopped()
        assert caught.value.reason == "agy_limit"

    def test_a_program_that_cannot_be_started_stops_the_job(self, agy, tmp_path):
        with pytest.raises(AiClientError):
            ask(agy.settings(agy_plan_runner=agy.runner(command=[str(tmp_path / "no-such-agy.exe")])))
        with pytest.raises(AiClientError) as caught:
            claude_plan.raise_if_stopped()
        assert caught.value.reason == "agy_not_installed"

    def test_a_passing_failure_does_not_stop_the_job(self, agy):
        agy.answers(failed("Internal error encountered."), code=1)
        with pytest.raises(AiClientError):
            ask(agy.settings())
        claude_plan.raise_if_stopped()
        agy.answers(answered())
        assert ask(agy.settings())[0]["choices"]

    def test_a_timeout_does_not_stop_the_job_by_itself(self, agy):
        agy.answers(answered(), sleep=20)
        with pytest.raises(AiClientError):
            ask(agy.settings(), limit=1.0)
        claude_plan.raise_if_stopped()

    @pytest.mark.parametrize("reason", ["agy_auth", "agy_limit", "agy_model", "agy_timeout", "agy_not_installed"])
    def test_framing_stops_asking_when_the_plan_cannot_answer(self, reason):
        from clip_engine.services.layout_analyzer import VISION_FATAL_REASONS

        assert reason in VISION_FATAL_REASONS

    @pytest.mark.parametrize("reason", ["agy_auth", "agy_limit", "agy_model", "agy_not_installed"])
    def test_chat_checks_stop_when_the_plan_cannot_answer(self, reason):
        from clip_engine.services.chat_signals import fails_every_request

        assert fails_every_request(agy_plan._error(reason)) is True

    @pytest.mark.skipif(sys.platform != "win32", reason="job objects are a Windows feature")
    def test_a_crashed_engine_takes_its_run_with_it(self, agy):
        agy.answers(answered(), sleep=4)
        program = agy.folder / "crashing_engine.py"
        program.write_text(CRASHING_ENGINE, encoding="utf-8")
        env = {**os.environ, "PYTHONPATH": str(Path(agy_plan.__file__).parents[2]), "AGY_RUNNER": agy.settings().agy_plan_runner}
        finished = subprocess.run([sys.executable, str(program)], env=env, capture_output=True, timeout=30)
        assert finished.returncode == 7, finished.stderr.decode(errors="replace")[-500:]
        time.sleep(5)
        assert agy.finished() == 0


CRASHING_ENGINE = r'''
import asyncio, os
from types import SimpleNamespace
from clip_engine.services.ai_client import own_model_chat

settings = SimpleNamespace(ai_provider="agy-plan", agy_plan_model="gemini-3.8-flash-high", agy_plan_effort="low",
                           agy_plan_runner=os.environ["AGY_RUNNER"])

async def main():
    request = asyncio.create_task(own_model_chat(settings, {"model": "x", "messages": [{"role": "user", "content": "Hello"}]}, timeout=30))
    await asyncio.sleep(1.5)
    os._exit(7)

asyncio.run(main())
'''


class TestSessionList:
    def test_every_run_lists_its_conversation_in_the_job_folder(self, agy):
        agy.answers(answered(conversation="11111111-1111-4111-8111-111111111111"))
        ask(agy.settings())
        agy.answers(answered(conversation="22222222-2222-4222-8222-222222222222"))
        ask(agy.settings())
        assert agy.listed() == ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]

    def test_a_conversation_is_listed_as_soon_as_agy_names_it_so_a_stopped_run_is_listed_too(self, agy):
        agy.answers(answered(), sleep=3)

        async def scenario():
            task = asyncio.create_task(own_model_chat(agy.settings(), payload(), timeout=30))
            await asyncio.sleep(1.2)
            listed_while_running = agy.listed()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            return listed_while_running

        assert asyncio.run(scenario()) == [CONVERSATION]
        assert agy.listed() == [CONVERSATION]

    def test_a_failed_run_is_listed_too(self, agy):
        agy.answers(failed("Internal error encountered."), code=1)
        with pytest.raises(AiClientError):
            ask(agy.settings())
        assert agy.listed() == [CONVERSATION]

    def test_only_a_well_formed_id_is_listed(self, agy):
        agy.answers([init("../../evil"), *answered()[1:]])
        ask(agy.settings())
        assert agy.listed() == []

    def test_a_list_that_cannot_be_written_does_not_stop_the_job(self, agy, tmp_path):
        blocked = tmp_path / "a-file"
        blocked.write_text("x")
        settings = agy.settings(agy_plan_runner=agy.runner(sessions=str(blocked / "agy-sessions.txt")))
        assert ask(settings)[0]["choices"]


class TestProvider:
    def test_it_is_a_provider_like_the_others(self, agy):
        settings = agy.settings(agy_plan_model="gemini-3.8-flash-low")
        assert provider_of(settings) == "agy-plan"
        assert active_model(settings) == "gemini-3.8-flash-low"
        assert has_credentials(settings) is True
        assert has_credentials(agy.settings(agy_plan_runner=None)) is False

    def test_it_never_reads_images(self, agy):
        assert supports_images(agy.settings()) is False

    def test_it_waits_as_long_as_a_slow_model_needs_within_a_callers_limit(self, agy):
        settings = agy.settings()
        assert request_timeout(settings, 600.0) == ai_client.DEFAULT_CLAUDE_PLAN_TIMEOUT_SECONDS
        assert request_timeout(settings, 600.0, limit=60.0) == 60.0

    def test_the_client_needs_no_network_and_no_key(self, agy):
        client = get_ai_client(agy.settings(), timeout=30)
        assert isinstance(client._transport, agy_plan.AgyPlanTransport)
        assert "authorization" not in client.headers
        asyncio.run(client.aclose())

    def test_settings_read_it_from_the_environment(self, monkeypatch):
        monkeypatch.setenv("AI_PROVIDER", "agy-plan")
        monkeypatch.setenv("AGY_PLAN_MODEL", "gemini-4-hydrogen-high")
        monkeypatch.setenv("AGY_PLAN_EFFORT", "xhigh")
        monkeypatch.setenv("AGY_PLAN_RUNNER", '{"command": ["agy"]}')
        settings = Settings(_env_file=None)
        assert (settings.ai_provider, settings.agy_plan_model, settings.agy_plan_effort) == ("agy-plan", "gemini-4-hydrogen-high", "xhigh")
        assert settings.agy_plan_runner == '{"command": ["agy"]}'

    def test_settings_default_to_long_forms_model_and_medium_effort(self):
        settings = Settings(_env_file=None)
        assert (settings.agy_plan_model, settings.agy_plan_effort) == ("gemini-3.8-flash-high", "medium")

    @pytest.mark.parametrize("field, value", [("agy_plan_model", "--dangerously-skip-permissions"), ("agy_plan_model", "a b"),
                                              ("agy_plan_model", ""), ("agy_plan_effort", "ultra")])
    def test_settings_refuse_a_model_or_effort_that_is_not_one(self, field, value):
        with pytest.raises(ValueError):
            Settings(_env_file=None, **{field: value})

    def test_web_research_stays_off_as_on_every_provider_but_openrouter(self):
        assert Settings(_env_file=None, ai_provider="agy-plan", source_context_web_research=True).source_context_web_research is False

    def test_at_most_two_runs_go_at_once(self, agy):
        agy.answers(answered(), sleep=0.6)

        async def scenario():
            await asyncio.gather(*(own_model_chat(agy.settings(), payload(), timeout=30) for _ in range(5)))

        asyncio.run(scenario())
        records = agy.records()
        assert len(records) == 5
        starts = sorted(record["started"] for record in records)
        # Five runs of 0.6 s, two at a time, cannot all start within the first run.
        assert starts[2] - starts[0] >= 0.5
        assert agy_plan.MAX_RUNS == 2

    def test_a_planner_request_runs_through_the_same_path(self, agy):
        from clip_engine.services.intelligence_planner import IntelligencePlannerService

        settings = Settings(_env_file=None, ai_provider="agy-plan", agy_plan_model="gemini-3.8-flash-high", agy_plan_effort="high",
                            agy_plan_runner=agy.runner())
        agy.answers(answered('{"segments": []}'))
        planner = IntelligencePlannerService()
        planner.settings = settings

        async def scenario():
            try:
                return await planner._call_openrouter("ignored", [{"role": "system", "content": "Plan."},
                                                                  {"role": "user", "content": "Transcript."}])
            finally:
                await planner.close()

        body, usage = asyncio.run(scenario())
        assert json.loads(body["choices"][0]["message"]["content"]) == {"segments": []}
        assert usage["cost"] is None
        record = agy.last()
        assert after(record["argv"], "--model") == "gemini-3.8-flash-high"
        assert "Plan." in json.loads(record["stdin"])["message"]["content"]
        assert isinstance(json.loads(record["--json-schema"]["text"]), dict)

    def test_a_silent_video_says_the_google_plan_cannot_read_images(self, agy):
        from clip_engine.error_policy import safe_failure_code, safe_processing_error
        from clip_engine.services.intelligence_planner import IntelligencePlannerService
        from clip_engine.services.transcription_service import TranscriptionResult

        planner = IntelligencePlannerService()
        planner.settings = Settings(_env_file=None, ai_provider="agy-plan", agy_plan_runner=agy.runner())
        with pytest.raises(AiClientError) as failure:
            asyncio.run(planner.plan_clips(
                transcript_result=TranscriptionResult(segments=[], full_text="", duration_seconds=300),
                video_metadata=SimpleNamespace(duration_seconds=300), max_clips=3, auto_clip_count=False,
                min_duration_seconds=15, max_duration_seconds=60,
                frames=[SimpleNamespace(timestamp_ms=time) for time in (0, 10000, 20000)],
            ))
        assert safe_processing_error(failure.value) == "Your Google plan cannot read images"
        assert safe_failure_code(failure.value) == "planning.ai_agy_images"
        assert agy.records() == []

    def test_a_review_and_edit_run_records_that_the_plan_picked_its_clips(self):
        from clip_engine.services.ai_clipping_pipeline import AIClippingPipeline
        from clip_engine.services.intelligence_planner import ClipPlanResponse, PlanningApiCosts

        pipeline = AIClippingPipeline.__new__(AIClippingPipeline)
        pipeline.settings = SimpleNamespace(ai_provider="agy-plan")
        plan = ClipPlanResponse(segments=[], total_clips=0, target_platform="tiktok",
                                api_costs=PlanningApiCosts(provider="agy-plan", model="gemini-3.8-flash-high"))
        assert "planning" in pipeline._review_costs(plan, 0.0)


class TestReviewFixes:
    def test_two_runs_naming_their_conversations_at_once_lose_no_id(self, tmp_path):
        import threading
        sessions = tmp_path / "agy-sessions.txt"
        runner = {"sessions": str(sessions)}
        ids = [[f"{t:08x}-0000-4000-8000-{i:012x}" for i in range(200)] for t in range(2)]
        threads = [threading.Thread(target=lambda batch=batch: [agy_plan._list_session(runner, one) for one in batch]) for batch in ids]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        assert sorted(sessions.read_text(encoding="utf-8").split()) == sorted(ids[0] + ids[1])

    def test_a_timed_out_run_is_ended_through_the_kill_that_also_ends_what_agy_started(self):
        import subprocess
        import sys
        process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        killed = []

        def kill():
            killed.append(True)
            process.kill()

        _, _, timed_out = agy_plan._drive(process, b"", 0.5, lambda line: None, kill)
        assert timed_out is True
        assert killed == [True]
