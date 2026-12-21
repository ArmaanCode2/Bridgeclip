"""Gemini Decision: the review after the AI review (coherence_review.CoherenceReviewer.judge), or the only one
(CoherenceReviewer.decide_alone, Jev off). The person picks gemini-decision-1, gemini-decision-2, or both
(FallbackDecision: Decision 2, then Decision 1 when its day is used, then no Gemini review).

Google's Decisions API (https://aistudio.google.com/docs/decisions-api, read 2026-12-13; Beta) answers the
same kinds of question as Jev (yes/no, choice, score) with calibrated probabilities, through the Gemini key.
Only a clip the AI review passed is sent, with all its checks in one request: Google bills the shared input
once, and tokens per minute are the person's tightest limit.

Failures every clip would meet (the day's requests used, a refused key, no access to the model, no credit)
stop the job with GeminiDecisionError. Anything else rejects only that clip; a clip is never passed unchecked.
"""
import asyncio
import copy
import hashlib
import json
import logging

import httpx

from clip_engine.services.gemini_limits import DailyLimitReached, GeminiPacer, UsageLedger
from clip_engine.services.run_diagnostics import model_request
from clip_engine.services.jev_service import validate_answers

MODEL = "gemini-decision-1"
# Google's two Decision models (https://aistudio.google.com/docs/decisions-api, read 2026-12-19): the same request and
# answers; Decision 2's yes/no answers use the whole 0-1 range (jev_service.validate_answers accepts 0 and 1).
MODELS = ("gemini-decision-1", "gemini-decision-2")
# "both": Decision 2 first, then Decision 1 (FallbackDecision).
BOTH = "both"
# Each model's sends are counted on their own in the shared usage file, against the same per-model limits. Decision 1
# keeps "decision", the key every earlier line was written with, so today's count carries on.
LEDGER_KEYS = {"gemini-decision-1": "decision", "gemini-decision-2": "decision-2"}
logger = logging.getLogger(__name__)
DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions"
# As Jev's: a request that would not fit is not sent, and the clip is not passed.
MAX_REQUEST_BYTES = 64_000
MAX_RESPONSE_BYTES = 256_000
TIMEOUT_SECONDS = 60.0
# Waits after a busy reply (429 per minute, 408, 5xx) or a dropped connection, before the clip is given up.
RETRY_WAITS = (10.0, 30.0, 60.0)
# Unreadable answers before any usable one: Google's answer format has changed, and every clip would be
# rejected, so the job stops and says so. A refused request (400) isn't counted: Google refuses unsafe input so.
UNUSABLE_BEFORE_STOP = 3
# Clips in a row Google didn't answer for, each after all its retries: the job stops (the transcript is kept for
# Continue from transcript) rather than wait out every clip's retries and drop them all.
UNAVAILABLE_BEFORE_STOP = 3
_sleep = asyncio.sleep  # Indirection so tests skip real waits.


