#!/usr/bin/env python3
"""
BridgeClip Bridge Runner

Thin bridge between Electron and BridgeClip clipping engine.
Accepts a JSON config as one line on stdin, runs the pipeline in LOCAL_MODE,
and streams structured JSON-line progress to stdout for Electron to consume.
Electron keeps stdin open for the job's life: when it closes, the worker ends.

Usage (by hand, the config as an argument):
    python bridge_runner.py "$(cat job-config.json)"
"""

import asyncio
import json
import logging
import os
import sys
import time
import re
import signal
import stat
import threading
from urllib.parse import urlsplit

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    stream=sys.stderr,
)
logger = logging.getLogger("bridge_runner")

# Protocol stream set by reserve_stdout_for_protocol(); tests use sys.stdout.
_protocol = None
# Set once the worker is tied to the app (BUG-033). The Windows job handle stays open for the worker's life.
_tied = False
_job = None

# Mirrors DURATION_OPTIONS in src/shared/job-contract.ts.
DURATION_RANGE_IDS = ("xshort", "short", "medium", "long", "xlong", "extended", "feature")
# What a run saves after each transcribed chunk; Continue transcribes only the rest (BUG-029).
PARTIAL_TRANSCRIPT = "transcript.partial.json"

# Known failure classes -> (message, hint). Raw engine errors can contain
# request URLs, proxy credentials and local paths, so only these fixed strings
# reach the UI. First match wins.
FAILURES = (
    # Local Whisper and non-OpenRouter AI providers. These come first because
    # "transcription failed" below would otherwise match the Whisper messages.
    (("local whisper is not installed",),
     "Local Whisper is not installed for BridgeClip's engine.",
     "Install faster-whisper (fastest) or openai-whisper for the Python that runs BridgeClip, then check Settings → AI & transcription. Or choose a Whisper server or cloud transcription."),
    (("local whisper model could not be loaded",),
     "Whisper could not load the selected model.",
     "Install the model in Settings → AI & transcription. If it is listed as installed, delete it there and install it again, or choose a smaller model."),
    (("local whisper server could not be reached",),
     "BridgeClip could not reach your local Whisper server.",
     "Check that the server is running and that the URL in Settings → AI & transcription is correct."),
    (("local whisper server did not return word timestamps",),
     "The Whisper server did not return word timestamps.",
     "Captions and cuts need word timing. Use a server that supports word timestamps (faster-whisper-server does), or switch to Built-in Whisper."),
    (("local whisper could not use the gpu",),
     "Local Whisper could not use the GPU.",
     "In Settings → AI & transcription choose Auto (falls back to the CPU) or CPU. GPU needs enough video memory and the CUDA libraries for your Whisper install."),
    (("local whisper transcription failed",),
     "Local Whisper transcription failed.",
     "Try a smaller model. Running out of memory is the most common cause with large models."),
    (("saved transcript could not be reused",),
     "The transcript from the earlier run could not be used.",
     "It is missing, damaged, or covers a different part of the video. Use Run again to transcribe the video again."),
    (("claude code is not signed in",),
     "Claude Code is not signed in on this computer.",
     "Open a terminal, run claude and sign in with your Claude plan, then press Continue."),
    (("claude code could not be started",),
     "BridgeClip could not start Claude Code.",
     "Check that Claude Code is installed, then press Continue. You can also pick another AI provider in Settings → AI & transcription."),
    (("claude code is too old",),
     "This version of Claude Code is too old for BridgeClip.",
     "Run claude update in a terminal, then press Continue."),
    (("claude code is not using your claude plan",),
     "Claude Code is not using your Claude plan, so BridgeClip stopped this job.",
     "Open a terminal, run claude and sign in with your plan, then press Continue."),
    (("claude code took too long",),
     "Claude Code took too long to answer.",
     "Pick a lower effort or a faster model on the Claude plan card in Settings → AI & transcription, then press Continue."),
    (("read images is off for your claude plan",),
     "This video has no speech, so your Claude plan needs to read its frames.",
     "Turn on Read images on the Claude plan card in Settings → AI & transcription, then press Continue."),
    (("your claude plan reached its usage limit",),
     "Your Claude plan reached its usage limit.",
     "Press Continue after it resets, or pick another AI provider in Settings → AI & transcription and press Continue."),
    (("your claude plan cannot use this model",),
     "Your Claude plan cannot use the chosen model.",
     "Pick another model on the Claude plan card in Settings → AI & transcription, then press Continue."),
    # The Google plan, through the Antigravity CLI (agy).
    (("agy is not signed in to google",),
     "agy is not signed in to your Google account.",
     "Open a terminal, run agy and sign in, then press Continue."),
    (("your google plan reached its usage limit",),
     "Your Google plan reached its usage limit.",
     "Press Continue after it resets, or pick another AI provider in Settings → AI & transcription and press Continue."),
    (("your google plan cannot use this model",),
     "Your Google plan cannot use the chosen model.",
     "Pick another model on the Google plan card in Settings → AI & transcription, then press Continue."),
    (("agy took too long to answer",),
     "agy took too long to answer.",
     "Pick a lower effort or a faster model on the Google plan card in Settings → AI & transcription, then press Continue."),
    (("agy could not be started",),
     "BridgeClip could not start agy.",
     "Check that the Antigravity CLI is installed and signed in, then press Continue. You can also pick another AI provider in Settings → AI & transcription."),
    (("your google plan cannot read images",),
     "This video has no speech, and your Google plan can't read its frames.",
     "Pick an AI provider that reads images in Settings → AI & transcription, then press Continue."),
    (("too long for the chosen claude model",),
     "This request is too long for the chosen Claude model.",
     "Pick a larger model on the Claude plan card in Settings → AI & transcription, then press Continue."),
    (("ai provider rejected the api key",),
     "Your AI provider rejected the API key.",
     "Check the key in Settings → AI & transcription and use Test connection."),
    (("ai provider account is out of credit",),
     "Your AI provider account is out of credit.",
     "Add credit, or pick another provider in Settings → AI & transcription."),
    (("ai model was not found",),
     "The AI model was not found.",
     "Check the model name in Settings → AI & transcription. Test connection lists the models your key can use."),
    (("ai endpoint was not found",),
     "Nothing answered at the AI endpoint URL.",
     "Check the endpoint URL in Settings → AI & transcription against the example shown under that field."),
    (("ai provider rate limit or quota reached",),
     "The AI provider's rate limit or quota was reached.",
     "Wait a few minutes, then press Continue. Some limits last a few hours. Free Gemini keys have low limits; a paid key helps."),
    (("ai provider daily limit reached",),
     "Your AI provider's daily limit is used up.",
     "Press Continue after it resets (for Gemini, midnight in California), or pick another AI provider in Settings → AI & transcription and press Continue. The transcript is kept; the searched parts are kept only for the same provider and model."),
    (("ai provider took too long to answer",),
     "The AI model took too long to answer.",
     "Raise Wait for a reply in Settings → AI & transcription, or use a smaller or faster model."),
    (("ai provider could not be reached",),
     "The AI provider could not be reached.",
     "Check your connection, or that your local server is running, then retry."),
    (("ai provider is temporarily unavailable",),
     "The AI provider is temporarily unavailable.",
     "Retry in a few minutes."),
    (("ai provider rejected the request",),
     "The AI provider rejected the request.",
     "Pick a model with a long context window (32k tokens or more) that supports JSON output."),
    (("ai provider returned an invalid response",),
     "The AI provider returned an unusable response.",
     "Retry. If it keeps happening, choose a different model."),
    (("ai model is not configured", "ai endpoint url is not configured"),
     "The AI provider is not fully set up.",
     "Enter the endpoint URL and model name in Settings → AI & transcription."),
    # OpenRouter, from error_policy.OPENROUTER_ERRORS (BUG-005). Before the "out of credits", "(401)" and
    # connection rows below. The hints have no slash or web address: main replaces those with a generic line.
    (("openrouter rejected the api key",),
     "OpenRouter rejected the API key.",
     "Check your OpenRouter key in Settings → AI & transcription, then run again."),
    (("openrouter account is out of credits",),
     "Your OpenRouter account is out of credits.",
     "Add credits on the OpenRouter website, or raise this key's credit limit there, then run again."),
    (("openrouter refused the request",),
     "OpenRouter refused the request.",
     "The key may not be allowed to use this model, or an OpenRouter guardrail or moderation check blocked it. Check the key's settings on OpenRouter, or pick another model in Advanced mode."),
    (("openrouter cannot run the chosen model",),
     "OpenRouter cannot run the chosen model.",
     "The model may have been renamed or removed, or no provider offers it with what BridgeClip needs. Pick another model in Advanced mode, or use Quality or Economy."),
    (("openrouter is rate limiting requests",),
     "OpenRouter is limiting requests right now.",
     "Wait a few minutes, then press Continue. What was already done is kept."),
    (("openrouter daily limit reached",),
     "Your OpenRouter daily limit is used up.",
     "Press Continue after it resets: what was already done is kept. For another model, such as a paid one, start a new job in Advanced mode."),
    (("openrouter or the model is unavailable",),
     "OpenRouter or the chosen model is unavailable right now.",
     "Check your internet connection and retry in a few minutes. If it keeps happening, pick another model in Advanced mode."),
    (("openrouter took too long to answer",),
     "OpenRouter took too long to answer.",
     "Press Continue: what was already done is kept. If it keeps happening, start a new job with a faster model in Advanced mode."),
    (("openrouter rejected the request",),
     "OpenRouter rejected the request.",
     "Retry. If it keeps happening, pick another model in Advanced mode, or report this run."),
    (("openrouter returned an unusable response",),
     "OpenRouter returned an unusable response.",
     "Retry. If it keeps happening, pick another model in Advanced mode."),
    (("the planning model returned an unusable plan",),
     "The planning model returned a plan BridgeClip could not read.",
     "Retry. If it keeps happening, pick another planning model."),
    (("selected planner requires a video with speech",),
     "The selected planning model cannot analyze a video without speech.",
     "Choose a planning model that supports silent-video planning in Advanced mode, or use Quality or Economy."),
    (("unsupported twitch source",),
     "Choose a public, completed Twitch VOD.",
     "Copy the video link from a saved Twitch video. Live channels, collections and Twitch clips are not supported."),
    (("twitch vod is not completed",),
     "This Twitch video is still live or processing.",
     "Wait until the broadcast has ended and its saved video is ready, then retry."),
    (("twitch vod duration is invalid or too long",),
     "This Twitch video has no usable duration or exceeds the ten hour limit.",
     "Choose a completed video under ten hours, or trim a downloaded file before adding it."),
    (("twitch vod unavailable",),
     "The Twitch VOD could not be downloaded.",
     "Check that the saved video plays while signed out. Deleted, expired and subscriber-only videos are not supported. You can also use a local file."),
    (("not enough disk space to save clips",),
     "There is not enough free disk space to finish this video.",
     "Free space on your startup disk and the output drive, then retry. Source videos can use several GB while clipping."),
    # Speech to text → Your endpoint. Before the OpenRouter entries, so its failures never name OpenRouter.
    (("transcription endpoint is not set up",),
     "Your transcription endpoint is not set up.",
     "Enter its URL and model name in Settings → AI & transcription, then use Test transcription."),
    (("transcription endpoint rejected the api key",),
     "Your transcription endpoint rejected the API key.",
     "Check the key in Settings → AI & transcription → Your endpoint, then use Test transcription."),
    (("transcription endpoint refused for credit or quota",),
     "Your transcription endpoint refused the request for credit or quota.",
     "Check that service's account and limits, then run again."),
    (("transcription endpoint is rate limiting",),
     "Your transcription endpoint is limiting requests after automatic retries.",
     "Wait a few minutes, then run again."),
    (("transcription endpoint could not be reached",),
     "Your transcription endpoint could not be reached.",
     "Check that the service is running and its URL in Settings. Test transcription shows what fails."),
    (("transcription endpoint refused the audio as too large",),
     "Your transcription endpoint refused the audio as too large.",
     "Each part sent is about 10 MB of WAV audio. Raise the server's upload limit (for example nginx client_max_body_size), or use another service."),
    (("transcription endpoint rejected the request",),
     "Your transcription endpoint rejected the transcription request.",
     "The model may not exist there or may not give word timestamps (verbose_json). Run Test transcription in Settings."),
    (("transcription endpoint returned no word timestamps",),
     "Your transcription endpoint returned a transcript without word timestamps.",
     "Use a model that gives word timestamps, such as whisper-1. Test transcription checks this."),
    (("transcription endpoint returned an unusable response",),
     "Your transcription endpoint returned an unusable response.",
     "Run Test transcription in Settings. If it passes, retry the run."),
    # Speech to text → Gemini (TRANSCRIPTION_GEMINI_ERRORS). Also before the OpenRouter entries. A long
    # video's transcript is saved part by part, so a run that stopped partway can continue from it.
    (("gemini transcription rejected the api key",),
     "Gemini rejected the API key for transcription.",
     "Check the Gemini key in Settings → AI & transcription → Speech to text, then use Test transcription."),
    # Gemini Decision's review (GEMINI_DECISION_ERRORS, and the no-clips messages). Each marker also matches the
    # older "Gemini Decision 1" wording. Specific phrases come before the general ones they contain.
    (("gemini decision daily limit reached", "gemini decision 1 daily limit reached"),
     "You've used today's Gemini Decision limit.",
     "No clips were made this time; the transcript is kept. After the limit resets at midnight Pacific time, open the job and use Continue from transcript."),
    (("gemini decision rejected the api key", "gemini decision 1 rejected the api key"),
     "Gemini Decision rejected your Gemini API key.",
     "Check the Gemini key in Settings → AI & transcription. The review uses the same key."),
    (("gemini decision is not available for this key", "gemini decision 1 is not available for this key"),
     "The Gemini Decision model you chose isn't available for your Gemini key.",
     "Check that your key's project can use it in Google AI Studio, pick another Gemini Decision model in Settings, or turn off Review by Gemini Decision in Settings."),
    (("gemini decision quota or credit is used up", "gemini decision 1 quota or credit is used up"),
     "Gemini Decision's quota or credit is used up.",
     "Check billing in Google AI Studio, or turn off Review by Gemini Decision in Settings and re-run."),
    (("gemini decision answers could not be used", "gemini decision 1 answers could not be used"),
     "Gemini Decision's answers could not be used.",
     "Its first answers could not be read, so the job stopped rather than reject every clip. Turn off Review by Gemini Decision in Settings and re-run."),
    (("gemini decision kept being unavailable",),
     "Gemini Decision kept being unavailable.",
     "Google didn't answer for several clips in a row, so the job stopped instead of dropping every clip. Nothing was made; the transcript is kept. Try again later with Continue from transcript, or turn off Review by Gemini Decision in Settings."),
    (("gemini decision review failed", "gemini decision 1 review failed"),
     "Gemini Decision could not finish the review.",
     "Retry the run, or turn off Review by Gemini Decision in Settings."),
    (("but gemini decision could not review", "but gemini decision 1 could not review"),
     "Gemini Decision could not review the clips your AI review passed.",
     "It was unavailable or refused the request. This does not mean the video has no suitable clips. Retry later, or turn off Review by Gemini Decision in Settings."),
    (("turned down each of them in the final review",),
     "Gemini Decision turned down every clip your AI review passed.",
     "No clip was forced. Inspect transcript & edits in Jobs for its answers, or turn off Review by Gemini Decision in Settings and re-run."),
    # Gemini Decision as the only review (Jev off): coherence_review.decision_only_message.
    (("gemini decision could not review",),
     "Gemini Decision could not review the clips.",
     "It was unavailable or refused the request. This does not mean the video has no suitable clips. Retry later, or turn off Review by Gemini Decision in Settings."),
    (("gemini decision turned down",),
     "Gemini Decision didn't approve any clip.",
     "No clip was forced. Inspect transcript & edits in Jobs for its answers, or turn off Review by Gemini Decision in Settings and re-run."),
    (("gemini decision could not read any of the",),
     "Gemini Decision could not read any of the clips.",
     "They had no speech, or too much to send. This does not mean the video has no suitable clips. Choose a shorter clip length, or turn off Review by Gemini Decision in Settings to clip moments without speech."),
    (("gemini transcription daily limit reached",),
     "You've used today's Gemini transcription limit.",
     "Whatever was transcribed is kept. After the limit resets at midnight Pacific time, open the job: Continue from transcript picks up there when it is offered; otherwise run the job again."),
    (("gemini transcription quota or credit is used up",),
     "Gemini's quota or credit for transcription is used up.",
     "Free keys allow about 300 two-minute parts (10 hours of audio) a day. When the quota resets or billing is added, Continue from transcript picks up where the run stopped."),
    (("gemini transcription is rate limiting",),
     "Gemini kept limiting transcription requests after several waits.",
     "Wait a few minutes. If part of the video was transcribed, Continue from transcript picks up there."),
    (("gemini transcription could not be reached",),
     "Gemini could not be reached for transcription, or stayed busy.",
     "Google may be under high demand; it usually passes. Try again later. If part of the video was transcribed, Continue from transcript picks up there."),
    (("gemini transcription model was not found",),
     "Gemini has no transcription model by that name.",
     "Check the model in Settings → AI & transcription (the default is gemini-transcribe-1), then use Test transcription."),
    (("gemini transcription rejected the request",),
     "Gemini rejected the transcription request.",
     "The model may not give word timestamps. Run Test transcription in Settings."),
    (("gemini transcription refused the audio as too large",),
     "Gemini refused the audio as too large.",
     "Each part sent is about 10 MB of WAV audio. Retry; if it happens again, pick another Speech to text."),
    (("gemini transcription returned an unusable response",),
     "Gemini returned a transcript BridgeClip could not read.",
     "Run Test transcription in Settings. If it passes, Continue from transcript keeps what was already transcribed."),
    (("gemini transcription returned no word timestamps",),
     "Gemini returned a transcript without word timings.",
     "Use a transcription model that gives word timestamps, such as gemini-transcribe-1. Test transcription checks this."),
    (("transcription authentication failed",),
     "OpenRouter rejected the transcription request.",
     "Check the OpenRouter API key in Settings."),
    (("transcription providers are temporarily rate limited",),
     "Transcription providers are busy after automatic recovery attempts.",
     "Wait a few minutes, then run again. If this persists, check the OpenRouter account's rate limits."),
    (("transcription account credit limit reached",),
     "OpenRouter could not transcribe the video because the account has insufficient credit or a spending limit.",
     "Check the OpenRouter balance and API key spending limit, then run again."),
    (("transcription quota or rate limit reached",),
     "OpenRouter could not transcribe the video because its quota or rate limit was reached.",
     "Check the OpenRouter account, then retry later."),
    (("transcription service unavailable",),
     "OpenRouter could not be reached for transcription.",
     "Check your connection and retry."),
    (("transcription request rejected by provider",),
     "OpenRouter rejected the transcription audio request.",
     "The selected model may not support WAV audio and word timestamps. In Advanced mode, choose a timestamp-capable model such as Whisper Large V3 or MAI Transcribe 2."),
    (("transcription response lacked word timestamps",),
     "OpenRouter returned a transcript without word timestamps.",
     "Choose a transcription model with word timestamps in Advanced mode, such as Whisper Large V3 or MAI Transcribe 2, or retry using a preset."),
    (("transcription response was invalid", "transcription response was too large"),
     "OpenRouter returned an unusable transcription response.",
     "Retry the run. If it persists, report this run so the provider response can be investigated."),
    (("audio extraction failed", "audio duration could not be determined", "transcription audio preparation failed"),
     "BridgeClip could not prepare this video's audio for transcription.",
     "Run Settings → System check. If the tools are ready, report this run with its failure code."),
    (("transcription audio chunk exceeded the size limit",),
     "The transcription audio exceeded BridgeClip's size limit.",
     "Set a shorter start and end time, or report this run so the chunk size can be adjusted."),
    (("transcription failed",),
     "Audio transcription failed.",
     "Check that the video has a playable audio track, then retry."),
    (("video render took too long",),
     "Making the clips took too long, so none was finished.",
     "Close other programs that use the processor, then press Continue."),
    (("video render failed",),
     "Clip rendering failed.",
     "Run Settings → System check. If all tools are ready, report this run so the render can be diagnosed."),
    (("http error 403", "sign in to confirm", "blocking this request"),
     "The video service refused the download.",
     "Update BridgeClip and retry. If it keeps happening, download the video yourself and clip it as a local file."),
    (("video unavailable", "private video", "members-only", "has been removed", "not available in your country"),
     "This video is private, removed or unavailable in your region.",
     "Check the link opens in a signed-out browser window, or clip a local file instead."),
    (("exceeds maximum allowed duration",),
     "This video is longer than BridgeClip can process.",
     "Choose a shorter source video, or trim a downloaded file before adding it."),
    (("insufficient credits for jev review",),
     "OpenRouter ran out of credits during Jev review; no clips were exported.",
     "Add OpenRouter credits or raise your key's limit, then re-run. To clip without review, turn off Jev review in Settings → TypeSafe Jev."),
    (("insufficient credit for the ai review",),
     "Your AI provider ran out of credit during the AI review; no clips were exported.",
     "Add credit or choose another model in Settings → AI & transcription, then re-run. To clip without review, turn off the review in Settings → TypeSafe Jev."),
    (("the ai review was unavailable for every candidate",),
     "The AI review was unavailable, so no clips were exported.",
     "Your model did not answer the review questions in a usable form. Use Test connection in Settings → AI & transcription, try a stronger model, or turn off the review in Settings → TypeSafe Jev and re-run."),
    (("jev review was unavailable for every candidate",),
     "Jev review was unavailable, so no clips were exported.",
     "This does not mean the video has no suitable clips. Retry later, or turn off Jev review in Settings → TypeSafe Jev and re-run to clip without it."),
    (("too long for the review to read",),
     "The clips were too long for Jev review to read, so no clips were exported.",
     "This does not mean the video has no suitable clips. Choose a shorter clip length, or turn off Jev review in Settings → TypeSafe Jev and re-run."),
    (("had no speech to review",),
     "Jev review had no speech to read, so no clips were exported.",
     "Jev review judges what is said. To clip moments without speech, turn off Jev review in Settings → TypeSafe Jev and re-run."),
    (("review could not finish",),
     "Clip review could not finish; no clips were exported.",
     "A review or repair response was incomplete, unavailable, or hit a limit. This does not mean the video has no suitable clips. Inspect transcript & edits in Jobs for the failed requests, then retry."),
    (("no clips passed the coherence review", "clip omitted:"),
     "No clips passed the coherence review.",
     "Inspect transcript & edits in Jobs to see which context, ending, title or cut checks failed. No clip was forced."),
    (("no moments matched the clip request",),
     "No moments matched what you asked to clip.",
     "Try describing it more broadly, or leave What to clip blank to get the best moments. Inspect transcript & edits in Jobs shows the planner's explanation."),
    (("shorter than the shortest clip length",),
     "This video is shorter than the clip length you chose.",
     "Pick a shorter clip length. If you set a start and end time, widen the range."),
    (("no speech and no visible change",),
     "BridgeClip found no speech and no visible change in this video, or in the part you chose.",
     "Clips are cut around what is said or shown. Check that the file has its sound track and is not a still picture."),
    (("no speech and too few visual moments",),
     "BridgeClip found no speech and too few visual moments in this video, or in the part you chose.",
     "Clips are cut around what is said or shown. Check that the file has its sound track. If you set a start and end time, widen the range, or pick a shorter clip length."),
    (("the planner returned no clip candidates",),
     "The planner returned no clip candidates.",
     "Open Inspect transcript & edits in Jobs and check the planner response for its explanation. The video may still contain suitable clips; this is not a rendering or system-check failure."),
    (("playlist or channel",),
     "This link is a playlist or channel, not a single video.",
     "Paste the link of one video."),
    (("duration is unavailable", "video is live or upcoming"),
     "This video is live or not yet available.",
     "Wait until the stream has ended and the saved video is ready, then retry."),
    # The engine's fixed download reasons (error_policy.DOWNLOAD_ERRORS, BUG-028).
    (("exceeds the 20 gb source limit",),
     "This video is larger than 20 GB.",
     "Use a smaller or lower-resolution copy of the video."),
    (("local video file was not found",),
     "BridgeClip couldn't find this video file.",
     "It may have been moved, renamed or deleted. Add it again from where it is now."),
    (("video file could not be read",),
     "BridgeClip couldn't read this video file.",
     "Check that it plays in a video player. If it does, convert it to MP4 and add it again."),
    (("video link returned an error",),
     "The video link returned an error.",
     "Check that the link opens in a browser. A link that expires has to be copied again."),
    (("video link could not be reached",),
     "BridgeClip couldn't reach the video link.",
     "Check your internet connection and that the link opens in a browser, then retry."),
    (("no clip-worthy moments",),
     "BridgeClip couldn't find any clips in this video.",
     "No clear spoken or visual moment met the selected clip length. If you set a start and end time, widen it or pick a shorter clip length."),
    (("out of credits", "quota exceeded"),
     "Your OpenRouter key is out of credits.",
     "Add credits on the Credits page at openrouter.ai, or raise the key's limit on its Keys page."),
    (("(401)", "status_code: 401", "unauthorized", "invalid api key", "invalid_api_key"),
     "An API key was rejected.",
     "Check your OpenRouter key in Settings."),
    (("timed out", "connection", "name resolution", "network is unreachable"),
     "A network request failed.",
     "Check your internet connection and retry."),
    (("video download failed",),
     "The video could not be downloaded.",
     "Check the link opens in a browser and your connection works, then retry. You can also clip a local file instead."),
)


