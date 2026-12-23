"""Stable outward-facing job errors without exception details or source URLs."""

import errno

TWITCH_ERRORS = {
    "twitch_unsupported": "Unsupported Twitch source",
    "twitch_not_completed": "Twitch VOD is not completed",
    "twitch_duration": "Twitch VOD duration is invalid or too long",
    "twitch_unavailable": "Twitch VOD unavailable",
}

# Download failures by VideoDownloadError reason (BUG-028). Fixed strings only: never the URL or the
# downloader's own text. Each contains the words bridge_runner.FAILURES keys its row on.
DOWNLOAD_ERRORS = {
    "playlist": "Video source is a playlist or channel",
    "live": "Video is live or upcoming",
    "too_long": "Video exceeds maximum allowed duration",
    "too_large": "Video exceeds the 20 GB source limit",
    "unavailable": "Video unavailable, private or removed",
    "blocked": "Video service is blocking this request",
    "unreadable": "Video file could not be read",
    "local_missing": "Local video file was not found",
    "link_error": "Video link returned an error",
    "unreachable": "Video link could not be reached",
}

DISK_FULL_ERRNOS = {errno.ENOSPC, getattr(errno, "EDQUOT", errno.ENOSPC)}
DISK_FULL_MARKERS = ("no space left on device", "disk quota exceeded")

LOCAL_WHISPER_ERRORS = {
    "local_whisper_missing": "Local Whisper is not installed",
    "local_whisper_model": "Local Whisper model could not be loaded",
    "local_whisper_unreachable": "Local Whisper server could not be reached",
    "local_whisper_no_words": "Local Whisper server did not return word timestamps",
    "local_whisper_failed": "Local Whisper transcription failed",
    "local_whisper_gpu": "Local Whisper could not use the GPU",
}

# Failures of the person's own transcription endpoint (Speech to text → Your endpoint), by reason.
TRANSCRIPTION_ENDPOINT_ERRORS = {
    "auth": "Transcription endpoint rejected the API key",
    "quota": "Transcription endpoint refused for credit or quota",
    "rate_limit": "Transcription endpoint is rate limiting",
    "network": "Transcription endpoint could not be reached",
    "unavailable": "Transcription endpoint could not be reached",
    "bad_request": "Transcription endpoint rejected the request",
    "rejected": "Transcription endpoint rejected the request",
    "too_large": "Transcription endpoint refused the audio as too large",
    "invalid_response": "Transcription endpoint returned an unusable response",
    "response_too_large": "Transcription endpoint returned an unusable response",
    "missing_word_timestamps": "Transcription endpoint returned no word timestamps",
}

# The final review by Gemini Decision (services/gemini_decision.py): failures that stop the job.
GEMINI_DECISION_ERRORS = {
    "daily_limit": "Gemini Decision daily limit reached",
    "auth": "Gemini Decision rejected the API key",
    "model_not_found": "Gemini Decision is not available for this key",
    "quota": "Gemini Decision quota or credit is used up",
    "unusable": "Gemini Decision answers could not be used",
    "unavailable": "Gemini Decision kept being unavailable",
}

# Speech to text → Gemini. bridge/bridge_runner.py turns each into the message and hint the job page shows.
TRANSCRIPTION_GEMINI_ERRORS = {
    "auth": "Gemini transcription rejected the API key",
    "quota": "Gemini transcription quota or credit is used up",
    "rate_limit": "Gemini transcription is rate limiting",
    "network": "Gemini transcription could not be reached",
    "unavailable": "Gemini transcription could not be reached",
    "model_not_found": "Gemini transcription model was not found",
    "bad_request": "Gemini transcription rejected the request",
    "rejected": "Gemini transcription rejected the request",
    "too_large": "Gemini transcription refused the audio as too large",
    "invalid_response": "Gemini transcription returned an unusable response",
    "response_too_large": "Gemini transcription returned an unusable response",
    "missing_word_timestamps": "Gemini transcription returned no word timestamps",
    "daily_limit": "Gemini transcription daily limit reached",
}

