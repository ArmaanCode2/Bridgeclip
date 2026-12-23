"""
Shared OpenRouter chat-completions call used by the clip planner and the
layout vision step. Normalizes errors into retryable / fatal and extracts
billed usage.
"""

import email.utils
import json
import logging
import math
import re
from datetime import datetime, timezone
from typing import Any, Optional

import httpx

logger = logging.getLogger(__name__)

# HTTP statuses worth retrying (rate limits, provider outages, timeouts).
MAX_CHAT_RESPONSE_BYTES = 2 * 1024 * 1024

RETRYABLE_STATUS_CODES = {408, 429, 500, 502, 503, 504}
_MAX_USAGE_NUMBER = 10 ** 12


def _usage_int(value: Any) -> int:
    if type(value) in (int, float) and 0 <= value <= _MAX_USAGE_NUMBER and math.isfinite(value):
        return int(value)
    return 0


def _usage_cost(value: Any) -> Optional[float]:
    if type(value) in (int, float) and 0 <= value <= _MAX_USAGE_NUMBER and math.isfinite(value):
        return 0.0 if value == 0 else float(value)
    return None


class OpenRouterError(Exception):
    """An OpenRouter request failed. `retryable` marks transient failures.

    `openrouter_reason` is a short fixed code (error_policy.OPENROUTER_ERRORS) so a failed job can
    say why (BUG-005). It is not called `reason`: layout vision and chat checks read `reason` from
    any OpenRouterError (an AiClientError's) and would stop after one OpenRouter 429.
    """

    def __init__(self, message: str, retryable: bool = False, openrouter_reason: Optional[str] = None,
                 status: Optional[int] = None, retry_after: Optional[float] = None, unpriced: bool = False):
        super().__init__(message)
        self.retryable = retryable
        # The request was sent but no answer came: it may be billed, and nothing says for how much (BUG-255).
        self.unpriced = unpriced
        self.openrouter_reason = openrouter_reason
        # The HTTP status and the wait its Retry-After asked for, so a rate limit can wait that long (BUG-030).
        self.status = status
        self.retry_after = retry_after


def retry_after_seconds(headers: Any) -> Optional[float]:
    """How long a rate limit asks to wait, in seconds; None when it doesn't say.

    Retry-After is a number of seconds or an HTTP date. Without it, X-RateLimit-Reset is read as the
    time the limit resets (OpenRouter's own header; taken as epoch milliseconds or seconds by size,
    unverified against a live 429).
    """
    lowered = {str(key).lower(): value for key, value in dict(headers or {}).items()}
    value = str(lowered.get("retry-after") or "").strip()
    if not value:
        reset = str(lowered.get("x-ratelimit-reset") or "").strip()
        try:
            stamp = float(reset)
        except ValueError:
            return None
        if not math.isfinite(stamp):
            return None
        now = datetime.now(timezone.utc).timestamp()
        seconds = stamp / 1000 - now if stamp >= 1e11 else stamp - now if stamp >= 1e9 else stamp
        return max(0.0, seconds)
    try:
        seconds = float(value)
    except ValueError:
        try:
            when = email.utils.parsedate_to_datetime(value)
        except (TypeError, ValueError, IndexError):
            return None
        if when is None:
            return None
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        seconds = (when - datetime.now(timezone.utc)).total_seconds()
    return max(0.0, seconds) if math.isfinite(seconds) else None


# A limit per day, in the words services use: OpenRouter's "free-models-per-day", OpenAI's "requests per day (RPD)".
_DAILY = re.compile(r"per[\s_-]?day\b|(?<![A-Za-z])[RT]PD(?![A-Za-z])|\bdaily (?:\w+ )?(?:limit|quota)", re.IGNORECASE)
# A wait this long is a day's or a plan's limit whatever the service calls it.
DAILY_WAIT_SECONDS = 4 * 3600.0


def is_daily_limit(text: str, retry_after: Optional[float]) -> bool:
    """Whether a rate limit (429) lasts until a reset hours away, so waiting inside a job is no use (BUG-205)."""
    return bool(_DAILY.search(text)) or (retry_after is not None and retry_after >= DAILY_WAIT_SECONDS)


def _error_text(content: bytes) -> str:
    try:
        error = json.loads(content).get("error")
    except (ValueError, UnicodeError, RecursionError, AttributeError):
        return ""
    return str(error.get("message") or "")[:500] if isinstance(error, dict) else str(error or "")[:500]


def status_reason(status: int) -> str:
    """The OpenRouterError reason for an HTTP status, after openrouter.ai/docs/api-reference/errors."""
    if status == 401:
        return "auth"
    if status == 402:
        return "quota"
    if status == 403:  # permissions, a guardrail or a moderation flag
        return "refused"
    if status == 404:  # no such model, or "No endpoints found" for the parameters asked for
        return "no_endpoint"
    if status == 429:
        return "rate_limit"
    if status == 408 or status >= 500:
        return "unavailable"
    return "bad_request"


def json_schema_format(name: str, schema: dict[str, Any]) -> dict[str, Any]:
    """`response_format` for strict JSON-schema structured output."""
    return {
        "type": "json_schema",
        "json_schema": {"name": name, "strict": True, "schema": schema},
    }


def apply_reasoning(payload: dict[str, Any], effort: str, temperature: float = 0.2) -> None:
    """Set reasoning effort, or a temperature when reasoning is off.

    Reasoning models ignore or reject temperature, so it is only sent with
    effort "none".
    """
    if effort == "none":
        payload["temperature"] = temperature
    else:
        payload["reasoning"] = {"effort": effort, "exclude": True}