def missing_configuration(settings, transcribes: bool = True, reviews: bool = False) -> list[str]:
    """Names of the settings the chosen providers need but do not have.

    A run that continues from a saved transcript does not transcribe, so it
    needs nothing for transcription.
    """
    provider = getattr(settings, "ai_provider", "openrouter")
    missing: list[str] = []
    if provider == "gemini":
        if not getattr(settings, "gemini_api_key", None):
            missing.append("GEMINI_API_KEY")
    elif provider == "openai-compatible":
        if not getattr(settings, "openai_compatible_url", None):
            missing.append("OPENAI_COMPATIBLE_URL")
        if not getattr(settings, "openai_compatible_model", None):
            missing.append("OPENAI_COMPATIBLE_MODEL")
    elif provider == "agy-plan":
        if not getattr(settings, "agy_plan_runner", None):
            missing.append("AGY_PLAN_RUNNER")
    elif provider == "claude-plan":
        if not getattr(settings, "claude_plan_runner", None):
            missing.append("CLAUDE_PLAN_RUNNER")
    elif not settings.openrouter_api_key:
        missing.append("OPENROUTER_API_KEY")
    # Gemini Decision reviews every run's clips when it is on (after Jev where Jev runs, alone otherwise), with the Gemini key.
    if (getattr(settings, "gemini_decision_enabled", False) and not getattr(settings, "gemini_api_key", None)
            and "GEMINI_API_KEY" not in missing):
        missing.append("GEMINI_API_KEY")
    if not transcribes:
        return missing
    source = getattr(settings, "transcription_source", "cloud")
    if source == "local":
        if getattr(settings, "local_whisper_mode", "builtin") == "server" and not getattr(settings, "local_whisper_url", None):
            missing.append("LOCAL_WHISPER_URL")
    elif source == "endpoint":
        # The person's own transcription service; its key is optional.
        if not getattr(settings, "transcription_endpoint_url", None):
            missing.append("TRANSCRIPTION_ENDPOINT_URL")
        if not getattr(settings, "transcription_endpoint_model", None):
            missing.append("TRANSCRIPTION_ENDPOINT_MODEL")
    elif source == "gemini":
        # Gemini transcription uses the Gemini key, the same one Gemini planning uses; never OpenRouter's.
        if not getattr(settings, "gemini_api_key", None) and "GEMINI_API_KEY" not in missing:
            missing.append("GEMINI_API_KEY")
    elif not settings.openrouter_api_key and "OPENROUTER_API_KEY" not in missing:
        missing.append("OPENROUTER_API_KEY")
    return missing