# Planning failures from Gemini or an OpenAI-compatible endpoint, by the
# AiClientError reason. These fixed strings are all the UI ever shows.
AI_PROVIDER_ERRORS = {
    "auth": "AI provider rejected the API key",
    "quota": "AI provider account is out of credit",
    "model_not_found": "AI model was not found",
    "endpoint_not_found": "AI endpoint was not found",
    "rate_limit": "AI provider rate limit or quota reached",
    "daily_limit": "AI provider daily limit reached",
    "network": "AI provider could not be reached",
    "timeout": "AI provider took too long to answer",
    "unavailable": "AI provider is temporarily unavailable",
    "bad_request": "AI provider rejected the request",
    "invalid_response": "AI provider returned an invalid response",
    "model_missing": "AI model is not configured",
    "url_missing": "AI endpoint URL is not configured",
    # The Claude plan, through Claude Code.
    "claude_auth": "Claude Code is not signed in",
    "claude_billing": "Claude Code is not using your Claude plan",
    "claude_model": "Your Claude plan cannot use this model",
    "claude_timeout": "Claude Code took too long to answer",
    "images_off": "Read images is off for your Claude plan",
    "not_installed": "Claude Code could not be started",
    "outdated": "Claude Code is too old for BridgeClip",
    "plan_limit": "Your Claude plan reached its usage limit",
    "too_long": "This request is too long for the chosen Claude model",
    # The Google plan, through the Antigravity CLI (agy).
    "agy_auth": "agy is not signed in to Google",
    "agy_limit": "Your Google plan reached its usage limit",
    "agy_model": "Your Google plan cannot use this model",
    "agy_timeout": "agy took too long to answer",
    "agy_not_installed": "agy could not be started",
    "agy_images": "Your Google plan cannot read images",
}


# Failures on OpenRouter (the default provider), by OpenRouterError.openrouter_reason (BUG-005).
OPENROUTER_ERRORS = {
    "auth": "OpenRouter rejected the API key",
    "quota": "OpenRouter account is out of credits",
    "refused": "OpenRouter refused the request",
    # 404: the model doesn't exist, or no provider serves it with the parameters asked for.
    "no_endpoint": "OpenRouter cannot run the chosen model",
    "rate_limit": "OpenRouter is rate limiting requests",
    "daily_limit": "OpenRouter daily limit reached",
    "unavailable": "OpenRouter or the model is unavailable",
    "timeout": "OpenRouter took too long to answer",
    "bad_request": "OpenRouter rejected the request",
    "invalid_response": "OpenRouter returned an unusable response",
}
# Any provider: the planner's reply could not be read as a plan, on every attempt.
UNUSABLE_PLAN_ERROR = "The planning model returned an unusable plan"


def openrouter_reason(error: BaseException) -> str | None:
    """The OpenRouterError reason anywhere in the error's cause chain, if any."""
    seen = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        reason = getattr(current, "openrouter_reason", None)
        if reason in OPENROUTER_ERRORS:
            return reason
        current = current.__cause__ or current.__context__
    return None


def unusable_plan(error: BaseException) -> bool:
    return type(error).__name__ == "IntelligencePlanningError" and getattr(error, "unusable_reply", False) is True


def ai_provider_reason(error: BaseException) -> str | None:
    """The AiClientError reason anywhere in the error's cause chain, if any."""
    seen = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        reason = getattr(current, "reason", None)
        if type(current).__name__ == "AiClientError" and reason in AI_PROVIDER_ERRORS:
            return reason
        current = current.__cause__ or current.__context__
    return None


# A run continuing from an earlier run's transcript could not use it.
SAVED_TRANSCRIPT_ERROR = "Saved transcript could not be reused"

NO_CLIP_CANDIDATES_MESSAGE = 'The planner returned no clip candidates'
NO_REQUESTED_MOMENTS_MESSAGE = 'No moments matched the clip request'
# Why a run ended with no candidates before any planner request (BUG-031). The planner's own explanation
# stays in its insights; these fixed messages reach the bridge, which maps each to its own advice.
EMPTY_PLAN_ERRORS = {
    'range_too_short': 'Source or range is shorter than the shortest clip length',
    'no_content': 'Source has no speech and no visible change',
    'sparse_frames': 'Source has no speech and too few visual moments',
}