class GeminiDecisionError(Exception):
    """Stops the job: every clip would fail the same way. reason is daily_limit, auth, model_not_found, quota, unusable or unavailable."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason
        # The clip editor shows its own fixed text for this (manual_editor.EDITOR_ERROR_CODES).
        self.editor_code = "gemini_decision"


def google_questions(questions: dict) -> dict:
    """Jev's question objects in Google's shape: yes/no criteria are true_description and false_description."""
    converted = {}
    for key, question in questions.items():
        item = {"type": question["type"], "instructions": question["instructions"]}
        criteria = question.get("criteria")
        if question["type"] == "noul":
            if isinstance(criteria, dict):
                item["criteria"] = {"true_description": criteria.get("true", ""), "false_description": criteria.get("false", "")}
        else:
            item["criteria"] = criteria
        converted[key] = item
    return converted


class GeminiDecisionService:
    def __init__(self, api_key: str, *, model=MODEL, rpm=0, tpm=0, rpd=0, usage_log: str = "", transport=None, timeout=TIMEOUT_SECONDS):
        self._api_key = api_key or ""
        self.model = model if model in MODELS else MODEL
        self._transport = transport
        self._semaphore = asyncio.Semaphore(2)
        self._cache: dict = {}
        self.timeout = timeout
        self.pacer = GeminiPacer(LEDGER_KEYS[self.model], rpm, tpm, rpd, UsageLedger(usage_log))
        self.requests = 0
        self.input_tokens = 0
        self.usable = 0
        self.unusable = 0
        self.outages = 0

    @property
    def enabled(self) -> bool:
        return bool(self._api_key)

    async def _post(self, encoded: bytes):
        """One HTTP attempt: (status, parsed body or None). 0 is a connection that failed."""
        try:
            async with httpx.AsyncClient(transport=self._transport or httpx.AsyncHTTPTransport(), timeout=self.timeout,
                                         follow_redirects=False) as client:
                async with client.stream("POST", DECISIONS_URL, content=encoded,
                                         headers={"x-goog-api-key": self._api_key, "Content-Type": "application/json",
                                                  "Accept-Encoding": "identity"}) as response:
                    if response.headers.get("content-encoding", "identity").lower() != "identity":
                        return response.status_code, None
                    raw = bytearray()
                    async for chunk in response.aiter_raw():
                        if len(raw) + len(chunk) > MAX_RESPONSE_BYTES:
                            return response.status_code, None
                        raw.extend(chunk)
                    try:
                        return response.status_code, json.loads(raw)
                    except (ValueError, RecursionError):
                        return response.status_code, None
        except httpx.HTTPError:
            return 0, None

    async def evaluate(self, state, questions: dict) -> dict:
        # Source metadata and web research are untrusted: like Jev, the decision reads transcript evidence only.
        if isinstance(state, dict) and "source_context" in state:
            state = {k: v for k, v in state.items() if k != "source_context"}
        body = {"model": self.model, "input": json.dumps(state, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
                "questions": google_questions(questions)}
        encoded = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        cache_id = hashlib.sha256(encoded).hexdigest()
        record = {"status": "unavailable", "model": self.model, "judge": "gemini_decision", "cache_id": cache_id, "cache_hit": False,
                  "attempts": 0, "input_tokens": None, "answers": {}, "questions": questions}
        if not self.enabled:
            return {**record, "status": "disabled"}
        if len(encoded) > MAX_REQUEST_BYTES:
            return {**record, "status": "evidence_limit"}
        async with self._semaphore:
            if cache_id in self._cache:
                return {**copy.deepcopy(self._cache[cache_id]), "cache_hit": True, "attempts": 0, "input_tokens": 0}
            # About 3 bytes a token for JSON text; Google's own count corrects it after each reply.
            estimate = len(encoded) // 3 + 50
            for attempt, wait in enumerate((*RETRY_WAITS, None)):
                try:
                    sent = await self.pacer.acquire(estimate)
                except DailyLimitReached:
                    raise GeminiDecisionError("daily_limit") from None
                self.requests += 1
                record["attempts"] = attempt + 1
                # Each send is listed in the run's models (the Job Breakdown), as Jev's are.
                with model_request(self.model) as call:
                    status, reply = await self._post(encoded)
                    usable = status == 200 and isinstance(reply, dict)
                    sent_tokens = (reply.get("usage") or {}).get("total_input_tokens") if usable and isinstance(reply.get("usage"), dict) else None
                    call.update(success=usable, input_tokens=sent_tokens if type(sent_tokens) is int else None, output_tokens=0)
                if status == 200 and isinstance(reply, dict):
                    usage = reply.get("usage") if isinstance(reply.get("usage"), dict) else {}
                    tokens = usage.get("total_input_tokens")
                    await self.pacer.correct(sent, estimate, tokens)
                    if type(tokens) is int:
                        self.input_tokens += tokens
                    feedback = reply.get("prompt_feedback")
                    if isinstance(feedback, dict) and feedback.get("block_reason"):
                        result = {**record, "status": "blocked", "input_tokens": tokens}
                    else:
                        try:
                            result = {**record, "status": "success", "answers": validate_answers(reply.get("answers"), questions), "input_tokens": tokens}
                        except ValueError:
                            result = {**record, "status": "invalid_response", "input_tokens": tokens}
                    self._note(result["status"])
                    self._cache[cache_id] = result
                    return copy.deepcopy(result)
                if status == 200:
                    result = {**record, "status": "invalid_response"}
                    self._note(result["status"])
                    # Keep transient transport/proxy failures (reply is None) uncached so a retry can succeed.
                    if reply is not None:
                        self._cache[cache_id] = result
                    return copy.deepcopy(result)
                error = reply.get("error") if isinstance(reply, dict) else None
                code = error.get("code") if isinstance(error, dict) else None
                if status in (401, 403):
                    raise GeminiDecisionError("auth")
                if status == 404 or code == "model_not_found":
                    raise GeminiDecisionError("model_not_found")
                if code == "quota_exceeded":
                    raise GeminiDecisionError("daily_limit")
                if status == 402 or code == "payment_required":
                    raise GeminiDecisionError("quota")
                transient = status in (0, 408, 429) or status >= 500
                if not transient or wait is None:
                    result = {**record, "status": "rejected" if status == 400 else "unavailable"}
                    self._note(result["status"])
                    return result
                await _sleep(wait)
        return record

    def _note(self, status: str) -> None:
        if status == "unavailable":
            self.outages += 1
            if self.outages >= UNAVAILABLE_BEFORE_STOP:
                raise GeminiDecisionError("unavailable")
        else:
            self.outages = 0
        if status == "success":
            self.usable += 1
        elif status == "invalid_response":
            self.unusable += 1
            if not self.usable and self.unusable >= UNUSABLE_BEFORE_STOP:
                raise GeminiDecisionError("unusable")


class MissingKeyDecision:
    """Turned on without a Gemini key (main and the bridge refuse such a job; the clip editor checks here):
    a clip that needs the final review stops the run, never passes unchecked."""

    enabled = True

    async def evaluate(self, state, questions):
        raise GeminiDecisionError("auth")


# A model whose day is used moves the clip on to the next one. A key that can't use a model moves it on too, except
# from the last: then no Gemini Decision model can review, which isn't a limit, so the job stops.
FALLBACK_REASONS = {"daily_limit"}
FALLBACK_REASONS_BEFORE_LAST = {"daily_limit", "model_not_found"}


def limits_used_record() -> dict:
    """What a clip gets when every chosen model's day is used: nothing was asked or answered, and the callers make it
    without Gemini's review."""
    return {"status": "limits_used", "model": BOTH, "judge": "gemini_decision", "cache_id": "", "cache_hit": False,
            "attempts": 0, "input_tokens": None, "answers": {}, "questions": {}}