def describe_failure(error: object) -> dict:
    """Map an engine error to a safe, actionable message and hint."""
    text = str(error or "").lower()
    for markers, message, hint in FAILURES:
        if any(marker in text for marker in markers):
            return {"message": message, "hint": hint}
    return {"message": "The clipping pipeline failed.", "hint": "Check System check and retry. If it persists, report the steps that reproduce it."}


def reserve_stdout_for_protocol() -> None:
    """Keep stdout for JSON lines and send all other output to stderr.

    yt-dlp progress bars and FFmpeg children write to stdout. A partial line
    (no newline) glues itself to the next JSON message, and Electron then
    drops that message as non-JSON.
    """
    global _protocol
    _protocol = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)


def emit(msg: dict) -> None:
    """Write a JSON line to the protocol stream for Electron to read."""
    stream = _protocol or sys.stdout
    try:
        stream.write(json.dumps(msg) + "\n")
        stream.flush()
    except OSError:
        # Nobody reads the protocol any more: the app has gone. The pipeline would only log this
        # and carry on spending (BUG-033).
        if _tied:
            _app_gone()
        raise


def stdin_stays_open(mode: int) -> bool:
    """Electron's stdin: a pipe on Windows, one end of a socketpair on macOS and Linux (libuv).

    A config file redirected to stdin is at its end already, and a terminal never closes like that.
    """
    return stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode)


