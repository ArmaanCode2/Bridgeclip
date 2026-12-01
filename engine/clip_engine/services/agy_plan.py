"""
The Antigravity CLI (``agy``) as an AI provider: requests answered by the person's own Google plan.

It works like the Claude plan (``claude_plan``): ``ai_client.get_ai_client`` gives callers an httpx
client whose transport starts one hidden ``agy`` run per request instead of opening a connection.

Each run (agy 1.5.20, checked with real runs on 2026-11-30):
- is print mode reading one stream-json message from stdin (``-p= --input-format stream-json
  --output-format stream-json``), so a long transcript never goes on a Windows command line;
- takes text only: agy refuses image blocks in print mode, so a request with a picture fails here
  without a run (``supports_images`` is False for this provider, so callers don't send any);
- may use no tools (a per-run ``--settings`` file with an empty allow list) and expands no skills or
  slash commands, starts in the empty folder and with the allowlisted environment the main process
  chose (src/main/agy-plan/runner.ts), never this process's environment: a GEMINI_API_KEY there
  would move the run off the plan onto paid use.

agy names a run's conversation in its first event. It is added to the job's list at once, before
the answer, so a run that is stopped or crashes is listed too, and deleting the job removes it
(src/main/agy-plan/sessions.ts). agy's log goes to the job's work folder, deleted with the job's work.

A failure every later request would hit (signed out, a limit, a model the plan can't use, agy
missing) stops the job through the same per-job record as the Claude plan, so the pipeline's
``claude_plan.raise_if_stopped`` checks cover both plans.
"""

import asyncio
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid
import weakref
from typing import Any, Callable, Optional

import httpx

from clip_engine.error_policy import AI_PROVIDER_ERRORS
from clip_engine.services.ai_client import AiClientError, _schema_of
from clip_engine.services.claude_plan import _release, _stop_job, _tie_to_engine, raise_if_stopped

logger = logging.getLogger(__name__)

# Most agy runs at once for one job, as for the Claude plan.
MAX_RUNS = 2
# How long to wait for a killed run's output, in case something it started holds the pipes.
_KILLED_RUN_SECONDS = 5

_CONVERSATION_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
# Sent before every request: agy is an agent, and a run here must only read the text and answer.
_PREFACE = ("Answer from this message alone. Do not use tools, read files or search the web. "
            "Reply with the answer only.")

# agy's structured AGY_ERROR line on stderr names the failure by its canonical status or HTTP code.
# These stop the job; any other structured failure is a passing one and is retried.
_STATUS_REASONS = {"RESOURCE_EXHAUSTED": "agy_limit", "UNAUTHENTICATED": "agy_auth"}
_CODE_REASONS = {429: "agy_limit", 401: "agy_auth"}
_MODEL_TROUBLE = re.compile(r"(?:unknown|invalid|unsupported) model|model\b[^.\n]{0,60}\bnot (?:found|supported)", re.IGNORECASE)
# Without a structured line, only exact phrases stop the job: a network error that merely mentions a
# sign-in host (oauth2.googleapis.com) must not read as "not signed in". agy's own words can echo the
# request, so they stay in ``detail``. The first match wins.
_FAILURES = (
    (re.compile(r"resource_exhausted|exhausted your capacity|quota will reset", re.IGNORECASE), "agy_limit"),
    # "Request had invalid authentication credentials" is Google's exact 401 sentence.
    (re.compile(r"\bunauthenticated\b|invalid authentication credentials|\bnot (?:signed|logged) in\b|\bplease (?:sign|log) in\b",
                re.IGNORECASE), "agy_auth"),
    (_MODEL_TROUBLE, "agy_model"),
)
_SCHEMA_TROUBLE = re.compile(r"json.?schema|structured output", re.IGNORECASE)

# Two runs can name their conversations at the same moment; one append must not overwrite the other.
_sessions_lock = threading.Lock()

_slots: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore]" = weakref.WeakKeyDictionary()


def _error(reason: str, detail: str = "") -> AiClientError:
    """One of the fixed failures from error_policy, the only text the person sees."""
    return AiClientError(AI_PROVIDER_ERRORS[reason], reason=reason, detail=detail[:300])


def _retryable(reason: str, detail: str = "") -> AiClientError:
    return AiClientError(AI_PROVIDER_ERRORS[reason], retryable=True, reason=reason, detail=detail[:300])


def _slot() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    if loop not in _slots:
        _slots[loop] = asyncio.Semaphore(MAX_RUNS)
    return _slots[loop]


def _runner(settings: Any) -> dict[str, Any]:
    """How to start agy, as worked out by the main process. Never guessed here."""
    try:
        runner = json.loads(getattr(settings, "agy_plan_runner", None) or "")
    except ValueError:
        runner = None
    if isinstance(runner, dict):
        command, env, cwd = runner.get("command"), runner.get("env"), runner.get("cwd")
        if (isinstance(command, list) and command and all(isinstance(part, str) and part for part in command)
                and isinstance(env, dict) and all(isinstance(value, str) for value in env.values())
                and isinstance(cwd, str) and cwd and isinstance(runner.get("sessions"), (str, type(None)))):
            return runner
    raise _error("agy_not_installed")