class FallbackDecision:
    """Both: Decision 2 reviews each clip. Once its day is used (the person's own daily limit, or Google's quota_exceeded)
    or the key can't use it, Decision 1 reviews that clip and the rest. Once Decision 1's day is used too, and Decision 2's
    was, every later clip gets limits_used_record and goes ahead without Gemini's review: decide_alone keeps it as planned,
    judge keeps Jev's verdict. If Decision 2 stopped for any other reason, Decision 1's used day stops the job as it would
    with Decision 1 alone. A model is never asked again in the run once it moved on. Everything else that stops one model
    stops the job as with one model: a refused key, billing or credit used up, unusable answers (each model's own count),
    Google not answering for clips in a row (counted across the switch, so three in a row still stop it)."""

    enabled = True

    def __init__(self, services):
        self.services = list(services)  # In order: Decision 2, then Decision 1.
        self.current = 0
        self.moved_on = []  # (model, reason), in order: why each model stopped reviewing.

    @property
    def exhausted(self) -> bool:
        return self.current >= len(self.services)

    @property
    def model(self) -> str:
        return BOTH if self.exhausted else self.services[self.current].model

    async def evaluate(self, state, questions: dict) -> dict:
        while not self.exhausted:
            index = self.current
            service = self.services[index]
            try:
                return await service.evaluate(state, questions)
            except GeminiDecisionError as error:
                last = index == len(self.services) - 1
                if error.reason not in (FALLBACK_REASONS if last else FALLBACK_REASONS_BEFORE_LAST):
                    raise
                # Clips go ahead unreviewed only when every model's day is used, as the person chose.
                if last and any(reason != "daily_limit" for _, reason in self.moved_on):
                    raise
                # Two clips can meet the same limit at once: only the first moves the run on.
                if self.current == index:
                    self.current += 1
                    self.moved_on.append((service.model, error.reason))
                    if not self.exhausted:
                        # Clips in a row without an answer carry on into the next model. Its unreadable answers are its own:
                        # Decision 2's good answers say nothing about whether Decision 1's can be read.
                        self.services[self.current].outages = service.outages
                    logger.warning("Gemini Decision: %s stopped (%s); %s", service.model, error.reason,
                                   "the rest are made without its review" if self.exhausted else f"{self.model} reviews the rest")
        return limits_used_record()


def decision_for(settings):
    """The reviewer when the person turned it on (one that stops the run if the Gemini key is missing); otherwise None.
    gemini_decision_model is gemini-decision-1, gemini-decision-2 or both; anything else reviews with Decision 1."""
    if not getattr(settings, "gemini_decision_enabled", False):
        return None
    key = getattr(settings, "gemini_api_key", None)
    if not key:
        return MissingKeyDecision()

    def service(model):
        return GeminiDecisionService(key, model=model, rpm=getattr(settings, "gemini_decision_rpm", 0),
                                     tpm=getattr(settings, "gemini_decision_tpm", 0), rpd=getattr(settings, "gemini_decision_rpd", 0),
                                     usage_log=getattr(settings, "gemini_usage_log", "") or "")

    choice = getattr(settings, "gemini_decision_model", MODEL)
    if choice == BOTH:
        return FallbackDecision([service("gemini-decision-2"), service("gemini-decision-1")])
    return service(choice)