class NoClipCandidatesError(Exception):
    """Discovery completed, but did not provide usable candidates for either workflow.

    reason: an EMPTY_PLAN_ERRORS key when the run ended before any planner request; anything else is dropped.
    """

    def __init__(self, reason: str | None = None):
        super().__init__(reason or '')
        self.reason = reason if reason in EMPTY_PLAN_ERRORS else None


class NoRequestedMomentsError(NoClipCandidatesError):
    """The user described what to clip and the planner found nothing that matched."""


def is_disk_full(error: BaseException) -> bool:
    """True when the error, or one it was raised from, reports a full disk.

    Downloads, transcription and renders wrap OSError and FFmpeg output in their
    own exception types, so check the whole chain and the message text.
    """
    seen = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, OSError) and current.errno in DISK_FULL_ERRNOS:
            return True
        if any(marker in str(current).lower() for marker in DISK_FULL_MARKERS):
            return True
        current = current.__cause__ or current.__context__
    return False


def safe_processing_error(error: Exception) -> str:
    """Classify an internal exception for API responses and webhooks."""
    if is_disk_full(error):
        return "Not enough disk space to save clips"
    if isinstance(error, TimeoutError):
        return "Processing timed out"
    if isinstance(error, NoClipCandidatesError) and error.reason:
        return EMPTY_PLAN_ERRORS[error.reason]
    if isinstance(error, NoRequestedMomentsError):
        return NO_REQUESTED_MOMENTS_MESSAGE
    if isinstance(error, NoClipCandidatesError):
        return NO_CLIP_CANDIDATES_MESSAGE
    if type(error).__name__ == "VisualPlanningUnsupportedError":
        return "Selected planner requires a video with speech"
    if type(error).__name__ == "GeminiDecisionError":
        return GEMINI_DECISION_ERRORS.get(getattr(error, "reason", None), "Gemini Decision review failed")
    reason = ai_provider_reason(error)
    if reason:
        return AI_PROVIDER_ERRORS[reason]
    # First: the final attempt's own failure, not an earlier request's error left in its context
    # (a resend without pictures happens inside the first request's `except`).
    if unusable_plan(error):
        return UNUSABLE_PLAN_ERROR
    reason = openrouter_reason(error)
    if reason:
        return OPENROUTER_ERRORS[reason]
    if type(error).__name__ == "VideoDownloadError":
        reason = getattr(error, "reason", None)
        return DOWNLOAD_ERRORS.get(reason) or TWITCH_ERRORS.get(reason, "Video download failed")
    if getattr(error, "endpoint", False) and getattr(error, "reason", None) in TRANSCRIPTION_ENDPOINT_ERRORS:
        return TRANSCRIPTION_ENDPOINT_ERRORS[error.reason]
    if getattr(error, "gemini", False) and getattr(error, "reason", None) in TRANSCRIPTION_GEMINI_ERRORS:
        return TRANSCRIPTION_GEMINI_ERRORS[error.reason]
    if type(error).__name__ == "TranscriptionProviderError":
        return {
            "auth": "Transcription authentication failed",
            "quota": "Transcription account credit limit reached",
            "rate_limit": "Transcription providers are temporarily rate limited",
            "network": "Transcription service unavailable",
            "bad_request": "Transcription request rejected by provider",
            "unavailable": "Transcription service unavailable",
            "rejected": "Transcription request rejected by provider",
            "invalid_response": "Transcription response was invalid",
            "response_too_large": "Transcription response was too large",
            "too_large": "Transcription request rejected by provider",
        }.get(getattr(error, "reason", None), "Transcription failed")
    if type(error).__name__ in ("TranscriptionError", "SavedTranscriptError"):
        return {
            "audio_extraction_failed": "Audio extraction failed",
            "audio_extraction_empty": "Audio extraction failed",
            "audio_duration_unknown": "Audio duration could not be determined",
            "audio_chunk_failed": "Transcription audio preparation failed",
            "audio_chunk_too_large": "Transcription audio chunk exceeded the size limit",
            "missing_word_timestamps": "Transcription response lacked word timestamps",
            "endpoint_missing": "Transcription endpoint is not set up",
            "saved_transcript_unusable": SAVED_TRANSCRIPT_ERROR,
            **LOCAL_WHISPER_ERRORS,
        }.get(getattr(error, "reason", None), "Transcription failed")
    if type(error).__name__ == "RenderTimeoutError":
        return "Video render took too long"
    if type(error).__name__ == "RenderingError":
        message = str(error).lower()
        if "no space left on device" in message or "disk quota exceeded" in message:
            return "Not enough disk space to save clips"
        return "Video render failed"
    if isinstance(error, RuntimeError) and str(error).startswith("No clip-worthy moments found ("):
        return "No clip-worthy moments found"
    return "Processing failed"