def tie_to_app() -> None:
    """End this worker, and the processes it starts, when BridgeClip goes away (BUG-033).

    Electron writes the config and keeps stdin open; the operating system closes it when the app
    ends in any way, a crash or End task included. On Windows the worker also joins a job that ends
    its ffmpeg and yt-dlp children when it ends. Children get an empty stdin, as before.
    """
    global _tied, _job
    if sys.platform == "win32":
        # A safety net: the job still runs, and still ends with the app, without it.
        try:
            from clip_engine.process_tie import kill_on_close_job
            _job = kill_on_close_job()
        except Exception:
            _job = None
        if _job is None:
            logger.warning("Could not tie the worker's child processes to it")
    watch = os.dup(0)
    empty = os.open(os.devnull, os.O_RDONLY)
    os.dup2(empty, 0)
    os.close(empty)
    _tied = True
    threading.Thread(target=_end_at_eof, args=(watch,), name="app-watch", daemon=True).start()


def _end_at_eof(fd: int) -> None:
    """Electron writes nothing after the config, so the read ends only when the app has gone."""
    try:
        while os.read(fd, 1024):
            pass
    except OSError:
        pass
    _app_gone()


def _app_gone() -> None:
    """End now: there is no one left to report to."""
    logger.warning("BridgeClip closed while this job ran; stopping it")
    if sys.platform != "win32" and os.getpgid(0) == os.getpid():
        # Started detached, the worker leads its own process group: this ends its children with it.
        try:
            os.killpg(os.getpid(), signal.SIGKILL)
        except OSError:
            pass
    os._exit(1)