def message_text(body: dict[str, Any]) -> tuple[Optional[str], Optional[str]]:
    """Return (content, finish_reason) of the first choice."""
    choice = (body.get("choices") or [{}])[0]
    content = (choice.get("message") or {}).get("content")
    if isinstance(content, list):
        content = "".join(p.get("text", "") for p in content if isinstance(p, dict))
    return content, choice.get("finish_reason")


async def chat_completion(client: httpx.AsyncClient, payload: dict[str, Any]) -> tuple[dict, dict]:
    from .run_diagnostics import model_request
    with model_request(payload.get('model', '')) as call:
        body, usage = await _chat_completion(client, payload)
        raw = body.get('usage')
        raw = raw if isinstance(raw, dict) else {}
        call.update(success=True, input_tokens=raw.get('prompt_tokens'),
                    output_tokens=raw.get('completion_tokens'), cost_usd=raw.get('cost'))
        return body, usage


async def _chat_completion(
    client: httpx.AsyncClient,
    payload: dict[str, Any],
) -> tuple[dict, dict]:
    """POST /chat/completions.

    Returns:
        (response_json, usage) where usage has prompt_tokens,
        completion_tokens, total_tokens and `cost` in USD (None if OpenRouter
        did not report it).

    Raises:
        OpenRouterError: `retryable=True` for rate limits, provider outages
        and network failures.
    """
    model = payload.get("model", "")
    try:
        async with client.stream(
            "POST", "/chat/completions", json=payload,
            headers={"Accept-Encoding": "identity"}, follow_redirects=False,
        ) as response:
            # Do not hand attacker-controlled compressed bodies to an unbounded
            # decompressor. The request explicitly negotiates an identity body.
            if response.headers.get("content-encoding", "identity").lower() != "identity":
                raise OpenRouterError("OpenRouter returned an unsupported response encoding", openrouter_reason="invalid_response")
            content = bytearray()
            async for chunk in response.aiter_raw():
                if len(chunk) > MAX_CHAT_RESPONSE_BYTES - len(content):
                    raise OpenRouterError("OpenRouter response exceeds the size limit", openrouter_reason="invalid_response")
                content.extend(chunk)
            status = response.status_code
            retry_after = retry_after_seconds(response.headers)
    except (httpx.ConnectTimeout, httpx.ConnectError, httpx.PoolTimeout):
        raise OpenRouterError("OpenRouter request failed", retryable=True, openrouter_reason="unavailable") from None
    except httpx.TimeoutException:
        # Retryable for the short checks that use this too; the planner does not ask again (BUG-255).
        raise OpenRouterError("OpenRouter took too long to answer", retryable=True, openrouter_reason="timeout", unpriced=True) from None
    except httpx.TransportError:
        raise OpenRouterError("OpenRouter request failed", retryable=True, openrouter_reason="unavailable", unpriced=True) from None

    if status == 402:
        raise OpenRouterError(
            "OpenRouter account is out of credits. Add credits at openrouter.ai/credits.",
            openrouter_reason="quota",
        )
    if status == 429 and is_daily_limit(_error_text(bytes(content)), retry_after):
        raise OpenRouterError("OpenRouter daily limit reached", openrouter_reason="daily_limit", status=status, retry_after=retry_after)
    if status != 200:
        raise OpenRouterError(
            f"OpenRouter API error ({status})",
            retryable=status in RETRYABLE_STATUS_CODES,
            openrouter_reason=status_reason(status),
            status=status,
            retry_after=retry_after,
        )
    try:
        body = json.loads(content)
    except (ValueError, UnicodeError, RecursionError):
        raise OpenRouterError("OpenRouter returned invalid JSON", openrouter_reason="invalid_response", unpriced=True) from None
    if not isinstance(body, dict):
        raise OpenRouterError("OpenRouter returned an invalid response", openrouter_reason="invalid_response")

    # OpenRouter can return 200 with an upstream provider error in the body.
    if body.get("error"):
        # Its `code` carries the HTTP status the error would have had (402, 429...).
        code = body["error"].get("code") if isinstance(body["error"], dict) else None
        reason = status_reason(code) if type(code) is int and 400 <= code < 600 else "unavailable"
        # The upstream provider's own headers can come along in the error's metadata.
        metadata = body["error"].get("metadata") if isinstance(body["error"], dict) else None
        upstream = metadata.get("headers") if isinstance(metadata, dict) else None
        wait = retry_after_seconds(upstream) if isinstance(upstream, dict) else None
        if reason == "rate_limit" and is_daily_limit(_error_text(bytes(content)), wait):
            raise OpenRouterError("OpenRouter daily limit reached", openrouter_reason="daily_limit", status=code, retry_after=wait)
        raise OpenRouterError(
            "OpenRouter provider error", retryable=True, openrouter_reason=reason,
            status=code if type(code) is int else None,
            retry_after=wait,
        )

    raw_usage = body.get("usage")
    usage = raw_usage if isinstance(raw_usage, dict) else {}
    usage_data = {
        "prompt_tokens": _usage_int(usage.get("prompt_tokens")),
        "completion_tokens": _usage_int(usage.get("completion_tokens")),
        "total_tokens": _usage_int(usage.get("total_tokens")),
        "cost": _usage_cost(usage.get("cost")),
    }
    raw_details = usage.get("completion_tokens_details")
    details = raw_details if isinstance(raw_details, dict) else {}
    reasoning_tokens = _usage_int(details.get("reasoning_tokens"))

    logger.info(
        f"OpenRouter usage ({body.get('model', model)}): "
        f"{usage_data['prompt_tokens']} prompt, "
        f"{usage_data['completion_tokens']} completion "
        f"({reasoning_tokens} reasoning), cost=${usage_data['cost'] if usage_data['cost'] is not None else 'n/a'}"
    )
    return body, usage_data