def safe_failure_code(error: Exception) -> str:
    """Small fixed code suitable for job records and logs; never include raw provider text."""
    if is_disk_full(error):
        return "storage.full"
    if isinstance(error, NoClipCandidatesError):
        return f'planning.{error.reason}' if error.reason else 'planning.no_candidates'
    if type(error).__name__ == "VisualPlanningUnsupportedError":
        return "planning.images_unsupported"
    if type(error).__name__ == "GeminiDecisionError":
        reason = getattr(error, "reason", None)
        return f"review.{reason}" if reason in GEMINI_DECISION_ERRORS else "review.failed"
    reason = ai_provider_reason(error)
    if reason:
        return f"planning.ai_{reason}"
    if unusable_plan(error):
        return "planning.unusable_reply"
    reason = openrouter_reason(error)
    if reason:
        return f"planning.openrouter_{reason}"
    if type(error).__name__ in {"TranscriptionError", "TranscriptionProviderError", "SavedTranscriptError"}:
        reason = getattr(error, "reason", "unknown")
        if reason in {
            "auth", "quota", "rate_limit", "network", "bad_request", "unavailable", "rejected", "invalid_response",
            "response_too_large", "source_missing", "audio_extraction_failed",
            "audio_extraction_empty", "audio_missing", "translation_unsupported",
            "audio_duration_unknown", "audio_chunk_failed", "audio_chunk_too_large",
            "missing_word_timestamps", "saved_transcript_unusable", "endpoint_missing", "too_large", "model_not_found", "daily_limit", *LOCAL_WHISPER_ERRORS,
        }:
            return f"transcription.{reason}"
        return "transcription.unknown"
    if type(error).__name__ == "VideoDownloadError":
        reason = getattr(error, "reason", None)
        return f"download.{reason}" if reason in TWITCH_ERRORS or reason in DOWNLOAD_ERRORS else "download.failed"
    if type(error).__name__ in ("RenderingError", "RenderTimeoutError"):
        return "render.failed"
    return "pipeline.failed"


def safe_job_error_text(error: str | None) -> str | None:
    """Only expose known, fixed messages from stored job state."""
    if error is None:
        return None
    if error in (NO_CLIP_CANDIDATES_MESSAGE, NO_REQUESTED_MOMENTS_MESSAGE, *EMPTY_PLAN_ERRORS.values()):
        return error
    if error in TWITCH_ERRORS.values() or error in DOWNLOAD_ERRORS.values():
        return error
    if error in {
        "Processing timed out", "Video download failed", "No clip-worthy moments found",
        "Selected planner requires a video with speech",
        "Processing failed", "Job cancelled", "Transcription authentication failed",
        "Transcription quota or rate limit reached", "Transcription service unavailable",
        "Transcription providers are temporarily rate limited",
        "Transcription account credit limit reached",
        "Transcription failed",
        "Transcription request rejected by provider", "Transcription response was invalid",
        "Transcription response was too large", "Audio extraction failed",
        "Audio duration could not be determined", "Transcription audio preparation failed",
        "Transcription audio chunk exceeded the size limit",
        "Transcription response lacked word timestamps",
        SAVED_TRANSCRIPT_ERROR,
        "Video render failed", "Video render took too long",
        *LOCAL_WHISPER_ERRORS.values(),
        *TRANSCRIPTION_GEMINI_ERRORS.values(),
        *GEMINI_DECISION_ERRORS.values(), "Gemini Decision review failed",
        *AI_PROVIDER_ERRORS.values(),
        *OPENROUTER_ERRORS.values(),
        UNUSABLE_PLAN_ERROR,
    }:
        return error
    return "Processing failed"