def progress_callback(progress) -> None:
    """Forward pipeline progress as JSON-line."""
    emit({
        "type": "progress",
        "status": progress.status.value if hasattr(progress.status, 'value') else str(progress.status),
        "percent": progress.progress_percent,
        "step": progress.current_step,
        "clips_done": progress.clips_completed,
        "clips_total": progress.total_clips,
        "stages": getattr(progress, "stages", None),
        "diagnostics": getattr(progress, "diagnostics", None),
    })


async def run(config: dict) -> bool:
    """Run the clipping pipeline with the given config."""
    config = validate_config(config)
    # Configure before BridgeClip imports: settings are cached by the engine.
    os.environ["LOCAL_MODE"] = "true"
    if config.get("output_dir"):
        os.environ["LOCAL_OUTPUT_DIR"] = config["output_dir"]
    # Downloads use the user's own connection. A developer's BridgeClip .env can
    # hold the server's proxy pool, and environment variables beat .env values.
    os.environ["YTDLP_PROXIES"] = ""
    os.environ["YTDLP_PROXY"] = ""
    # yt-dlp otherwise imports plugin code from config folders, including
    # /etc/yt-dlp, which Windows resolves to C:\etc (creatable by any user).
    os.environ["YTDLP_NO_PLUGINS"] = "1"
    os.environ["LAYOUT_VISION_ENABLED"] = "true" if config["layout_vision_enabled"] else "false"
    os.environ["CLIPPING_MODE"] = config.get("clipping_mode", "quality")
    if config.get("clipping_mode", "quality") == "economy":
        # Each job has its own bridge process, so model choices cannot leak to
        # another queued or concurrent run. Do not fall back to higher-cost planners.
        os.environ["PLANNER_MODEL"] = "z-ai/glm-5.3-flash"
        os.environ["EDITORIAL_REPAIR_MODEL"] = "google/gemini-3.8-flash"
        os.environ["PLANNER_FALLBACK_MODELS"] = ""
        os.environ["LAYOUT_VISION_ENABLED"] = "false"
    elif config.get("clipping_mode") == "advanced":
        os.environ["PLANNER_MODEL"] = config["planner_model"]
        os.environ["PLANNER_FALLBACK_MODELS"] = ""
        if config.get("transcription_model"):
            os.environ["ADVANCED_TRANSCRIPTION_MODEL"] = config["transcription_model"]
        os.environ["PLANNER_MAX_OUTPUT_TOKENS"] = str(config.get("planner_max_output_tokens", 32000))
        os.environ["PLANNER_SUPPORTS_IMAGES"] = str(config.get("planner_supports_images", False)).lower()
        for name in ("planner_input_price", "planner_output_price"):
            if config.get(name) is not None:
                os.environ[name.upper()] = str(config[name])

    from network_guard import install as install_network_guard
    install_network_guard()

    from clip_engine.logging_safety import install_safe_logging
    install_safe_logging()

    from clip_engine.bridge_contract import BRIDGE_CONTRACT_VERSION
    if config["contract_version"] != BRIDGE_CONTRACT_VERSION:
        emit({"type": "error", "message": "The bundled clipping engine is incompatible with this BridgeClip version."})
        return False

    from clip_engine.config import get_settings, get_caption_preset
    from clip_engine.services.ai_clipping_pipeline import (
        AIClippingPipeline,
        ClippingJobRequest,
        JobStatus,
    )

    settings = get_settings()

    # A whole saved transcript skips transcription; a partial one (a run that stopped part-way) transcribes the rest.
    resume = config.get("resume_transcript")
    missing = missing_configuration(settings, transcribes=not resume or os.path.basename(str(resume)) == PARTIAL_TRANSCRIPT,
                                    reviews=config.get("workflow") == "review" or bool(getattr(settings, "jev_enabled", False)))
    if missing:
        prefix = "API keys" if all(m.endswith("_KEY") for m in missing) else "configuration"
        emit({"type": "error", "message": f"Missing required {prefix}: {', '.join(missing)}"})
        return False

    caption_style = None
    preset_name = config.get("caption_preset", "pop")
    if config.get("include_captions", True):
        try:
            caption_style = get_caption_preset(preset_name)
        except ValueError:
            try:
                caption_style = get_caption_preset("pop")
            except ValueError:
                pass

    duration_ranges = config.get("duration_ranges")

    video_source = config.get("video_url", "")
    if os.path.isfile(video_source):
        video_source = os.path.abspath(video_source)

    banner_channel_url = config.get("banner_channel_url")
    request = ClippingJobRequest(
        video_url=video_source,
        workflow=config.get('workflow', 'automatic'),
        caption_preset=preset_name,
        job_id=config.get("job_id"),
        max_clips=config.get("max_clips"),
        auto_clip_count=config.get("auto_clip_count", True),
        duration_ranges=duration_ranges,
        aspect_ratio=config.get("aspect_ratio", "9:16"),
        layout_style=config.get("layout_style") or "auto",
        debug_capture=config.get("debug_capture", False),
        pacing=config.get("pacing") or "tight",
        video_speed=config.get("video_speed", 1.0),
        include_captions=config.get("include_captions", True),
        caption_style=caption_style,
        include_title=config.get("include_title", True),
        start_time_seconds=config.get("start_time_seconds"),
        end_time_seconds=config.get("end_time_seconds"),
        banner_platform=config.get("banner_platform"),
        banner_channel_url=banner_channel_url,
        keyterms=config.get("keyterms") or None,
        clip_request=config.get("clip_request"),
        resume_transcript_path=config.get("resume_transcript"),
        chat_path=config.get("chat_file"),
    )

    emit({
        "type": "progress",
        "status": "pending",
        "percent": 0,
        "step": "Starting pipeline...",
        "clips_done": 0,
        "clips_total": 0,
    })

    pipeline = AIClippingPipeline(progress_callback=progress_callback)
    start = time.monotonic()
    result = await pipeline.process_video(request)
    elapsed = time.monotonic() - start

    if result.status == JobStatus.COMPLETED and result.output:
        from dataclasses import asdict
        output_data = asdict(result.output)
        emit({
            "type": "result",
            "status": "completed",
            "job_id": result.job_id,
            "processing_time_seconds": elapsed,
            "output": output_data,
        })
        return True
    failure_code = getattr(result, "failure_code", None)
    failure_stage = getattr(result, "failure_stage", None)
    http_status = getattr(result, "http_status", None)
    diagnostic = {}
    if isinstance(failure_code, str) and re.fullmatch(r"[a-z]+(?:[._][a-z]+)*", failure_code) and len(failure_code) <= 64:
        diagnostic["code"] = failure_code
    if failure_stage in {"setup", "download", "transcription", "planning", "rendering", "saving", "uploading"}:
        diagnostic["stage"] = failure_stage
    if type(http_status) is int and 100 <= http_status <= 599:
        diagnostic["http_status"] = http_status
    emit({"type": "error", **describe_failure(result.error), **diagnostic})
    return False