def _text(content: Any) -> str:
    """An OpenAI-style message content as text. agy print mode takes no images."""
    if isinstance(content, str):
        return content
    texts: list[str] = []
    for part in content or []:
        kind = part.get("type")
        if kind == "text":
            texts.append(str(part.get("text", "")))
        elif kind == "image_url":
            raise _error("agy_images")
        else:
            raise _error("bad_request", f"Unknown part {kind}")
    return "\n\n".join(texts)


def _prompt(messages: list[dict]) -> str:
    """The whole request as the one text message a run takes, each part labelled."""
    instructions: list[str] = []
    request: list[str] = []
    for message in messages:
        text = _text(message.get("content"))
        role = message.get("role")
        if role == "system":
            instructions.append(text)
        elif role == "assistant":
            request.append(f"[Your earlier reply]\n{text}")
        else:
            request.append(text)
    sections = [_PREFACE]
    if instructions:
        sections.append("INSTRUCTIONS\n" + "\n\n".join(instructions))
    sections.append("REQUEST\n" + "\n\n".join(request))
    return "\n\n".join(sections)


def _list_session(runner: dict[str, Any], conversation_id: str) -> None:
    """Adds a run's conversation to the job's list as soon as agy names it."""
    path = runner.get("sessions")
    if not path or not _CONVERSATION_ID.match(conversation_id):
        return
    try:
        with _sessions_lock, open(path, "a", encoding="utf-8") as file:
            file.write(conversation_id + "\n")
    except OSError:
        logger.warning("Could not list an agy conversation in the job folder")


def _work_folder() -> str:
    return os.environ.get("BRIDGECLIP_WORK_ROOT") or tempfile.gettempdir()


def _arguments(settings: Any, settings_file: str, log_file: str, schema_file: Optional[str]) -> list[str]:
    arguments = [
        # "-p=" reads the prompt from stdin; a bare "-p" would take the next flag as the prompt.
        "-p=",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        # No --effort: the model id carries its thinking level, and agy refuses one that disagrees
        # ("--model gemini-4-hydrogen-xhigh conflicts with --effort=low").
        "--model", str(settings.agy_plan_model),
        "--disable-slash-commands",
        "--settings", settings_file,
        "--log-file", log_file,
    ]
    if schema_file is not None:
        arguments += ["--json-schema", schema_file]
    return arguments


def _drive(process: subprocess.Popen, stdin: bytes, timeout: float, on_line: Callable[[str], None],
           kill: Callable[[], None]) -> tuple[str, str, bool]:
    """(stdout, stderr, timed out) of one run, reading stdout line by line as it comes."""
    timed_out = threading.Event()
    stderr: list[bytes] = []

    def stop() -> None:
        timed_out.set()
        kill()

    def write() -> None:
        try:
            process.stdin.write(stdin)
            process.stdin.close()
        except OSError:
            pass

    def read_errors() -> None:
        stderr.append(process.stderr.read())

    timer = threading.Timer(timeout, stop)
    timer.daemon = True
    writer = threading.Thread(target=write, daemon=True)
    reader = threading.Thread(target=read_errors, daemon=True)
    timer.start()
    writer.start()
    reader.start()
    lines: list[str] = []
    try:
        # Only "\n" ends a line: str.splitlines would also split an answer on the separators JSON leaves unescaped.
        for raw in process.stdout:
            line = raw.decode("utf-8", "replace")
            lines.append(line)
            on_line(line)
        process.wait()
    finally:
        timer.cancel()
    reader.join(_KILLED_RUN_SECONDS)
    writer.join(_KILLED_RUN_SECONDS)
    return "".join(lines), b"".join(stderr).decode("utf-8", "replace"), timed_out.is_set()


async def _run(command: list[str], stdin: bytes, runner: dict[str, Any], timeout: float) -> tuple[str, str]:
    """(stdout, stderr) of one run. A cancelled request stops its run."""
    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    try:
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   cwd=runner["cwd"], env=runner["env"], creationflags=flags)
    except OSError as error:
        raise _error("agy_not_installed", type(error).__name__) from None
    job = _tie_to_engine(process)
    released = threading.Lock()
    closed = [False]

    def release() -> None:
        # Once only: the job object is a raw handle, and closing it again could close another one.
        with released:
            if not closed[0]:
                closed[0] = True
                _release(job)

    def kill() -> None:
        process.kill()
        # Closing the job object also ends whatever agy started, so nothing left holds its output pipe open.
        release()

    listed: set[str] = set()

    def on_line(line: str) -> None:
        try:
            event = json.loads(line)
        except ValueError:
            return
        if isinstance(event, dict) and event.get("event") == "init":
            conversation = event.get("conversation_id")
            if isinstance(conversation, str) and conversation not in listed:
                listed.add(conversation)
                _list_session(runner, conversation)

    try:
        stdout, stderr, timed_out = await asyncio.to_thread(_drive, process, stdin, timeout, on_line, kill)
    except asyncio.CancelledError:
        kill()
        raise
    finally:
        release()
    if timed_out:
        raise _error("agy_timeout")
    return stdout, stderr