def validate_config(config: object) -> dict:
    """Reject malformed bridge requests before loading the engine or writing files."""
    if not isinstance(config, dict):
        raise ValueError("Config must be a JSON object")
    if type(config.get("contract_version")) is not int or config["contract_version"] != 4:
        raise ValueError("Unsupported clipping engine contract version")
    if type(config.get("layout_vision_enabled")) is not bool:
        raise ValueError("layout_vision_enabled must be a boolean")
    job_id = config.get("job_id")
    if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", job_id):
        raise ValueError("A valid job_id is required")
    source = config.get("video_url")
    if not isinstance(source, str) or not source.strip() or len(source) > 8192:
        raise ValueError("A video source is required")
    if not os.path.isfile(source):
        try:
            url = urlsplit(source)
            if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password:
                raise ValueError()
        except ValueError:
            raise ValueError("Video source must be a local file or HTTP(S) URL") from None
    output = config.get("output_dir")
    if output is not None and (not isinstance(output, str) or not os.path.isabs(output) or "\0" in output):
        raise ValueError("Output directory must be an absolute path")
    for field in ("include_captions", "include_title", "auto_clip_count", "layout_vision_enabled", "debug_capture"):
        if field in config and not isinstance(config[field], bool):
            raise ValueError(f"{field} must be a boolean")
    if config.get('workflow', 'automatic') not in ('automatic', 'review'):
        raise ValueError('Invalid workflow')
    count = config.get("max_clips")
    if count is not None and (type(count) is not int or not 1 <= count <= 100):
        raise ValueError("max_clips must be between 1 and 100")
    if config.get("aspect_ratio", "9:16") not in ("9:16", "16:9"):
        raise ValueError("Invalid aspect ratio")
    if config.get("layout_style", "auto") not in ("auto", "fill", "fit"):
        raise ValueError("Invalid layout style")
    if config.get("pacing", "tight") not in ("tight", "natural"):
        raise ValueError("Invalid pacing")
    speed = config.get("video_speed", 1.0)
    if type(speed) not in (int, float) or not 1 <= speed <= 2:
        raise ValueError("Video speed must be between 1x and 2x")
    if config.get("clipping_mode", "quality") not in ("quality", "economy", "advanced"):
        raise ValueError("Invalid clipping mode")
    resume = config.get("resume_transcript")
    if resume is not None and (
        not isinstance(resume, str) or len(resume) > 4096 or "\0" in resume
        or not os.path.isabs(resume) or os.path.basename(resume) not in ("transcript.json", PARTIAL_TRANSCRIPT)
    ):
        raise ValueError("Invalid saved transcript")
    partial = resume is not None and os.path.basename(resume) == PARTIAL_TRANSCRIPT
    # Main copies the chosen chat file into the run folder under one of these names.
    chat = config.get("chat_file")
    if chat is not None and (
        not isinstance(chat, str) or len(chat) > 4096 or "\0" in chat
        or not os.path.isabs(chat) or os.path.basename(chat) not in ("chat.json", "chat.json.gz")
    ):
        raise ValueError("Invalid chat file")
    # Local Whisper, the person's own endpoint, Gemini, or a whole saved transcript means no OpenRouter transcription model is used.
    local_transcription = os.environ.get("TRANSCRIPTION_SOURCE") in ("local", "endpoint", "gemini") or (resume is not None and not partial)
    for field in ("planner_model", "transcription_model"):
        if config.get("clipping_mode") == "advanced":
            value = config.get(field)
            if field == "transcription_model" and local_transcription and value is None:
                continue
            if not isinstance(value, str) or len(value) > 120 or not re.fullmatch(r"~?[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*", value):
                raise ValueError("Choose both models in Advanced mode")
        elif field in config:
            raise ValueError("Custom models require Advanced mode")
    if "planner_max_output_tokens" in config and (type(config["planner_max_output_tokens"]) is not int or not 1 <= config["planner_max_output_tokens"] <= 32000):
        raise ValueError("Invalid planner output limit")
    if "planner_supports_images" in config and type(config["planner_supports_images"]) is not bool:
        raise ValueError("Invalid planner image capability")
    for field in ("planner_input_price", "planner_output_price"):
        value = config.get(field)
        if value is not None and (type(value) not in (int, float) or not 0 <= value <= 1000):
            raise ValueError("Invalid planner price")
    keyterms = config.get("keyterms")
    if keyterms is not None and (
        not isinstance(keyterms, list) or len(keyterms) > 1000 or
        any(not isinstance(term, str) or not term.strip() or len(term) > 49 for term in keyterms)
    ):
        raise ValueError("Invalid keyterms")
    clip_request = config.get("clip_request")
    if clip_request is not None and (
        not isinstance(clip_request, str) or not clip_request.strip() or len(clip_request) > 1000 or "\0" in clip_request
    ):
        raise ValueError("Invalid clip request")
    ranges = config.get("duration_ranges")
    if ranges is not None and (
        not isinstance(ranges, list) or len(ranges) > len(DURATION_RANGE_IDS) or
        any(item not in DURATION_RANGE_IDS for item in ranges)
    ):
        raise ValueError("Invalid clip duration")
    banner_channel_url = config.get("banner_channel_url")
    if banner_channel_url is not None and (not isinstance(banner_channel_url, str) or len(banner_channel_url) > 8192 or "\x00" in banner_channel_url):
        raise ValueError("Invalid banner URL")
    return config