def _events(stdout: str) -> list[dict[str, Any]]:
    events = []
    for line in stdout.split("\n"):
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            events.append(event)
    return events


def _scalars(value: Any):
    """Every string and number in a decoded JSON value."""
    if isinstance(value, dict):
        for item in value.values():
            yield from _scalars(item)
    elif isinstance(value, list):
        for item in value:
            yield from _scalars(item)
    elif isinstance(value, (str, int)) and not isinstance(value, bool):
        yield value


def _structured(stderr: str) -> Optional[dict[str, Any]]:
    """The JSON of agy's `AGY_ERROR: {...}` line, if it printed one."""
    for line in stderr.splitlines():
        marker = line.find("AGY_ERROR:")
        if marker == -1:
            continue
        try:
            data = json.loads(line[marker + len("AGY_ERROR:"):])
        except ValueError:
            continue
        if isinstance(data, dict):
            return data
    return None


def _failure(result: Optional[dict[str, Any]], stderr: str) -> AiClientError:
    text = " ".join(part for part in (str((result or {}).get("error") or ""), stderr) if part)
    # Cut off by agy's own time limit: sending the same long request again would only repeat it.
    if (result or {}).get("finished_reason") == "print_timeout":
        return _error("agy_timeout", text)
    structured = _structured(stderr)
    if structured is not None:
        values = list(_scalars(structured))
        for value in values:
            if isinstance(value, str) and value.upper() in _STATUS_REASONS:
                return _error(_STATUS_REASONS[value.upper()], text)
        for value in values:
            if isinstance(value, int) and value in _CODE_REASONS:
                return _error(_CODE_REASONS[value], text)
        if _MODEL_TROUBLE.search(text):
            return _error("agy_model", text)
        return _retryable("unavailable", text)
    for words, reason in _FAILURES:
        if words.search(text):
            return _error(reason, text)
    if _SCHEMA_TROUBLE.search(text):
        return _retryable("invalid_response", text)
    return _retryable("unavailable", text)


def _answer(result: dict[str, Any], model: str) -> dict[str, Any]:
    """A successful run as an OpenAI-style reply. It carries no price: the plan pays."""
    content = result.get("response")
    if not isinstance(content, str) or not content.strip():
        raise _retryable("invalid_response")
    usage = result.get("usage") or {}
    prompt = int(usage.get("input_tokens") or 0)
    completion = int(usage.get("output_tokens") or 0)
    return {
        "model": model,
        "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": content}}],
        "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion},
    }


async def _ask(settings: Any, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
    runner = _runner(settings)
    stdin = json.dumps({"event": "user", "message": {"role": "user", "content": _prompt(payload.get("messages") or [])}}).encode() + b"\n"
    schema = _schema_of(payload)
    # One folder per run for its settings, schema and log (the log names the Google account). It is
    # removed when the run ends; one a forced stop leaves in the work root goes at the next start.
    folder = tempfile.mkdtemp(prefix="agy-run-", dir=_work_folder())
    settings_file = os.path.join(folder, "settings.json")
    with open(settings_file, "w", encoding="utf-8") as file:
        file.write(json.dumps({"permissions": {"allow": []}}))
    schema_file = None
    # agy refuses a schema whose root is not an object, so such a schema is left to the prompt alone.
    if isinstance(schema, dict) and schema.get("type") == "object":
        schema_file = os.path.join(folder, "schema.json")
        with open(schema_file, "w", encoding="utf-8") as file:
            file.write(json.dumps(schema))
    try:
        command = [*runner["command"], *_arguments(settings, settings_file, os.path.join(folder, "agy.log"), schema_file)]
        stdout, stderr = await _run(command, stdin, runner, timeout)
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    events = _events(stdout)
    result = next((event.get("result") for event in reversed(events) if event.get("event") == "result"), None)
    result = result if isinstance(result, dict) else None
    if result is None or str(result.get("status", "")).upper() != "SUCCESS" or result.get("finished_reason"):
        raise _failure(result, stderr)
    return _answer(result, str(settings.agy_plan_model))


class AgyPlanTransport(httpx.AsyncBaseTransport):
    """Answers chat-completion requests with agy instead of a connection."""

    def __init__(self, settings: Any, timeout: float):
        self.settings = settings
        self.timeout = timeout

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        payload = json.loads(await request.aread())
        async with _slot():
            raise_if_stopped()
            try:
                body = await _ask(self.settings, payload, self.timeout)
            except AiClientError as error:
                _stop_job(error.reason)
                raise
        return httpx.Response(200, headers={"content-type": "application/json"}, stream=httpx.ByteStream(json.dumps(body).encode()))