def main(watch_app: bool = False) -> int:
    """Run one job. watch_app: tie the worker to the app (serve() only; in-process callers never)."""
    if len(sys.argv) > 2:
        emit({"type": "error", "message": "Pass JSON config on stdin."})
        return 1
    from_stdin = len(sys.argv) != 2
    try:
        # Legacy CLI argument remains accepted; Electron uses stdin to keep
        # private source URLs out of process listings. Bound either transport.
        # Electron writes UTF-8. Text-mode stdin would decode it with the Windows ANSI code
        # page (cp1252 on most systems), garbling non-ASCII file names and clip requests.
        # One line: Electron keeps stdin open after it (BUG-033).
        raw = sys.stdin.buffer.readline(4 * 65536 + 4).decode("utf-8") if from_stdin else sys.argv[1]
        if len(raw) > 65536:
            raise ValueError("Config too large")
        config = validate_config(json.loads(raw))
    except (ValueError, TypeError):
        emit({"type": "error", "message": "Invalid clipping configuration."})
        return 1
    if watch_app and from_stdin and stdin_stays_open(os.fstat(0).st_mode):
        tie_to_app()
    try:
        return 0 if asyncio.run(run(config)) else 1
    except KeyboardInterrupt:
        emit({"type": "error", "message": "Pipeline cancelled by user"})
        return 130
    except Exception as error:
        # Provider exceptions can include request URLs, credentials and local paths.
        logger.error("Bridge runner failed (%s)", type(error).__name__)
        emit({"type": "error", "message": "The clipping engine failed. Check your setup and retry."})
        return 1


def serve() -> int:
    """The worker as Electron starts it: stdout kept for the protocol, and tied to the app."""
    reserve_stdout_for_protocol()
    return main(watch_app=True)


if __name__ == "__main__":
    sys.exit(serve())
