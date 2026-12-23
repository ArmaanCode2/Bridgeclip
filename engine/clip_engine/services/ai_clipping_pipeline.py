"""
AI Clipping Pipeline - Orchestrator for the AI clipping workflow.

Pipeline stages:
1. Video download (YouTube via yt-dlp, S3, or direct URL)
2. Source context and web research
3. Audio extraction and transcription (MAI Transcribe 2 through OpenRouter)
4. Intelligence planning (frontier LLM via OpenRouter)
5. Clip rendering (smart per-shot 9:16 framing with captions)
6. S3 upload (parallel uploads)
"""

import asyncio
import errno
import json
import logging
import os
import re
import shutil
import tempfile
import time
import uuid
from dataclasses import asdict, dataclass, replace
from enum import Enum
from typing import Any, Callable, Iterable, Optional

from clip_engine.config import CaptionStyle, LayoutStyle, get_settings, is_longform, resolve_clip_duration_bounds
from clip_engine.services.video_speed import validate_video_speed
from clip_engine.services.ai_client import active_model, provider_of, uses_openrouter
from clip_engine.error_policy import NoClipCandidatesError, NoRequestedMomentsError, is_disk_full, safe_failure_code, safe_processing_error
from clip_engine.services.plan_parts import PLAN_PARTS_NAME, PlanParts
from clip_engine.services.source_context import SourceContextService, context_for_prompt, saved_context, transcription_terms
from clip_engine.services.editorial_evidence import discovery_feedback, overlaps
from clip_engine.services.model_judge import judge_for, judge_model
from clip_engine.services.coherence_review import MAX_CUTS, CoherenceReviewer, CoherenceRejected, gemini_review_line, gemini_review_summary, no_approved_clips_message, turned_down_unreachable
from clip_engine.services.editorial_context import analyze_reactions, empty_report, repair_context_boundaries
from clip_engine.services.editorial_vision import EditorialVision
from clip_engine.services.editorial_review import protect_acknowledgments, review_duplicate_candidates, editorial_summary
from clip_engine.services.chat_signals import (
    CLIP_GAP_MS,
    MAX_FAILED_CHECKS_IN_A_ROW,
    NOT_ON_SCREEN,
    analyze_chat,
    chat_summary,
    chat_window,
    check_limit,
    clip_chat,
    covers_moment,
    fails_every_request,
    stop_reason,
    frame_times,
    match_spikes,
    near_clip,
    picker_reactions,
    planner_moment,
    protected_interval,
    spikes_to_check,
)
from clip_engine.services.intelligence_planner import (
    MAX_CLIP_REQUEST_CHARS,
    ClipPlanResponse,
    ClipPlanSegment,
    IntelligencePlannerService,
    PlanningApiCosts,
    range_too_short,
)
from clip_engine.services.memory_monitor import (
    force_gc,
    log_memory_usage,
)
from clip_engine.services.media_process import MediaProcessError, MediaTimeoutError
from clip_engine.services.rendering_service import (
    RenderRequest,
    RenderResult,
    RenderTimeoutError,
    RenderingError,
    RenderingService,
)
from clip_engine.services import claude_plan
from clip_engine.services.clip_editor import language_for_fillers
from clip_engine.services.claude_plan import raise_if_stopped
from clip_engine.services.s3_upload_service import (
    ClipArtifact,
    JobOutput,
    S3UploadService,
    UploadResult,
)
from clip_engine.services.transcription_service import (
    GEMINI_CHUNK_SECONDS,
    PARTIAL_TRANSCRIPT_NAME,
    TRANSCRIPTION_CHUNK_SECONDS,
    NoAudioTrackError,
    TranscriptionResult,
    TranscriptionService,
    is_partial_transcript,
    join_after,
    load_partial_transcript,
    load_saved_transcript,
)
from clip_engine.services.picture_strips import StripMaker
from clip_engine.services.sound_reactions import picker_sound_reactions, scan as listen_for_reactions, summary as sound_summary
from clip_engine.services.visual_clip_sampling import has_visual_change, sample_frames_at, sample_visual_planning_frames
from clip_engine.services.video_downloader import (
    DownloadResult,
    VideoDownloaderService,
)
from clip_engine.services.webhook_service import (
    WebhookService,
    get_webhook_service,
)

logger = logging.getLogger(__name__)

# With Jev and a range, reactions are listened for this far past the range (its picks may reach past it).
JEV_LISTEN_MARGIN_SECONDS = 300

# One search for overlooked moments after the first review adds at most this many candidates.
SECOND_PASS_CLIPS = 8
# The most candidates one job records in edit_audit.json: 100 moments, one boundary alternative for each
# (Jev), SECOND_PASS_CLIPS and up to 15 chat clips make 223. The app refuses a longer list, so this is
# the same number as MAX_AUDIT_CANDIDATES in src/shared/editorial.ts (BUG-109; it was 128).
MAX_AUDIT_CANDIDATES = 256


class JobStatus(str, Enum):
    """Status of an AI clipping job."""

    PENDING = "pending"
    DOWNLOADING = "downloading"
    CONTEXTUALIZING = "contextualizing"
    TRANSCRIBING = "transcribing"
    PLANNING = "planning"
    RENDERING = "rendering"
    UPLOADING = "uploading"
    COMPLETED = "completed"
    FAILED = "failed"


@dataclass
class ClippingJobRequest:
    """Request to process a video for AI clipping."""

    video_url: str
    job_id: Optional[str] = None
    external_job_id: Optional[str] = None
    owner_user_id: Optional[str] = None
    max_clips: Optional[int] = None
    auto_clip_count: bool = True
    # Explicit bounds; selected duration_ranges take precedence and the
    # planner falls back to 15-90 s (see resolve_clip_duration_bounds).
    min_clip_duration_seconds: Optional[int] = None
    max_clip_duration_seconds: Optional[int] = None
    duration_ranges: Optional[list[str]] = None
    target_platform: str = "tiktok"
    include_captions: bool = True
    caption_style: Optional[CaptionStyle] = None
    # Title card over the top of each rendered clip.
    include_title: bool = True
    callback_url: Optional[str] = None
    start_time_seconds: Optional[float] = None
    end_time_seconds: Optional[float] = None
    banner_platform: Optional[str] = None
    banner_channel_url: Optional[str] = None
    aspect_ratio: str = "9:16"
    keyterms: Optional[list[str]] = None
    # The user's description of the moments to clip; None picks the best moments.
    clip_request: Optional[str] = None
    layout_style: str = LayoutStyle.AUTO
    debug_capture: bool = False
    # "tight" cuts dead air and filler words; "natural" keeps original timing.
    pacing: str = "tight"
    video_speed: float = 1.0
    workflow: str = 'automatic'
    caption_preset: str = 'pop'
    # transcript.json from an earlier run of the same video; when set, it replaces transcription.
    resume_transcript_path: Optional[str] = None
    # A TwitchDownloader chat file for this VOD; when set, the chat check runs before rendering.
    chat_path: Optional[str] = None

    def __post_init__(self):
        validate_video_speed(self.video_speed)
        # Blank means no request, so the run and its no-match error agree with the planner.
        self.clip_request = (self.clip_request or '').strip()[:MAX_CLIP_REQUEST_CHARS] or None
        if self.job_id is None:
            self.job_id = str(uuid.uuid4())
        if not isinstance(self.job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", self.job_id):
            raise ValueError("Invalid job ID")


@dataclass
class ClippingJobProgress:
    """Progress update for a clipping job."""

    job_id: str
    status: JobStatus
    progress_percent: float
    current_step: str
    clips_completed: int = 0
    total_clips: int = 0
    error: Optional[str] = None
    stages: Optional[list[dict]] = None
    diagnostics: Optional[dict] = None


@dataclass
class ClippingJobResult:
    """Final result of a clipping job."""

    job_id: str
    status: JobStatus
    output: Optional[JobOutput] = None
    error: Optional[str] = None
    processing_time_seconds: float = 0
    failure_code: Optional[str] = None
    failure_stage: Optional[str] = None
    http_status: Optional[int] = None


# Waiting out the review breaker's cool-down before reviewing again (BUG-040); tests move a test clock instead.
_cooldown_wait = asyncio.sleep


def empty_plan_error(request: "ClippingJobRequest", plan: Optional[ClipPlanResponse]) -> NoClipCandidatesError:
    """A run with no candidates: the planner's reason when it stopped before any request (BUG-031)."""
    reason = getattr(plan, "empty_reason", None) if plan is not None and not plan.segments else None
    if reason:
        return NoClipCandidatesError(reason)
    return NoRequestedMomentsError() if request.clip_request else NoClipCandidatesError()


def render_count(made: int, total: int, failed: int = 0, rejected: int = 0) -> str:
    """The clips made so far, with those that failed or were left out named as such (BUG-204)."""
    text = f"{made} of {total} clip{'s' if total != 1 else ''} made"
    if failed:
        text += f", {failed} failed"
    if rejected:
        text += f", {rejected} left out by the review"
    return text


# Free space the output drive must have before anything is paid for: about ten one-minute clips.
MIN_OUTPUT_FREE_BYTES = 300 * 1024 * 1024
# The editor's preview: about 3 Mbps, and half as much again above 31 fps (capture_framing_source).
PREVIEW_BYTES_PER_SECOND = 400_000
# The review checks each cut of a clip and then the whole clip, once or twice, with two questions each time.
REVIEW_QUESTIONS_PER_CLIP = MAX_CUTS + 4
MAX_REVIEW_QUESTIONS = 1024


def grow_review_allowance(service: Any, clips: int) -> None:
    """Room for the final review of every clip that will be made (BUG-281).

    One allowance for the whole run ran out partway through a larger one, and from then on every cut
    was put back. It stays bounded, since on OpenRouter each question is a paid request.
    """
    before = service.max_requests
    wanted = min(MAX_REVIEW_QUESTIONS, service.requests + REVIEW_QUESTIONS_PER_CLIP * clips)
    if before and wanted > before:
        service.token_budget = service.token_budget * wanted // before
        service.max_requests = wanted


def render_failure_reason(error: BaseException) -> str:
    """Why a clip could not be made, as one of the few words the app explains; never FFmpeg's own text."""
    if is_disk_full(error):
        return "disk_full"
    if isinstance(error, (TimeoutError, MediaTimeoutError, RenderTimeoutError)):
        return "timeout"
    return "render" if isinstance(error, (RenderingError, MediaProcessError)) else "other"


def save_failure_reason(error: BaseException) -> str:
    """Why a finished clip could not be put into the output folder, in the same few words."""
    return "disk_full" if is_disk_full(error) else "save"


class AIClippingPipeline:
    """
    Pipeline for AI-powered video clipping.

    Orchestrates: download -> source context -> transcribe -> plan -> render (smart framing) -> upload
    """

    def __init__(
        self,
        progress_callback: Optional[Callable[[ClippingJobProgress], None]] = None,
        webhook_service: Optional[WebhookService] = None,
    ):
        self.settings = get_settings()
        self.progress_callback = progress_callback
        self.webhook_service = webhook_service or get_webhook_service()

        self.video_downloader = VideoDownloaderService()
        self.transcription_service = TranscriptionService()
        self.source_context_service = SourceContextService(self.settings)
        self.intelligence_planner = IntelligencePlannerService()
        self.rendering_service = RenderingService()
        self.s3_upload_service = S3UploadService()
        self.local_mode = self.settings.local_mode

        self._current_callback_url: Optional[str] = None
        self._current_external_job_id: Optional[str] = None
        self._current_owner_user_id: Optional[str] = None

    def _review_costs(self, clip_plan: ClipPlanResponse, total: float) -> dict:
        """The costs of a Review & edit run. A plan's section (Claude or Google) lets Run stats say it was included."""
        costs = {'total_estimated_cost_usd': total, 'cost_incomplete': True}
        if provider_of(self.settings) in ('claude-plan', 'agy-plan') and clip_plan.api_costs:
            costs['planning'] = asdict(clip_plan.api_costs)
        return costs

    async def process_video(
        self,
        request: ClippingJobRequest,
    ) -> ClippingJobResult:
        """
        Process a video through the full AI clipping pipeline.

        Pipeline: download -> source context -> transcribe -> plan -> render (smart framing) -> upload
        """
        from .job_progress import StageProgress
        self._stage_progress = StageProgress(request.workflow == 'review')
        from .run_diagnostics import CURRENT, RunDiagnostics
        self._diagnostics = RunDiagnostics()
        self._last_live_progress = None
        loop = asyncio.get_running_loop()
        start_time = time.time()
        job_id = request.job_id
        jev_enabled = request.workflow == 'review' or getattr(self.settings, 'jev_enabled', False)
        # Jev on OpenRouter; with Gemini or a custom endpoint, the person's own model asks the same questions.
        editorial_service = judge_for(self.settings, enabled=jev_enabled)
        coherence_service = judge_for(self.settings, enabled=jev_enabled, max_requests=256, token_budget=1536000)
        work_dir = os.path.join(self.settings.temp_directory, job_id)
        stage_timings: dict[str, float] = {}
        stage_memory_mb: dict[str, float] = {}
        clip_render_durations_seconds: list[float] = []
        clip_upload_durations_seconds: list[float] = []
        clip_layouts: list[dict] = []
        clip_trace_paths: dict[int, str] = {}
        clip_durations_ms: dict[int, int] = {}
        layout_vision_cost = 0.0
        peak_rss_mb = 0.0
        transcription_status = "available"
        visual_frames = []
        saved_local_output: Optional[JobOutput] = None
        current_stage = "setup"
        edit_audit = None

        def capture_memory(stage_name: str) -> dict[str, float]:
            nonlocal peak_rss_mb
            mem = log_memory_usage(stage_name, job_id)
            rss = float(mem.get("rss", 0.0) or 0.0)
            stage_memory_mb[stage_name] = rss
            peak_rss_mb = max(peak_rss_mb, rss)
            return mem

        capture_memory("job_start")

        self._current_callback_url = request.callback_url
        self._current_external_job_id = request.external_job_id
        self._current_owner_user_id = request.owner_user_id

        diagnostics_token = CURRENT.set(self._diagnostics)
        heartbeat = asyncio.create_task(self._diagnostic_heartbeat())
        try:
            os.makedirs(work_dir, mode=0o700, exist_ok=True)
            logger.info(f"Starting AI clipping job: {job_id}")
            logger.info("Video source received")
            logger.info(f"Max clips: {request.max_clips}, Duration ranges: {request.duration_ranges}")
            logger.info(
                f"Include captions: {request.include_captions}, layout style: {request.layout_style}, "
                f"pacing: {request.pacing}, clip request: {'set' if request.clip_request else 'none'}"
            )
            logger.info("Webhook configured: %s", bool(self._current_callback_url))

            if request.start_time_seconds is not None or request.end_time_seconds is not None:
                logger.info(
                    f"Time range selection: start={request.start_time_seconds}s, "
                    f"end={request.end_time_seconds}s"
                )

            # Step 1: Download video
            current_stage = "download"
            self._update_progress(job_id, JobStatus.DOWNLOADING, 5, "Downloading video...")
            stage_start = time.perf_counter()
            self.video_downloader.progress_callback = lambda detail, percent, done, total: loop.call_soon_threadsafe(
                lambda: self._update_progress(job_id, JobStatus.DOWNLOADING, 5 + (percent or 0) * .06, detail,
                    stage_percent=percent, completed=done, total=total, unit='bytes'))
            try:
                download_result = await self.video_downloader.download_video(
                    url=request.video_url, output_dir=work_dir)
            finally:
                self.video_downloader.progress_callback = None
            stage_timings["download"] = time.perf_counter() - stage_start
            logger.info(f"Downloaded: {download_result.metadata.title}")

            video_duration = download_result.metadata.duration_seconds
            logger.info(f"Video duration: {video_duration:.1f}s ({video_duration/60:.1f} minutes)")

            effective_end_time = request.end_time_seconds
            if effective_end_time is not None and effective_end_time > video_duration:
                logger.warning(
                    f"end_time_seconds ({effective_end_time}s) exceeds video duration "
                    f"({video_duration:.1f}s), clamping to video end"
                )
                effective_end_time = video_duration
                request.end_time_seconds = effective_end_time

            capture_memory("after_download")
            if self.local_mode:
                # Review & edit keeps the video with the clips: a local one is copied there, at the very end.
                review_source = download_result.video_path if request.workflow == 'review' else None
                self._check_output_space(work_dir, review_source, getattr(download_result, "source_type", "local") == "local", video_duration,
                                         getattr(download_result.metadata, "fps", None) or 30.0)

            # A source or range shorter than the shortest clip can't give one. Say so now, with the planner's own
            # test, rather than after paying for transcription (BUG-031). With Jev, length is a preference.
            if not jev_enabled and range_too_short(
                    request.start_time_seconds, request.end_time_seconds, download_result.metadata,
                    request.duration_ranges, request.min_clip_duration_seconds, request.max_clip_duration_seconds):
                current_stage = "planning"
                raise NoClipCandidatesError("range_too_short")

            # Establish the source's background before hearing or interpreting its
            # speech. It is part of Jev review and of opt-in web research; with
            # both off, automatic clipping plans from the transcript alone.
            source_context = None
            if jev_enabled or getattr(self.settings, 'source_context_web_research', False):
                current_stage = "source_context"
                self._update_progress(job_id, JobStatus.CONTEXTUALIZING, 12, "Researching the source and building context...")
                stage_start = time.perf_counter()
                earlier_context = self._earlier_file(request, "source_context")
                if earlier_context:
                    source_context = await asyncio.to_thread(
                        saved_context, earlier_context, download_result.metadata,
                        self.source_context_service.wants_research(download_result.metadata))
                if source_context is None:
                    source_context = await self.source_context_service.build(download_result.metadata)
                stage_timings["source_context"] = time.perf_counter() - stage_start
                if self.local_mode:
                    self._save_local_json(job_id, "source_context", source_context)
            context_brief = context_for_prompt(source_context)
            source_context_cost = source_context['cost_usd'] if source_context else 0.0

            # Step 2: Transcribe audio. Jev reviews setup and payoff anywhere in
            # the source, so it needs all of it; otherwise only the chosen range.
            current_stage = "transcription"
            transcript_range = (None, None) if jev_enabled else (request.start_time_seconds, effective_end_time)
            self._update_progress(
                job_id, JobStatus.TRANSCRIBING, 15,
                "Using the transcript saved by the earlier run..." if request.resume_transcript_path
                else "Transcribing the full source for context..." if jev_enabled else "Transcribing audio...",
            )
            stage_start = time.perf_counter()
            previous_transcription_progress = getattr(self.transcription_service, "progress_callback", None)
            self.transcription_service.progress_callback = lambda message: self._update_progress(
                job_id, JobStatus.TRANSCRIBING, 15, message,
            )
            self.transcription_service.detail_callback = lambda done, total: self._update_progress(
                job_id, JobStatus.TRANSCRIBING, 15 + 10 * done / total, f'Transcribing audio, part {done + 1} of {total}…',
                stage_id='transcription', stage_percent=100 * done / total, completed=done, total=total, unit='chunks')
            try:
                if request.resume_transcript_path and not is_partial_transcript(request.resume_transcript_path):
                    # An earlier run of this video already transcribed it; only the later steps run again.
                    transcription_result, transcription_status, transcript_range = await asyncio.to_thread(
                        load_saved_transcript, request.resume_transcript_path, transcript_range, video_duration)
                else:
                    # A run that stopped part-way through transcription saved the words up to there:
                    # only the rest is transcribed (BUG-029).
                    prefix, prefix_language, start_at, left_out = [], None, transcript_range[0], []
                    resumed = bool(request.resume_transcript_path)
                    if resumed:
                        prefix, prefix_language, start_at, left_out = await asyncio.to_thread(
                            load_partial_transcript, request.resume_transcript_path, transcript_range, video_duration)
                        # A language chosen in Settings since then is the one the video has, whatever the stopped run took it for.
                        chosen = getattr(self.settings, "local_whisper_language", "auto")
                        if self.settings.transcription_source == "local" and chosen not in (None, "", "auto"):
                            prefix_language = chosen

                    def joined(segments):
                        # The continuation's audio starts a little before the stop: words already saved are dropped.
                        return join_after(prefix, segments, start_at, left_out) if resumed else segments

                    if self.local_mode:
                        # After each chunk, what is transcribed so far, so a run that stops can continue from it.
                        self.transcription_service.chunk_callback = lambda segments, language, until, near_cut=(): self._save_partial_transcript(
                            job_id, joined(segments), prefix_language or language, transcript_range, until, video_duration, near_cut)
                    end_at = video_duration if transcript_range[1] is None else transcript_range[1]
                    if prefix and end_at - start_at <= 0.5:
                        transcription_result = TranscriptionResult(
                            segments=prefix, full_text=" ".join(s.text for s in prefix), language=prefix_language,
                            provider="saved", model="saved")
                    else:
                        chunk_seconds = GEMINI_CHUNK_SECONDS if self.settings.transcription_source == "gemini" else TRANSCRIPTION_CHUNK_SECONDS
                        continuing = {
                            # Local Whisper keeps the language the stopped run settled on, or the one chosen in
                            # Settings now. Another service's name for it ("English") is no code Whisper knows.
                            "language": prefix_language if self.settings.transcription_source == "local"
                                and re.fullmatch(r"[a-z]{2,3}", prefix_language or "") else None,
                            # Speaker labels of the continued chunks don't reuse the saved chunks' numbers.
                            "chunk_offset": max(0, round((start_at - (transcript_range[0] or 0)) / chunk_seconds)),
                        } if resumed else {}
                        transcription_result = await self.transcription_service.transcribe(
                            video_path=download_result.video_path,
                            work_dir=work_dir,
                            keyterms=transcription_terms(request.keyterms, source_context) if source_context else request.keyterms,
                            start_seconds=start_at,
                            end_seconds=transcript_range[1],
                            **continuing,
                        )
                        if resumed:
                            segments = joined(transcription_result.segments)
                            transcription_result = replace(
                                transcription_result, segments=segments, full_text=" ".join(s.text for s in segments),
                                language=prefix_language or transcription_result.language)
            except NoAudioTrackError:
                logger.info("Source has no audio track; trying visual-only planning")
                transcription_result = TranscriptionResult(segments=[], full_text="", provider="no_audio")
                transcription_status = "no_speech"
            else:
                if not transcription_result.segments:
                    transcription_status = "no_speech"
            finally:
                self.transcription_service.progress_callback = previous_transcription_progress
                self.transcription_service.detail_callback = None
                self.transcription_service.chunk_callback = None
            stage_timings["transcription"] = time.perf_counter() - stage_start
            logger.info(f"Transcription complete: {len(transcription_result.segments)} segments")

            if transcription_status != "available":
                self._update_progress(job_id, JobStatus.PLANNING, 25, "Analyzing video frames...")
                stage_start = time.perf_counter()
                visual_frames = await sample_visual_planning_frames(
                    download_result.video_path, video_duration, work_dir,
                    None if jev_enabled else request.start_time_seconds,
                    None if jev_enabled else effective_end_time,
                )
                stage_timings["visual_sampling"] = time.perf_counter() - stage_start
                logger.info("Visual-only planning has %s sampled frames", len(visual_frames))
                if not has_visual_change(visual_frames):
                    logger.info("Visual-only planning skipped: insufficient visible change")
                    visual_frames = []

            transcript_data = {
                "segments": [asdict(s) for s in transcription_result.segments],
                "full_text": transcription_result.full_text,
                "language": transcription_result.language,
                "status": transcription_status,
                "captions_available": bool(transcription_result.segments),
                # The part of the source that was transcribed (None: an open end) and the source's
                # length, so a later run can tell whether this transcript fits its video and range.
                "source_range": list(transcript_range),
                "source_duration_seconds": video_duration,
            }

            saved_parts = None
            if self.local_mode:
                transcript_url = self._save_local_json(job_id, "transcript", transcript_data)
                # The whole transcript is saved: the one saved chunk by chunk is no longer needed.
                try:
                    os.remove(os.path.join(self._get_local_output_dir(job_id), PARTIAL_TRANSCRIPT_NAME))
                except FileNotFoundError:
                    pass
                except OSError:
                    logger.warning("Could not remove the partial transcript", exc_info=True)
                # Each finished part's picks, so a job that stops here goes on where it was (BUG-210). What the earlier
                # run had is in this folder from now on: this one can stop before it plans anything.
                saved_parts = PlanParts(lambda data: self._save_local_json(job_id, PLAN_PARTS_NAME, data, compact=True),
                                        self._earlier_file(request, PLAN_PARTS_NAME))
                transcript_upload = UploadResult(
                    s3_url=transcript_url, bucket="local", key=transcript_url,
                    file_size_bytes=0, content_type="application/json",
                )
            else:
                transcript_upload = await self.s3_upload_service.upload_json_artifact(
                    data=transcript_data,
                    job_id=job_id,
                    artifact_name="transcript",
                    user_id=request.owner_user_id,
                )

            capture_memory("after_transcription")

            # Step 3: Plan clips using AI
            current_stage = "planning"
            self._update_progress(
                job_id, JobStatus.PLANNING, 30,
                "Finding complete ideas near your preferred range..." if jev_enabled else "Planning viral clips...",
            )
            stage_start = time.perf_counter()
            edit_audit = {'version': 1, 'title': download_result.metadata.title,
                'source_context': source_context,
                'duration_ms': round(video_duration * 1000),
                'preferred_range': [request.start_time_seconds, effective_end_time],
                'transcript': [{'start_ms': t.start_time_ms, 'end_ms': t.end_time_ms, 'text': t.text, 'speaker': t.speaker_label} for t in transcription_result.segments],
                'planner': getattr(self.intelligence_planner, 'audit', {'requests': []}),
                'jev_enabled': jev_enabled, 'candidates': [], 'outcome': 'reviewing' if jev_enabled else 'selecting'}
            def save_edit_audit():
                if self.local_mode:
                    self._save_local_json(job_id, 'edit_audit', edit_audit)
            save_edit_audit()
            # With a chat file, chat is read once before picking: the picker sees its reactions, and the
            # check after selection marks the clips from the same reading (docs/CLIP_PICKING_PLAN.md Phase 1).
            self._chat_report = await self._read_chat(job_id, request, video_duration) if request.chat_path else None
            # Reactions heard in the sound (docs/CLIP_PICKING_PLAN.md Phase 3): on this computer, before picking.
            self._sound_report = (await self._listen(job_id, request, download_result.video_path, video_duration, jev_enabled)
                                  if getattr(self.settings, 'listen_for_reactions', True) else None)
            planning_args = dict(
                saved_parts=saved_parts,
                transcript_result=transcription_result,
                video_metadata=download_result.metadata,
                source_context=context_brief,
                max_clips=request.max_clips,
                auto_clip_count=request.auto_clip_count,
                min_duration_seconds=request.min_clip_duration_seconds,
                max_duration_seconds=request.max_clip_duration_seconds,
                duration_ranges=request.duration_ranges,
                target_platform=(
                    "youtube" if request.aspect_ratio == "16:9" and request.target_platform == "tiktok"
                    else request.target_platform
                ),
                frames=visual_frames,
                start_time_seconds=request.start_time_seconds,
                end_time_seconds=request.end_time_seconds,
                aspect_ratio=request.aspect_ratio,
                jev_enabled=jev_enabled,
                clip_request=request.clip_request,
                progress=lambda message: self._update_progress(job_id, JobStatus.PLANNING, 30, message),
                chat_reactions=picker_reactions(self._chat_report) if self._chat_report else None,
                # When the model can read images, every picking request and the judge see the video too
                # (docs/CLIP_PICKING_PLAN.md Phase 2). The planner uses it only with a transcript.
                picture_strips=(StripMaker(download_result.video_path, work_dir, video_duration)
                                if self.intelligence_planner.sees_images() else None),
                sound_reactions=picker_sound_reactions(self._sound_report) or None,
            )
            clip_plan = await self.intelligence_planner.plan_clips(**planning_args)
            edit_audit['planner'] = getattr(self.intelligence_planner, 'audit', {'requests': []})
            stage_timings["planning"] = time.perf_counter() - stage_start
            raise_if_stopped()
            logger.info(f"Planned {len(clip_plan.segments)} clips")
            skipped_weak = getattr(clip_plan, 'skipped_weak', 0)
            if skipped_weak and clip_plan.segments:
                found = len(clip_plan.segments)
                self._update_progress(job_id, JobStatus.PLANNING, 35,
                    f"Kept {found} clip{'s' if found != 1 else ''}; left out {skipped_weak} weaker "
                    f"moment{'s' if skipped_weak != 1 else ''}")
            # With a chat file, chat's reactions can still hold clips; the chat check after selection decides.
            checks_chat = bool(request.chat_path)
            if not clip_plan.segments and not checks_chat:
                edit_audit['outcome'] = 'no_candidates'
                raise empty_plan_error(request, clip_plan)
            reviewer = CoherenceReviewer(coherence_service, self.settings, transcription_result.segments, round(video_duration * 1000))
            editorial_vision = EditorialVision(self.settings, download_result.video_path, work_dir, round(video_duration * 1000))
            reviewer.source_context = context_brief
            # Only a model that can read images may supply visual evidence; otherwise a clip that
            # needs it would be rejected as "missing visual evidence" instead of judged on dialogue.
            reviewer.visual_observer = editorial_vision.observe if editorial_vision._available() else None
            # Jev off and Gemini Decision on: Gemini is the only review. Each planned clip is checked as planned and
            # kept or dropped; nothing is repaired or moved (coherence_review.CoherenceReviewer.decide_alone).
            decision_only = not jev_enabled and reviewer.decision is not None
            edit_audit['gemini_decision_only'] = decision_only
            if decision_only:
                edit_audit['outcome'] = 'reviewing'
            if request.workflow == 'review':
                if not self.local_mode:
                    raise ValueError('Review projects require local mode')
                from clip_engine.services.manual_editor import prepare_project
                candidates = clip_plan.segments
                if checks_chat:
                    async def editor_reviews(segment: ClipPlanSegment) -> Optional[str]:
                        # The editor project runs Jev on every candidate, chat ones included, and the person decides.
                        return None

                    await self._check_chat(job_id, request, candidates, video_duration, effective_end_time, edit_audit, "planning", self._chat_report)
                    candidates = candidates + await self._find_chat_clips(
                        job_id, edit_audit['chat'], candidates, planning_args, clip_plan, download_result.video_path, work_dir,
                        video_duration, jev_enabled, "planning", editor_reviews)
                    edit_audit['planner'] = getattr(self.intelligence_planner, 'audit', edit_audit['planner'])
                    self._save_chat_report(job_id, edit_audit['chat'])
                    save_edit_audit()
                    if not candidates:
                        edit_audit['outcome'] = 'no_candidates'
                        save_edit_audit()
                        raise empty_plan_error(request, clip_plan)
                review_decisions = []  # Gemini Decision's record for each candidate, for the run's line.
                project = await prepare_project(request, candidates, transcription_result.segments,
                    download_result, self.rendering_service, reviewer, self._get_local_output_dir(job_id),
                    lambda message, percent=None, stage='preparing': self._update_progress(job_id, JobStatus.PLANNING,
                        {'preparing': 40, 'saving': 80, 'preview': 85}[stage] + (percent or 0) * {'preparing': .4, 'saving': .05, 'preview': .1}[stage], message,
                        stage_id=stage, stage_percent=percent), decisions=review_decisions)
                edit_audit['outcome'] = 'ready_for_review'
                save_edit_audit()
                costs = source_context_cost + coherence_service.estimated_cost_usd
                for api in (transcription_result.api_costs, clip_plan.api_costs):
                    costs += getattr(api, 'estimated_cost_usd', 0) if api else 0
                output = JobOutput(job_id=job_id, source_video_url=request.video_url,
                    source_video_title=download_result.metadata.title, source_video_duration_seconds=video_duration,
                    source_video_description=(getattr(download_result.metadata, 'description', '') or '')[:20000],
                    source_video_channel=getattr(download_result.metadata, 'uploader', None),
                    total_clips=0, clips=[], editor_project=True, transcript_url=transcript_upload.s3_url,
                    processing_time_seconds=time.time() - start_time,
                    metrics={'planned_clip_count': len(project['candidates']),
                        'unsearched_parts': getattr(clip_plan, 'unsearched', []),
                        'api_costs': self._review_costs(clip_plan, costs),
                        'diagnostics': self._diagnostics.snapshot(),
                        'pipeline_stages': self._stage_progress.update('completed'),
                        **({'chat_check': chat_summary(edit_audit['chat'])} if edit_audit.get('chat') else {}),
                        **({'gemini_review': review_line} if (review_line := gemini_review_line([(True, d) for d in review_decisions])) else {})})
                self._save_local_json(job_id, 'job_output', asdict(output))
                self._update_progress(job_id, JobStatus.COMPLETED, 100, 'Ready to edit')
                return ClippingJobResult(job_id=job_id, status=JobStatus.COMPLETED, output=output,
                    processing_time_seconds=time.time() - start_time)
            accepted = []
            limit = getattr(self.intelligence_planner, 'discovery_limit', None) or request.max_clips or self.settings.max_clips_absolute
            pending = clip_plan.segments
            # Candidates turned down only because the reviewer couldn't be reached: the entry, the segment, and the
            # title and cuts it had before any repair (BUG-040).
            unreachable = []

            async def select(entry, segment):
                """An approved candidate joins the clips unless it overlaps one already chosen."""
                entry['title'] = segment.summary or ''
                if any(overlaps([segment.start_time_ms, segment.end_time_ms], [c.start_time_ms, c.end_time_ms]) for c in accepted):
                    entry['status'] = 'overlap_not_selected'
                    return
                entry['status'] = 'accepted'
                accepted.append(segment)
                if jev_enabled:
                    await protect_acknowledgments(editorial_service, transcription_result.segments,
                                                  segment.start_time_ms, segment.end_time_ms, segment.editorial)
            for discovery_pass in (1, 2):
                for segment in pending:
                    i = len(edit_audit['candidates'])
                    self._update_progress(job_id, JobStatus.PLANNING, 35,
                        f"Reviewing candidate {i + 1} for coherence (discovery {discovery_pass})..." if jev_enabled
                        else (f"Making clip {i + 1} without Gemini's review: today's Gemini Decision limits are used..."
                              if getattr(reviewer.decision, 'exhausted', False) else f"Gemini Decision is reviewing clip {i + 1}...")
                        if decision_only else f"Selecting planned clip {i + 1}...",
                        stage_id="reviewing" if jev_enabled or decision_only else "planning", stage_percent=None)
                    # Reaction protection and boundary expansion belong to Jev
                    # review; without it, planned clips render as planned.
                    segment.editorial = (
                        analyze_reactions(transcription_result.segments, segment.start_time_ms, segment.end_time_ms)
                        if jev_enabled else empty_report()
                    )
                    entry = {'candidate_index': i, 'title': segment.summary or '', 'discovery_pass': discovery_pass,
                        'original_interval': [segment.start_time_ms, segment.end_time_ms],
                        'clip_index': None, 'status': 'reviewing', 'report': segment.editorial}
                    edit_audit['candidates'].append(entry)
                    if len(accepted) >= limit:
                        entry['status'] = 'selection_limit'
                        save_edit_audit()
                        continue
                    if decision_only and any(overlaps([segment.start_time_ms, segment.end_time_ms], [c.start_time_ms, c.end_time_ms]) for c in accepted):
                        # Its edges never move without Jev, so overlapping a chosen clip is final: not worth a Gemini request.
                        entry['status'] = 'overlap_not_selected'
                        reviewer.trace(segment.editorial).update(status='skipped', reason='overlaps_a_chosen_clip',
                            original_interval=entry['original_interval'])
                        save_edit_audit()
                        continue
                    if jev_enabled:
                        segment.start_time_ms, segment.end_time_ms = repair_context_boundaries(
                            segment.start_time_ms, segment.end_time_ms, segment.editorial, 0, round(video_duration * 1000), round(video_duration * 1000))
                    elif not decision_only:
                        # Explicit opt-out bypasses review; provider failures never do.
                        reviewer.trace(segment.editorial).update(status='skipped', reason='disabled_by_user',
                            original_interval=entry['original_interval'])
                    planned = (segment.summary, list(segment.skip_ranges_ms))
                    if decision_only:
                        passed = await reviewer.decide_alone(segment, segment.editorial)
                    else:
                        passed = not jev_enabled or await reviewer.prepare(segment, segment.editorial)
                    if passed:
                        await select(entry, segment)
                    else:
                        entry['status'] = 'rejected'
                        if turned_down_unreachable(segment.editorial):
                            unreachable.append((entry, segment, planned))
                    save_edit_audit()
                # One bounded search for overlooked moments, not repeated attempts to fill a quota.
                if (not jev_enabled or discovery_pass == 2 or len(accepted) >= limit or not coherence_service.enabled
                        or not any(c['status'] == 'rejected' for c in edit_audit['candidates'])
                        or coherence_service.requests >= coherence_service.max_requests
                        or coherence_service.reserved_tokens >= coherence_service.token_budget
                        or not any((a.get('judgment') or {}).get('status') == 'success'
                            for c in edit_audit['candidates'] for a in c['report'].get('coherence', {}).get('attempts', []))):
                    break
                feedback = discovery_feedback(edit_audit['candidates'], round(video_duration * 1000), edit_audit['preferred_range'])
                edit_audit['discovery'] = {'status': 'searching' if feedback['search_intervals'] else 'exhausted', **feedback}
                if not feedback['search_intervals']:
                    break
                audit_before = getattr(self.intelligence_planner, 'audit', None)
                first_request = len(audit_before['requests']) if audit_before else 0
                try:
                    extra = await self.intelligence_planner.plan_clips(**{**planning_args,
                        'max_clips': min(SECOND_PASS_CLIPS, limit - len(accepted)), 'auto_clip_count': False,
                        'discovery_feedback': feedback})
                    # Also enforce exclusions at the pipeline boundary, including mocked/custom planners.
                    pending = [c for c in extra.segments[:SECOND_PASS_CLIPS]
                        if any(overlaps([c.start_time_ms, c.end_time_ms], span) for span in feedback['search_intervals'])
                        and not any(overlaps([c.start_time_ms, c.end_time_ms], old['interval']) for old in feedback['previous_candidates'])]
                    edit_audit['discovery']['status'] = 'completed'
                    self._add_planning_costs(clip_plan, extra)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    # A failed optional search must not discard already approved clips.
                    edit_audit['discovery']['status'] = 'unavailable'
                    # What was billed before it failed still cost money (BUG-255).
                    audit = getattr(self.intelligence_planner, 'audit', None)
                    if audit:
                        self._add_failed_request_costs(clip_plan, audit['requests'][first_request if audit is audit_before else 0:])
                    self._mark_unpriced(clip_plan)
                    pending = []
                edit_audit['planner'] = getattr(self.intelligence_planner, 'audit', {'requests': []})
                save_edit_audit()
                if not pending:
                    break
            # The outage, not the clip, decided those: each gets one more review, as planned (BUG-040). A tripped
            # breaker is waited out first (a minute at most), so the first of these asks whether the reviewer is back;
            # if it still isn't, the rest are refused at once and stay rejected.
            if unreachable:
                cooldown = getattr(reviewer.service, 'cooldown_remaining', None)
                while cooldown is not None and (remaining := cooldown()) > 0:
                    raise_if_stopped()
                    await _cooldown_wait(min(remaining, 5.0))
                for entry, segment, (summary, skips) in unreachable:
                    if len(accepted) >= limit:
                        break
                    raise_if_stopped()
                    entry['unreachable_review'] = entry['report']
                    segment.summary, segment.skip_ranges_ms = summary, skips
                    segment.start_time_ms, segment.end_time_ms = entry['original_interval']
                    segment.editorial = entry['report'] = analyze_reactions(
                        transcription_result.segments, segment.start_time_ms, segment.end_time_ms)
                    segment.start_time_ms, segment.end_time_ms = repair_context_boundaries(
                        segment.start_time_ms, segment.end_time_ms, segment.editorial, 0, round(video_duration * 1000), round(video_duration * 1000))
                    entry['rereviewed'] = True
                    if await reviewer.prepare(segment, segment.editorial):
                        await select(entry, segment)
                    save_edit_audit()
            raise_if_stopped()
            if checks_chat:
                async def review_chat_clip(segment: ClipPlanSegment) -> Optional[str]:
                    """A clip found from chat meets the same review as a planned one; returns why it failed, or None."""
                    if not jev_enabled:
                        segment.editorial = empty_report()
                        if decision_only:
                            return None if await reviewer.decide_alone(segment, segment.editorial) else 'review_rejected'
                        reviewer.trace(segment.editorial).update(status='skipped', reason='disabled_by_user',
                            original_interval=[segment.start_time_ms, segment.end_time_ms])
                        return None
                    # Half of Jev's budget stays for the final review of every selected clip.
                    if coherence_service.enabled and (coherence_service.requests * 2 >= coherence_service.max_requests
                            or coherence_service.reserved_tokens * 2 >= coherence_service.token_budget):
                        return 'review_budget'
                    segment.editorial = analyze_reactions(transcription_result.segments, segment.start_time_ms, segment.end_time_ms)
                    segment.start_time_ms, segment.end_time_ms = repair_context_boundaries(
                        segment.start_time_ms, segment.end_time_ms, segment.editorial, 0, round(video_duration * 1000), round(video_duration * 1000))
                    if not await reviewer.prepare(segment, segment.editorial):
                        return 'review_rejected'
                    await protect_acknowledgments(editorial_service, transcription_result.segments,
                                                  segment.start_time_ms, segment.end_time_ms, segment.editorial)
                    return None

                # The stage the selection loop reported, so the timeline gains no row.
                stage = "reviewing" if jev_enabled or decision_only else "planning"
                await self._check_chat(job_id, request, accepted, video_duration, effective_end_time, edit_audit, stage,
                                       self._chat_report)
                # Turned down by the selection loop, or by the planner's score floor or judge.
                judged = [tuple(entry['original_interval']) for entry in edit_audit['candidates'] if entry['status'] != 'accepted']
                if not planning_args.get('chat_reactions') or planning_args.get('picture_strips') is not None:
                    # When the picker saw chat but the judge saw only text, chat moments the judge, the score floor or
                    # the ranking cap dropped are still looked at by the chat check (which sees frames). A judge that
                    # saw pictures already looked: those aren't paid for twice.
                    judged += list(getattr(self.intelligence_planner, 'dropped_intervals', []))
                found = await self._find_chat_clips(
                    job_id, edit_audit['chat'], accepted, planning_args, clip_plan, download_result.video_path, work_dir,
                    video_duration, jev_enabled, stage, review_chat_clip, judged, speech_required=jev_enabled or decision_only)
                for segment in found:
                    # The Edit Inspector and render bookkeeping follow every accepted clip, chat ones included.
                    # The app reads at most MAX_AUDIT_CANDIDATES (src/shared/editorial.ts); more would hide the whole trace.
                    if len(edit_audit['candidates']) >= MAX_AUDIT_CANDIDATES:
                        break
                    edit_audit['candidates'].append({'candidate_index': len(edit_audit['candidates']), 'title': segment.summary or '',
                        'discovery_pass': 1, 'original_interval': [segment.start_time_ms, segment.end_time_ms],
                        'clip_index': None, 'status': 'accepted', 'report': segment.editorial, 'source': 'chat'})
                accepted.extend(found)
                edit_audit['planner'] = getattr(self.intelligence_planner, 'audit', edit_audit['planner'])
                self._save_chat_report(job_id, edit_audit['chat'])
                save_edit_audit()
                if not accepted and not edit_audit['candidates']:
                    edit_audit['outcome'] = 'no_candidates'
                    raise empty_plan_error(request, clip_plan)
            clip_plan.segments = accepted
            clip_plan.total_clips = len(accepted)
            if not accepted:
                edit_audit['outcome'] = 'no_approved_clips'
                save_edit_audit()
                if saved_parts is not None and not unreachable:
                    # The review turned every pick down: Continue should look for others.
                    saved_parts.clear()
                raise CoherenceRejected(no_approved_clips_message([entry['report'] for entry in edit_audit['candidates']]))

            plan_data = {
                "segments": [asdict(s) for s in clip_plan.segments],
                "total_clips": clip_plan.total_clips,
                "target_platform": clip_plan.target_platform,
                "insights": clip_plan.insights,
                "planning_source": "visual" if visual_frames else "transcript",
                "weak_clips_left_out": getattr(clip_plan, 'skipped_weak', 0),
                "candidates_judged": getattr(clip_plan, 'candidates_judged', 0),
            }

            if self.local_mode:
                plan_url = self._save_local_json(job_id, "plan", plan_data)
                plan_upload = UploadResult(
                    s3_url=plan_url, bucket="local", key=plan_url,
                    file_size_bytes=0, content_type="application/json",
                )
            else:
                plan_upload = await self.s3_upload_service.upload_json_artifact(
                    data=plan_data,
                    job_id=job_id,
                    artifact_name="plan",
                    user_id=request.owner_user_id,
                )

            capture_memory("after_planning")

            # Step 4: Render clips (smart framing, parallel)
            current_stage = "rendering"
            clips_dir = os.path.join(work_dir, "clips")
            os.makedirs(clips_dir, exist_ok=True)

            total_clips = len(clip_plan.segments)
            self._update_progress(
                job_id, JobStatus.RENDERING, 50,
                f"Rendering {total_clips} clip{'s' if total_clips != 1 else ''}...",
                clips_completed=0, total_clips=total_clips, stage_percent=0,
            )

            filler_language = language_for_fillers(transcription_result.language, transcription_result.segments)
            grow_review_allowance(coherence_service, total_clips)
            render_semaphore = asyncio.Semaphore(self.settings.max_concurrent_renders)
            longform = is_longform(request.aspect_ratio, resolve_clip_duration_bounds(
                request.duration_ranges, request.min_clip_duration_seconds, request.max_clip_duration_seconds,
            )[0])
            clips_finished = 0
            # Clips that could not be made, and clips the review turned down on their finished cut (BUG-204).
            clips_failed = clips_rejected = 0
            def clips_made():
                return clips_finished - clips_failed - clips_rejected
            render_fractions = {}
            finished_renders = set()
            last_render_update = [0.0]
            def render_progress(i, detail, percent):
                def report():
                    if i in finished_renders: return
                    if percent is not None:
                        render_fractions[i] = min(.99, max(0, percent / 100))
                    now = time.monotonic()
                    if now - last_render_update[0] < .25: return
                    last_render_update[0] = now
                    fraction = (clips_finished + sum(render_fractions.values())) / total_clips
                    self._update_progress(job_id, JobStatus.RENDERING, 50 + 40 * fraction,
                        f'Clip {i + 1} of {total_clips}: {detail}', clips_made(), total_clips,
                        stage_percent=100 * fraction, completed=clips_finished, total=total_clips, unit='clips')
                loop.call_soon_threadsafe(report)

            async def render_single_clip(i: int, segment: ClipPlanSegment) -> tuple[int, str, ClipPlanSegment]:
                nonlocal layout_vision_cost, clips_failed, clips_rejected
                try:
                    return await render_clip_locked(i, segment)
                except CoherenceRejected:
                    clips_rejected += 1
                    raise
                except Exception:
                    clips_failed += 1
                    raise
                finally:
                    # Long renders take minutes each: report every finished
                    # (or failed) clip instead of sitting at 50% until all are done.
                    nonlocal clips_finished
                    clips_finished += 1
                    finished_renders.add(i)
                    render_fractions.pop(i, None)
                    self._update_progress(
                        job_id, JobStatus.RENDERING, 50 + 40 * clips_finished / total_clips,
                        render_count(clips_made(), total_clips, clips_failed, clips_rejected),
                        clips_completed=clips_made(), total_clips=total_clips,
                        stage_percent=100 * clips_finished / total_clips, completed=clips_finished, total=total_clips, unit='clips',
                    )

            async def render_clip_locked(i: int, segment: ClipPlanSegment) -> tuple[int, str, ClipPlanSegment]:
                nonlocal layout_vision_cost
                async with render_semaphore:
                    clip_start = time.perf_counter()
                    output_path = os.path.join(clips_dir, f"clip_{i:02d}.mp4")

                    clip_transcript = self._filter_transcript_for_clip(
                        transcription_result.segments,
                        segment.start_time_ms,
                        segment.end_time_ms,
                    )

                    render_request = RenderRequest(
                        progress_callback=lambda detail, percent=None: render_progress(i, detail, percent),
                        video_path=download_result.video_path,
                        output_path=output_path,
                        start_time_ms=segment.start_time_ms,
                        end_time_ms=segment.end_time_ms,
                        source_width=download_result.metadata.width,
                        source_height=download_result.metadata.height,
                        # Always passed: tight pacing needs word timings even without captions.
                        transcript_segments=clip_transcript,
                        language=filler_language,
                        include_captions=request.include_captions and transcription_status == "available",
                        caption_style=request.caption_style,
                        title_text=segment.summary,
                        include_title=request.include_title,
                        emphasis_words=segment.emphasis_words,
                        banner_platform=request.banner_platform,
                        banner_channel_url=request.banner_channel_url,
                        aspect_ratio=request.aspect_ratio,
                        layout_style=request.layout_style,
                        debug_capture=request.debug_capture,
                        pacing=request.pacing,
                        video_speed=request.video_speed,
                        longform=longform,
                        skip_ranges_ms=segment.skip_ranges_ms,
                        chapters=segment.chapters,
                        editorial_context=segment.editorial,
                        editorial_service=editorial_service if jev_enabled else None,
                        coherence_reviewer=reviewer if jev_enabled else None,
                        # Jev reviews exact source intervals; otherwise keep the
                        # usual audio padding around each clip.
                        apply_padding=not jev_enabled,
                    )

                    render_result = await self.rendering_service.render_clip(render_request)
                    if getattr(render_result, "framing_trace_path", None):
                        clip_trace_paths[i] = render_result.framing_trace_path
                    segment.layout_type = render_result.layout_type
                    segment.render_fallback = render_result.render_fallback
                    segment.output_chapters = render_result.chapters
                    segment.subtitle_path = render_result.subtitle_path
                    layout_vision_cost += render_result.layout_cost_usd
                    clip_durations_ms[i] = render_result.duration_ms
                    if render_result.render_fallback:
                        framing_status = "fallback"
                    elif request.aspect_ratio == "16:9" or request.layout_style == LayoutStyle.FIT:
                        framing_status = "classic"
                    elif getattr(render_result, "framing_failed", False):
                        framing_status = "analysis_failed"
                    elif render_result.layout_type == "fit":
                        framing_status = "whole_frame_auto"
                    else:
                        framing_status = "smart"
                    clip_layouts.append({
                        "clip_index": i,
                        "layout_type": render_result.layout_type,
                        "framing_status": framing_status,
                        "shots": render_result.layout_shots,
                        "pacing_removed_ms": render_result.removed_ms,
                        "render_fallback": render_result.render_fallback,
                    })
                    logger.info(
                        f"Rendered clip {i + 1} ({render_result.layout_type}): "
                        f"{render_result.file_size_bytes / 1024 / 1024:.1f} MB"
                    )
                    clip_render_durations_seconds.append(time.perf_counter() - clip_start)
                    return (i, render_result.output_path, segment)

            render_tasks = [
                render_single_clip(i, segment)
                for i, segment in enumerate(clip_plan.segments)
            ]
            stage_start = time.perf_counter()
            render_results = await asyncio.gather(*render_tasks, return_exceptions=True)
            stage_timings["rendering"] = time.perf_counter() - stage_start

            # One bad clip must not sink the whole job: skip failures, and
            # only fail if nothing rendered.
            failures = [(i, r) for i, r in enumerate(render_results) if isinstance(r, BaseException)]
            successes = sorted(
                (r for r in render_results if not isinstance(r, BaseException)), key=lambda x: x[0],
            )
            for i, error in failures:
                logger.error(f"Clip {i + 1} failed to render, skipping it: {error}")
            # A clip the review turned down is a choice, not a failure: the two are counted apart (BUG-204).
            rejected_clips = sum(isinstance(error, CoherenceRejected) for _, error in failures)
            failed_clips = [{"title": (clip_plan.segments[i].summary or "")[:200], "reason": render_failure_reason(error)}
                            for i, error in failures if not isinstance(error, CoherenceRejected)]
            # The person's Gemini Decision limits (or key) stop the job rather than leave it quietly short.
            for _, error in failures:
                if type(error).__name__ == "GeminiDecisionError":
                    raise error
            for entry in edit_audit['candidates']:
                matched = next(((k, segment) for k, (_, _, segment) in enumerate(successes) if segment.editorial is entry['report']), None)
                if matched:
                    entry.update(status='rendered', clip_index=matched[0])
                elif entry['status'] == 'accepted':
                    entry['status'] = 'rejected' if entry['report'].get('coherence', {}).get('status') == 'rejected' else 'render_failed'
            edit_audit['outcome'] = 'completed' if successes else 'no_approved_clips'
            save_edit_audit()
            if not successes:
                if saved_parts is not None and all(isinstance(error, CoherenceRejected) for _, error in failures):
                    saved_parts.clear()
                # A clip that could not be made says more than one the review left out.
                raise next((error for _, error in failures if not isinstance(error, CoherenceRejected)), failures[0][1])
            rendered_clips = [(path, segment) for _, path, segment in successes]
            if jev_enabled:
                await review_duplicate_candidates(editorial_service, [segment for _, _, segment in successes])
            save_edit_audit()
            # Duplicate review consumes final retained dialogue, after rendering.
            # Update only this job's private trace before copying it to the library.
            for original_index, _, segment in successes:
                trace_path = clip_trace_paths.get(original_index)
                if trace_path and segment.editorial:
                    try:
                        with open(trace_path, encoding='utf-8') as trace_file:
                            trace = json.load(trace_file)
                        trace['editorial'] = segment.editorial
                        from clip_engine.services.framing_trace import save_trace
                        save_trace(trace_path + '.editorial', trace)
                        os.replace(trace_path + '.editorial', trace_path)
                    except Exception:
                        logger.warning('Editorial trace update unavailable')
            # Output clips are renumbered 0..n-1; carry their durations and
            # layout records across so they still line up after a failure.
            new_index = {orig_i: k for k, (orig_i, _, _) in enumerate(successes)}
            clip_durations_ms = {
                new_index[orig_i]: ms for orig_i, ms in clip_durations_ms.items() if orig_i in new_index
            }
            clip_layouts = [
                {**entry, "clip_index": new_index[entry["clip_index"]]}
                for entry in clip_layouts if entry["clip_index"] in new_index
            ]

            logger.info(
                f"{len(rendered_clips)} of {total_clips} clip{'s' if total_clips != 1 else ''} rendered"
                + (f" ({len(failed_clips)} failed, {rejected_clips} left out by the review)" if failures else "")
            )

            force_gc("after_rendering", job_id)
            capture_memory("after_rendering")

            # Step 5: Upload clips to S3 or save locally
            current_stage = "saving" if self.local_mode else "uploading"
            if self.local_mode:
                self._update_progress(
                    job_id, JobStatus.UPLOADING, 90,
                    "Saving clips locally...",
                    clips_completed=len(rendered_clips), total_clips=total_clips,
                )
                stage_start = time.perf_counter()
                def save_progress(done, total):
                    loop.call_soon_threadsafe(lambda: self._update_progress(job_id, JobStatus.UPLOADING,
                        90 + 5 * done / total, f'Saving clip {done} of {total}', len(rendered_clips), total_clips,
                        stage_percent=100 * done / total, completed=done, total=total, unit='clips'))
                unsaved: list[tuple[int, Exception]] = []
                clip_artifacts = await asyncio.to_thread(self._save_clips_locally, job_id, rendered_clips, clip_durations_ms, save_progress, unsaved)
                if unsaved:
                    if not clip_artifacts:
                        raise unsaved[0][1]
                    # The others are saved: they are listed, and these are reported like clips that could not be made (BUG-234).
                    lost = {index for index, _ in unsaved}
                    failed_clips += [{"title": (rendered_clips[index][1].summary or "")[:200], "reason": save_failure_reason(error)}
                                     for index, error in unsaved]
                    new_index = {original: index for original, index in new_index.items() if index not in lost}
                    clip_layouts = [entry for entry in clip_layouts if entry["clip_index"] not in lost]
                    for entry in edit_audit['candidates']:
                        if entry['status'] == 'rendered' and entry['clip_index'] in lost:
                            entry.update(status='render_failed', clip_index=None)
                if request.debug_capture:
                    output_dir = self._get_local_output_dir(job_id)
                    preview_status = "available"
                    try:
                        await self.rendering_service.capture_framing_source(
                            download_result.video_path, os.path.join(output_dir, "framing-source.mp4"),
                            progress=lambda percent: loop.call_soon_threadsafe(lambda: self._update_progress(
                                job_id, JobStatus.UPLOADING, 95 + .04 * percent, 'Preparing framing preview',
                                stage_id='preview', stage_percent=percent)), duration_ms=round(video_duration * 1000))
                    except Exception:
                        preview_status = "failed"
                        logger.warning("Framing source preview could not be saved")
                    for original, index in new_index.items():
                        trace_path = clip_trace_paths.get(original)
                        if trace_path:
                            try:
                                with open(trace_path, encoding="utf-8") as trace_file:
                                    trace = json.load(trace_file)
                                trace["clip_index"] = index
                                trace["source"].update({"duration_ms": round(video_duration * 1000),
                                                         "preview_status": preview_status})
                                self._save_local_json(job_id, f"clip_{index:02d}.framing", trace, compact=True)
                            except (OSError, ValueError):
                                logger.warning("Framing decisions could not be saved")
                stage_timings["local_save"] = time.perf_counter() - stage_start
                logger.info(f"All {len(clip_artifacts)} clips saved locally")
                # Commit a usable manifest before optional metrics and cost
                # bookkeeping. If that later work fails, the saved clips still
                # form a completed local job.
                base_output = JobOutput(
                    job_id=job_id,
                    source_video_url=request.video_url,
                    source_video_title=download_result.metadata.title,
                    source_video_description=(getattr(download_result.metadata, "description", None) or "")[:20000],
                    source_video_channel=getattr(download_result.metadata, "uploader", None),
                    source_video_duration_seconds=download_result.metadata.duration_seconds,
                    total_clips=len(clip_artifacts),
                    clips=clip_artifacts,
                    user_id=request.owner_user_id,
                    transcript_url=transcript_upload.s3_url,
                    plan_url=plan_upload.s3_url,
                    processing_time_seconds=time.time() - start_time,
                    metrics={
                        "planned_clip_count": len(clip_plan.segments),
                        "rendered_clip_count": len(clip_artifacts),
                        "failed_clip_count": len(failed_clips),
                        "rejected_clip_count": rejected_clips,
                        "failed_clips": failed_clips,
                        "unsearched_parts": getattr(clip_plan, "unsearched", []),
                        "uploaded_clip_count": len(clip_artifacts),
                    },
                )
                self._save_local_json(job_id, "job_output", asdict(base_output))
                saved_local_output = base_output
                if unsaved:
                    try:
                        save_edit_audit()
                    except OSError:
                        logger.warning("Edit audit could not be updated on the output drive")
            else:
                self._update_progress(
                    job_id, JobStatus.UPLOADING, 90,
                    "Uploading clips to storage...",
                    clips_completed=len(rendered_clips), total_clips=total_clips,
                )
                upload_semaphore = asyncio.Semaphore(self.settings.max_concurrent_uploads)

                async def upload_single_clip(i: int, clip_path: str, segment: ClipPlanSegment) -> ClipArtifact:
                    async with upload_semaphore:
                        clip_start = time.perf_counter()
                        upload_result = await self.s3_upload_service.upload_clip(
                            local_path=clip_path,
                            job_id=job_id,
                            clip_index=i,
                            user_id=request.owner_user_id,
                            metadata={
                                "virality_score": segment.virality_score,
                                "layout_type": segment.layout_type,
                                "start_time_ms": segment.start_time_ms,
                                "end_time_ms": segment.end_time_ms,
                            },
                        )
                        clip_upload_durations_seconds.append(time.perf_counter() - clip_start)

                    return ClipArtifact(
                        clip_index=i,
                        s3_url=upload_result.s3_url,
                        duration_ms=clip_durations_ms.get(i, segment.end_time_ms - segment.start_time_ms),
                        start_time_ms=segment.start_time_ms,
                        end_time_ms=segment.end_time_ms,
                        virality_score=segment.virality_score,
                        layout_type=segment.layout_type,
                        summary=segment.summary,
                        tags=segment.tags or [],
                        render_fallback=segment.render_fallback,
                        description=segment.description,
                        chapters=self._chapter_dicts(segment),
                        editorial=editorial_summary(segment.editorial),
                        chat=segment.chat,
                    )

                upload_tasks = [
                    upload_single_clip(i, clip_path, segment)
                    for i, (clip_path, segment) in enumerate(rendered_clips)
                ]
                stage_start = time.perf_counter()
                clip_artifacts = await asyncio.gather(*upload_tasks)
                stage_timings["uploading"] = time.perf_counter() - stage_start

                clip_artifacts = sorted(clip_artifacts, key=lambda x: x.clip_index)

                logger.info(f"All {len(clip_artifacts)} clips uploaded")

            processing_time = time.time() - start_time
            rendered_output_bytes = sum(os.path.getsize(path) for path, _ in rendered_clips if os.path.isfile(path))
            capture_memory("before_manifest_upload")

            # Build API cost breakdown
            api_costs: dict[str, Any] = {}
            total_cost = source_context_cost
            if source_context:
                api_costs['source_context'] = {
                    'provider': 'openrouter', 'model': self.settings.source_context_model,
                    'estimated_cost_usd': source_context['cost_usd'],
                    'attempts': len(source_context['requests']), 'cost_incomplete': source_context['cost_incomplete'],
                }

            if transcription_result.api_costs:
                tc = transcription_result.api_costs
                api_costs["transcription"] = {
                    "provider": tc.provider,
                    "model": tc.model,
                    "audio_duration_seconds": round(tc.audio_duration_seconds, 1),
                    "estimated_cost_usd": tc.estimated_cost_usd,
                    "attempts": tc.attempts,
                    "cost_incomplete": tc.cost_incomplete,
                }
                total_cost += tc.estimated_cost_usd

            if clip_plan.api_costs:
                pc = clip_plan.api_costs
                api_costs["planning"] = {
                    "provider": pc.provider,
                    "model": pc.model,
                    "prompt_tokens": pc.prompt_tokens,
                    "completion_tokens": pc.completion_tokens,
                    "total_tokens": pc.total_tokens,
                    "estimated_cost_usd": pc.estimated_cost_usd,
                    "attempts": pc.attempts,
                    "cost_incomplete": pc.cost_incomplete,
                }
                total_cost += pc.estimated_cost_usd

            if layout_vision_cost:
                api_costs["layout_vision"] = {
                    "provider": provider_of(self.settings),
                    "model": self.settings.layout_vision_model if uses_openrouter(self.settings) else active_model(self.settings),
                    "estimated_cost_usd": round(layout_vision_cost, 6),
                }
                total_cost += layout_vision_cost

            if editorial_service.requests or coherence_service.requests:
                api_costs['editorial'] = {
                    'provider': provider_of(self.settings), 'model': judge_model(coherence_service),
                    'cost_incomplete': bool(getattr(editorial_service, 'cost_incomplete', False) or getattr(coherence_service, 'cost_incomplete', False)),
                    'prompt_tokens': editorial_service.input_tokens + coherence_service.input_tokens,
                    'completion_tokens': editorial_service.output_tokens + coherence_service.output_tokens,
                    'estimated_cost_usd': editorial_service.estimated_cost_usd + coherence_service.estimated_cost_usd,
                    'attempts': editorial_service.requests + coherence_service.requests,
                }
                total_cost += editorial_service.estimated_cost_usd + coherence_service.estimated_cost_usd
            if reviewer.repair_requests:
                api_costs['editorial_repair'] = {'provider': provider_of(self.settings), 'model': reviewer.repair_model(),
                    'estimated_cost_usd': reviewer.repair_cost, 'attempts': reviewer.repair_requests}
                total_cost += reviewer.repair_cost
            if editorial_vision.requests:
                api_costs['editorial_vision'] = {'provider': provider_of(self.settings), 'model': editorial_vision._model(),
                    'cost_incomplete': not uses_openrouter(self.settings),
                    'estimated_cost_usd': editorial_vision.cost_usd, 'attempts': editorial_vision.requests,
                    # Later visual flags were advisory: no frame checks were left (BUG-039).
                    'budget_exhausted': editorial_vision.budget_exhausted}
                total_cost += editorial_vision.cost_usd
            api_costs["total_estimated_cost_usd"] = round(total_cost, 6)
            api_costs["cost_incomplete"] = any(section.get("cost_incomplete", False) for section in api_costs.values() if isinstance(section, dict))

            logger.info(f"Job {job_id} total API cost: ${total_cost:.6f}")

            metrics = {
                'diagnostics': self._diagnostics.snapshot(),
                'pipeline_stages': self._stage_progress.update('completed'),
                # Jev plans from the full source; otherwise only the range is analyzed.
                "analysis_duration_seconds": video_duration if jev_enabled else max(
                    0, (effective_end_time if effective_end_time is not None else video_duration)
                    - (request.start_time_seconds or 0),
                ),
                "requested_settings": {
                    "clipping_mode": self.settings.clipping_mode,
                    # Gemini and custom endpoints plan with their own model, not the OpenRouter preset's.
                    "planner_model": self.settings.planner_model if uses_openrouter(self.settings) else active_model(self.settings),
                    # A continued run transcribed nothing; Advanced mode then has no transcription model.
                    "transcription_model": (
                        "saved transcript" if request.resume_transcript_path and not is_partial_transcript(request.resume_transcript_path)
                        else self.settings.local_whisper_model if self.settings.transcription_source == "local"
                        else self.settings.transcription_model),
                    "aspect_ratio": request.aspect_ratio,
                    "layout_style": request.layout_style,
                    "layout_vision_enabled": self.settings.layout_vision_enabled,
                    "pacing": request.pacing,
                    "video_speed": request.video_speed,
                    "include_title": request.include_title,
                    "clip_request": request.clip_request,
                },
                "transcription_status": transcription_status,
                "planning_source": "visual" if visual_frames else "transcript",
                "visual_frame_count": len(visual_frames),
                "captions_status": (
                    "unavailable_without_transcript" if transcription_status != "available"
                    else "enabled" if request.include_captions else "disabled_by_request"
                ),
                "stage_durations_seconds": {
                    stage: round(duration, 3)
                    for stage, duration in stage_timings.items()
                },
                "clip_render_durations_seconds": [round(d, 3) for d in clip_render_durations_seconds],
                "clip_upload_durations_seconds": [round(d, 3) for d in clip_upload_durations_seconds],
                "planned_clip_count": len(clip_plan.segments),
                "rendered_clip_count": len(clip_artifacts),
                "failed_clip_count": len(failed_clips),
                "rejected_clip_count": rejected_clips,
                "failed_clips": failed_clips,
                "unsearched_parts": getattr(clip_plan, "unsearched", []),
                # Clips with pauses put back only because the review's allowance, or its limit for one clip, was used up.
                "clips_with_unreviewed_cuts": sum(bool(segment.editorial and segment.editorial.get('cuts_unreviewed')) for _, segment in rendered_clips),
                "uploaded_clip_count": len(clip_artifacts),
                "source_video_size_bytes": download_result.file_size_bytes,
                "rendered_output_bytes": rendered_output_bytes,
                "peak_rss_mb": round(peak_rss_mb, 1),
                "clip_layouts": sorted(clip_layouts, key=lambda c: c["clip_index"]),
                # False means vertical clips were letterboxed because OpenCV or
                # the face model is missing, not because of the video.
                "smart_framing_available": self.rendering_service.layout_analyzer.available,
                "stage_memory_mb": {
                    stage: round(rss, 1)
                    for stage, rss in stage_memory_mb.items()
                },
                "api_costs": api_costs,
            }
            if edit_audit and edit_audit.get('chat'):
                metrics["chat_check"] = chat_summary(edit_audit['chat'])
            # Which Gemini Decision model checked how many clips, and how many were made without its review (Both, days used).
            gemini_review = gemini_review_summary(edit_audit['candidates']) if edit_audit else None
            if gemini_review:
                metrics["gemini_review"] = gemini_review

            job_output = JobOutput(
                job_id=job_id,
                source_video_url=request.video_url,
                source_video_title=download_result.metadata.title,
                source_video_description=(getattr(download_result.metadata, "description", None) or "")[:20000],
                source_video_channel=getattr(download_result.metadata, "uploader", None),
                source_video_duration_seconds=download_result.metadata.duration_seconds,
                total_clips=len(clip_artifacts),
                clips=clip_artifacts,
                user_id=request.owner_user_id,
                transcript_url=transcript_upload.s3_url,
                plan_url=plan_upload.s3_url,
                processing_time_seconds=processing_time,
                metrics=metrics,
            )

            if self.local_mode:
                self._save_local_json(job_id, "job_output", asdict(job_output))
            else:
                await self.s3_upload_service.upload_job_output(job_output)

            webhook_output = {
                "total_clips": len(clip_artifacts),
                "source_video_title": job_output.source_video_title,
                "source_video_url": job_output.source_video_url,
                "source_video_description": job_output.source_video_description,
                "source_video_channel": job_output.source_video_channel,
                "source_video_duration_seconds": job_output.source_video_duration_seconds,
                "processing_time_seconds": processing_time,
                "metrics": metrics,
                "clips": [
                    {
                        "clip_index": clip.clip_index,
                        "s3_url": clip.s3_url,
                        "duration_ms": clip.duration_ms,
                        "start_time_ms": clip.start_time_ms,
                        "end_time_ms": clip.end_time_ms,
                        "virality_score": clip.virality_score,
                        "layout_type": clip.layout_type,
                        "render_fallback": clip.render_fallback,
                        "summary": clip.summary,
                        "tags": clip.tags or [],
                        "description": clip.description,
                        "chapters": clip.chapters,
                    }
                    for clip in clip_artifacts
                ],
                "transcript_url": job_output.transcript_url,
                "plan_url": job_output.plan_url,
            }

            self._update_progress(
                job_id, JobStatus.COMPLETED, 100,
                "Processing complete!",
                clips_completed=len(clip_artifacts), total_clips=total_clips,
                output=webhook_output,
            )

            logger.info(f"Job {job_id} metrics: {json.dumps(metrics, sort_keys=True)}")
            logger.info(f"Job {job_id} completed in {processing_time:.1f}s with {len(clip_artifacts)} clips")

            return ClippingJobResult(
                job_id=job_id,
                status=JobStatus.COMPLETED,
                output=job_output,
                processing_time_seconds=processing_time,
            )

        except Exception as e:
            if saved_local_output is not None:
                logger.warning("Local clips saved; final bookkeeping failed (%s)", type(e).__name__)
                self._update_progress(
                    job_id, JobStatus.COMPLETED, 100, "Clips saved locally",
                    clips_completed=saved_local_output.total_clips,
                    total_clips=saved_local_output.total_clips,
                )
                return ClippingJobResult(
                    job_id=job_id,
                    status=JobStatus.COMPLETED,
                    output=saved_local_output,
                    processing_time_seconds=time.time() - start_time,
                )
            failure_code = safe_failure_code(e)
            http_status = getattr(e, "status_code", None)
            if type(http_status) is not int or not 100 <= http_status <= 599:
                http_status = None
            logger.error("Job %s failed at %s: %s (HTTP %s)", job_id, current_stage, failure_code, http_status)
            public_error = str(e) if isinstance(e, CoherenceRejected) else safe_processing_error(e)
            if edit_audit is not None:
                edit_audit['planner'] = getattr(self.intelligence_planner, 'audit', {'requests': []})
                if isinstance(e, NoClipCandidatesError):
                    edit_audit['outcome'] = 'no_candidates'
                    if e.reason: edit_audit['outcome_reason'] = e.reason
                elif edit_audit['outcome'] == 'reviewing': edit_audit['outcome'] = 'review_failed'
                try: save_edit_audit()
                except Exception: logger.warning('Edit audit could not be saved')

            self._update_progress(
                job_id, JobStatus.FAILED, 0,
                "Processing failed",
                error=public_error,
            )

            return ClippingJobResult(
                job_id=job_id,
                status=JobStatus.FAILED,
                error=public_error,
                processing_time_seconds=time.time() - start_time,
                failure_code=failure_code,
                failure_stage=current_stage,
                http_status=http_status,
            )

        finally:
            heartbeat.cancel()
            await asyncio.gather(heartbeat, return_exceptions=True)
            CURRENT.reset(diagnostics_token)
            await self.rendering_service.close()
            # Completed local clips and JSON have already been copied to the
            # output directory. The work directory can contain a downloaded
            # source and intermediate audio/video, so remove it in both modes.
            if os.path.isdir(work_dir):
                try:
                    shutil.rmtree(work_dir)
                except Exception as e:
                    logger.warning(f"Failed to cleanup work dir: {e}")

            self.webhook_service.clear_job_tracking(job_id)
            self._current_callback_url = None
            self._current_external_job_id = None
            self._current_owner_user_id = None


    async def _check_chat(
        self,
        job_id: str,
        request: ClippingJobRequest,
        clips: list[ClipPlanSegment],
        video_duration: float,
        end_time_seconds: Optional[float],
        edit_audit: dict,
        stage: str,
        read: Optional[dict] = None,
    ) -> None:
        """Mark each selected clip that holds a big Twitch chat reaction and keep that moment out of pacing cuts.

        Never fails the job and never removes, rescores or reorders a clip. The
        report, with the reactions no clip covers, is saved as chat_signals.json.
        `read` is the reading made before picking (_read_chat); without one, the file is read here.
        """
        self._update_progress(job_id, JobStatus.PLANNING, 36, "Checking Twitch chat...", stage_id=stage)
        spans = [(clip.start_time_ms, clip.end_time_ms) for clip in clips]
        if read is not None:
            # The reading made before picking, matched to the clips now selected.
            report = {**read, 'spikes': match_spikes(read.get('spikes', []), spans)} if read.get('status') == 'checked' else dict(read)
        else:
            try:
                # The whole video: Jev picks can reach past a preferred range. Only the checks keep to it.
                report = await asyncio.to_thread(analyze_chat, request.chat_path, request.video_url, video_duration, spans)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Chat check failed; rendering the clips without it")
                report = {'status': 'skipped', 'reason': 'error'}
        for spike in report.get('spikes', []):
            # Review & edit can hold alternatives with the same span; each gets the badge.
            for clip in (c for c in clips if spike['clip_ms'] == [c.start_time_ms, c.end_time_ms]):
                if clip.chat is None or spike['people'] > clip.chat['people']:
                    clip.chat = clip_chat(spike)
                # Chat answering the streamer (a poll, yes or no) points at nothing on screen.
                if spike['label'] in NOT_ON_SCREEN:
                    continue
                # Chat reacted to something on screen, often without speech: tight pacing must not cut it.
                if clip.editorial is None:
                    clip.editorial = empty_report()
                protected = protected_interval(spike, clip.start_time_ms, clip.end_time_ms)
                if protected:
                    clip.editorial.setdefault('protected_source', []).append(protected)
        edit_audit['chat'] = report
        # A skipped file is decided in milliseconds; its reason must not be lost to the progress rate limit.
        self._last_progress_key = None
        self._update_progress(job_id, JobStatus.PLANNING, 37, chat_summary(report), stage_id=stage)

    async def _read_chat(self, job_id: str, request: ClippingJobRequest, video_duration: float) -> dict:
        """The chat file read before picking: its reactions over the whole video, not yet matched to clips.
        A problem with the file becomes a skip reason; it never fails the job."""
        self._update_progress(job_id, JobStatus.PLANNING, 26, "Reading Twitch chat...")
        try:
            report = await asyncio.to_thread(analyze_chat, request.chat_path, request.video_url, video_duration, [])
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Reading the chat failed; picking clips without it")
            report = {'status': 'skipped', 'reason': 'error'}
        self._last_progress_key = None
        if report.get('status') == 'checked':
            count = len(picker_reactions(report))
            line = (f"Twitch chat read: {count} big reaction{'s' if count != 1 else ''} for the picker to look at."
                    + (f" {report['warning']}" if report.get('warning') else ''))
        else:
            line = chat_summary(report)
        self._update_progress(job_id, JobStatus.PLANNING, 27, line)
        return report

    async def _listen(self, job_id: str, request: ClippingJobRequest, video_path: str, video_duration: float,
                      jev_enabled: bool) -> dict:
        """Reactions heard in the job's sound, saved as sound_reactions.json. Without Jev, only the chosen
        range is listened to (clips come only from it); with Jev and a range, the range and 5 minutes either
        side (its picks may reach past it). A continued job reuses the scan of the same video and range that its own
        folder or the earlier run's holds. It never fails the job."""
        if jev_enabled:
            start = None if request.start_time_seconds is None else max(0.0, request.start_time_seconds - JEV_LISTEN_MARGIN_SECONDS)
            end = None if request.end_time_seconds is None else request.end_time_seconds + JEV_LISTEN_MARGIN_SECONDS
        else:
            start, end = request.start_time_seconds, request.end_time_seconds
        try:
            size = os.path.getsize(video_path)
        except OSError:
            size = None
        own = self._saved_sound_report(os.path.join(self._get_local_output_dir(job_id), 'sound_reactions.json'),
                                       start, end, size) if self.local_mode else None
        saved = own or (self._saved_sound_report(self._earlier_file(request, 'sound_reactions'), start, end, size)
                        if self.local_mode else None)
        if saved is not None:
            report = saved
        else:
            # The progress key is new, so this line isn't dropped by the rate limit after the one before.
            self._last_progress_key = None
            self._update_progress(job_id, JobStatus.PLANNING, 27, "Listening for reactions in the sound...")
            loop = asyncio.get_running_loop()
            total = round(((end if end is not None else video_duration) - (start or 0.0)) / 60)

            def heard_so_far(seconds: float) -> None:
                loop.call_soon_threadsafe(self._update_progress, job_id, JobStatus.PLANNING, 27,
                                          f"Listening for reactions in the sound ({round(seconds / 60)} of {total} min)...")

            try:
                report = await asyncio.to_thread(listen_for_reactions, video_path, video_duration, start, end, None, heard_so_far)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Listening for reactions failed; picking clips without it")
                report = {'status': 'skipped', 'reason': 'error'}
            report = {**report, 'video_bytes': size, 'requested': [start, end]}
        self._last_progress_key = None
        self._update_progress(job_id, JobStatus.PLANNING, 28, sound_summary(report))
        # An earlier run's scan is kept here too, for this job's own Continue (BUG-316).
        if self.local_mode and own is None:
            try:
                self._save_local_json(job_id, 'sound_reactions', report)
            except Exception:
                logger.warning("Could not save sound_reactions.json", exc_info=True)
        return report

    @staticmethod
    def _saved_sound_report(path: Optional[str], start: Optional[float], end: Optional[float], size: Optional[int]) -> Optional[dict]:
        """The scan saved at `path` when it is of the same video and range (a continued job), or None."""
        try:
            if not path or not os.path.isfile(path) or os.path.getsize(path) > 2 * 1024 * 1024:
                return None
            with open(path, encoding='utf-8') as file:
                report = json.load(file)
        except (OSError, ValueError):
            return None
        if (isinstance(report, dict) and report.get('status') == 'checked' and size is not None
                and report.get('video_bytes') == size and report.get('requested') == [start, end]
                and isinstance(report.get('reactions'), list)):
            return report
        return None

    def _save_chat_report(self, job_id: str, report: dict) -> None:
        """chat_signals.json: every reaction, the clip it is in, and what each check found."""
        if not self.local_mode:
            return
        try:
            self._save_local_json(job_id, 'chat_signals', report)
        except OSError:
            logger.warning("Could not save chat_signals.json", exc_info=True)

    async def _find_chat_clips(
        self,
        job_id: str,
        report: dict,
        clips: list[ClipPlanSegment],
        planning_args: dict,
        clip_plan: ClipPlanResponse,
        video_path: str,
        work_dir: str,
        video_duration: float,
        jev_enabled: bool,
        stage: str,
        review: Callable[[ClipPlanSegment], Any],
        judged: list[tuple[int, int]] = (),
        speech_required: bool = False,
    ) -> list[ClipPlanSegment]:
        """Clips found where chat reacted but no clip is, checked against the frames and transcript there.

        Each check is one planner request on a short window around one reaction,
        strongest first, 10 to 15 per job. A clip is kept only when it scores at
        least min_clip_score, holds most of the moment chat reacted to, shares no
        footage with another clip and, with Jev, passes review. There is no limit
        on how many are kept. A failed check skips that reaction; an error that
        would fail every check ends them. Selected clips are never touched.

        `judged` are moments the planner or Jev already turned down; they are not
        argued again. With `speech_required` (Jev review in Automatic, which needs
        speech), reactions over silence are skipped instead of paid for.
        """
        min_seconds, max_seconds = resolve_clip_duration_bounds(
            planning_args['duration_ranges'], planning_args['min_duration_seconds'], planning_args['max_duration_seconds'])
        todo = spikes_to_check(report, check_limit(video_duration), judged,
                               planning_args.get('start_time_seconds'), planning_args.get('end_time_seconds'))
        if not todo:
            return []
        if not getattr(self.settings, 'chat_moment_checks', True):
            # Settings: "Look at chat moments no clip covers" (on by default, the Claude plan included;
            # each check is one more request, and the plan's limit stops them at once: fails_every_request).
            report['checks'] = {'status': 'skipped', 'reason': 'turned_off'}
            return []
        if is_longform(planning_args['aspect_ratio'], min_seconds):
            report['checks'] = {'status': 'skipped', 'reason': 'longform'}
            return []
        sees_images = self.intelligence_planner.sees_images()
        transcript = getattr(planning_args.get('transcript_result'), 'segments', None) or []
        # Without Jev, clips come only from the chosen part of the video; with it, the range is a preference.
        range_start, range_end = (None, None) if jev_enabled else (planning_args.get('start_time_seconds'), planning_args.get('end_time_seconds'))
        found: list[ClipPlanSegment] = []

        def collides(candidate: ClipPlanSegment) -> bool:
            # Chat clips share no footage with any other clip, render padding included.
            return any(candidate.start_time_ms < c.end_time_ms + CLIP_GAP_MS and c.start_time_ms < candidate.end_time_ms + CLIP_GAP_MS
                       for c in clips + found)

        failures_in_a_row = 0
        on_plan = provider_of(self.settings) == 'claude-plan'
        # Why the checks end before every moment was looked at: a key of STOP_REASONS (BUG-316).
        stopped: Optional[str] = None
        for number, spike in enumerate(todo, 1):
            if on_plan and claude_plan.near_limit():
                # The plan warned it's close to its limit: these checks are optional, the rest of the job isn't.
                stopped = 'plan_near_limit'
                break
            if any(near_clip(spike, c.start_time_ms, c.end_time_ms) for c in found):
                spike['check'] = {'status': 'skipped', 'reason': 'near_a_found_clip'}
                continue
            seconds = spike['time_ms'] // 1000
            self._update_progress(job_id, JobStatus.PLANNING, 38,
                f"Looking at chat moment {number} of {len(todo)} ({seconds // 3600}:{seconds // 60 % 60:02d}:{seconds % 60:02d})...",
                stage_id=stage)
            window = chat_window(spike, max_seconds, video_duration, range_start, range_end)
            speech = any(window[0] * 1000 <= s.start_time_ms and s.end_time_ms <= window[1] * 1000 for s in transcript)
            if window[1] - window[0] < min_seconds:
                spike['check'] = {'status': 'no_clip', 'reason': 'outside_the_chosen_range'}
                continue
            if not speech and not sees_images:
                spike['check'] = {'status': 'no_clip', 'reason': 'needs_a_model_that_sees_images'}
                continue
            if not speech and speech_required:
                # The review (Jev, or Gemini Decision alone) reads the words: a silent moment can't pass it.
                spike['check'] = {'status': 'no_clip', 'reason': 'review_needs_speech'}
                continue
            audit_before = getattr(self.intelligence_planner, 'audit', None)
            first_request = len(audit_before['requests']) if audit_before else 0
            plan = None
            try:
                frames = await sample_frames_at(
                    video_path, os.path.join(work_dir, 'chat_frames', str(spike['time_ms'])), frame_times(spike, window),
                ) if sees_images else []
                moment = planner_moment(spike, [(c.start_time_ms, c.end_time_ms, c.summary) for c in clips + found])
                plan = await self.intelligence_planner.plan_clips(**{
                    **planning_args, 'max_clips': 1, 'auto_clip_count': False, 'frames': frames,
                    'start_time_seconds': window[0], 'end_time_seconds': window[1],
                    'jev_enabled': False, 'chat_moment': moment, 'progress': None, 'chat_reactions': None, 'picture_strips': None,
                    'sound_reactions': None,
                })
                self._add_planning_costs(clip_plan, plan)
                failures_in_a_row = 0
                segment = plan.segments[0] if plan.segments else None
                if segment is None:
                    reason = 'nothing_there'
                elif getattr(segment, '_unscored', False) or segment.virality_score < self.settings.min_clip_score:
                    reason = 'score_too_low'
                elif not covers_moment(spike, segment.start_time_ms, segment.end_time_ms):
                    reason = 'misses_the_moment'
                elif collides(segment):
                    reason = 'overlaps_a_clip'
                else:
                    # Review may move the clip's edges, so the moment and overlap are checked again after it.
                    reason = await review(segment)
                    if reason is None and not covers_moment(spike, segment.start_time_ms, segment.end_time_ms):
                        reason = 'misses_the_moment'
                    elif reason is None and collides(segment):
                        reason = 'overlaps_a_clip'
            except asyncio.CancelledError:
                raise
            except Exception as error:
                # The final review's limits or key stop the job, as they do for planned clips.
                if type(error).__name__ == "GeminiDecisionError":
                    raise
                logger.warning("Chat moment at %ss could not be checked: %s", seconds, type(error).__name__)
                spike['check'] = {'status': 'failed'}
                failures_in_a_row += 1
                try:
                    raise_if_stopped()
                except Exception as stop:
                    # The Claude plan stopped answering: spend nothing more on optional checks.
                    stopped = stop_reason(stop)
                    break
                # A bad key, no credits or a missing model fails every check alike; one refused moment does not.
                if fails_every_request(error):
                    stopped = stop_reason(error)
                    break
                if failures_in_a_row >= MAX_FAILED_CHECKS_IN_A_ROW:
                    stopped = 'failures'
                    break
                continue
            finally:
                audit = getattr(self.intelligence_planner, 'audit', None)
                if audit:
                    # A planner that had no audit yet starts one with this request.
                    new_records = audit['requests'][first_request if audit is audit_before else 0:]
                    for record in new_records:
                        record['kind'] = 'chat'
                    if plan is None:
                        # The planner bills each attempt before it fails; those calls still cost money.
                        self._add_failed_request_costs(clip_plan, new_records)
                if plan is None:
                    self._mark_unpriced(clip_plan)
            if reason:
                spike['check'] = {'status': 'no_clip', 'reason': reason}
                if reason == 'review_budget':
                    stopped = reason
                    break
                continue
            segment.chat = clip_chat(spike, found=True)
            protected = protected_interval(spike, segment.start_time_ms, segment.end_time_ms)
            if protected:
                if segment.editorial is None:
                    segment.editorial = empty_report()
                segment.editorial.setdefault('protected_source', []).append(protected)
            spike['check'] = {'status': 'clip', 'clip_ms': [segment.start_time_ms, segment.end_time_ms],
                              'score': round(segment.virality_score, 3), 'title': segment.summary}
            found.append(segment)
        # A check that failed didn't look at its moment.
        checked = sum(1 for s in todo if s.get('check', {}).get('status') not in (None, 'failed'))
        report['checks'] = {'status': 'done', 'checked': checked, 'clips_found': len(found),
                            **({'reason': stopped, 'left': len(todo) - checked} if stopped and checked < len(todo) else {})}
        if found:
            self._update_progress(job_id, JobStatus.PLANNING, 39,
                f"Found {len(found)} more clip{'s' if len(found) != 1 else ''} from Twitch chat", stage_id=stage)
        return sorted(found, key=lambda c: c.start_time_ms)

    @staticmethod
    def _add_planning_costs(clip_plan: ClipPlanResponse, extra: ClipPlanResponse) -> None:
        """Count a follow-up planner request's usage in the run's planning costs."""
        if not extra.api_costs:
            return
        if not clip_plan.api_costs:
            clip_plan.api_costs = extra.api_costs
            return
        for name in ('prompt_tokens', 'completion_tokens', 'total_tokens', 'estimated_cost_usd', 'attempts'):
            setattr(clip_plan.api_costs, name, getattr(clip_plan.api_costs, name) + getattr(extra.api_costs, name))
        clip_plan.api_costs.cost_incomplete = clip_plan.api_costs.cost_incomplete or extra.api_costs.cost_incomplete

    def _mark_unpriced(self, clip_plan: ClipPlanResponse) -> None:
        """After a follow-up request that failed: when nobody can tell what it cost, the run's total says so (BUG-255)."""
        if getattr(self.intelligence_planner, '_unpriced_request', False) is True:
            if not clip_plan.api_costs:
                clip_plan.api_costs = PlanningApiCosts(provider=provider_of(self.settings))
            clip_plan.api_costs.cost_incomplete = True

    def _add_failed_request_costs(self, clip_plan: ClipPlanResponse, records: list[dict]) -> None:
        """Count planner requests that were billed but ended in an error, from their audit records."""
        used = [r['usage'] for r in records if isinstance(r.get('usage'), dict)]
        if not used:
            return
        if not clip_plan.api_costs:
            clip_plan.api_costs = PlanningApiCosts(provider=provider_of(self.settings))
        costs = clip_plan.api_costs
        for usage in used:
            for name in ('prompt_tokens', 'completion_tokens', 'total_tokens'):
                setattr(costs, name, getattr(costs, name) + (usage.get(name) or 0))
            if usage.get('cost') is None:
                costs.cost_incomplete = True
            else:
                costs.estimated_cost_usd += usage['cost']
            costs.attempts += 1

    @staticmethod
    def _earlier_file(request: ClippingJobRequest, name: str) -> Optional[str]:
        """A file the run this one continues left beside its transcript, or None for a new run."""
        if not request.resume_transcript_path:
            return None
        return os.path.join(os.path.dirname(request.resume_transcript_path), f"{name}.json")

    def _get_local_output_dir(self, job_id: str) -> str:
        """Get the local output directory for a job, creating it if needed."""
        output_dir = os.path.join(self.settings.local_output_dir, job_id)
        os.makedirs(output_dir, exist_ok=True)
        return output_dir

    def _save_partial_transcript(self, job_id: str, segments: list, language: Optional[str],
                                 transcript_range: tuple, until: float, duration: float, left_out: Iterable[dict] = ()) -> None:
        """The words transcribed so far, so a run that stops can continue after them (BUG-029)."""
        self._save_local_json(job_id, "transcript.partial", {
            "segments": [asdict(segment) for segment in segments],
            "full_text": " ".join(segment.text for segment in segments),
            "language": language,
            "status": "available",
            "captions_available": bool(segments),
            "source_range": [transcript_range[0], until],
            "partial_until_seconds": until,
            "left_out": list(left_out),
            "source_duration_seconds": duration,
        }, compact=True)

    def _save_local_json(self, job_id: str, name: str, data: dict, compact: bool = False) -> str:
        """Save a JSON artifact to the local output directory."""
        output_dir = self._get_local_output_dir(job_id)
        if name == 'job_output' and getattr(self, '_diagnostics', None):
            data.setdefault('metrics', {})['diagnostics'] = self._diagnostics.snapshot()
        path = os.path.join(output_dir, f"{name}.json")
        temporary_path = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=output_dir,
                prefix=f".{name}.", suffix=".tmp", delete=False,
            ) as f:
                temporary_path = f.name
                json.dump(data, f, indent=None if compact else 2, default=str,
                          separators=(",", ":") if compact else None)
                f.flush()
                os.fsync(f.fileno())
            os.replace(temporary_path, path)
        finally:
            if temporary_path and os.path.exists(temporary_path):
                os.unlink(temporary_path)
        logger.info(f"Saved {name}.json locally: {path}")
        return path

    def _check_output_space(self, work_dir: str, review_source: Optional[str] = None, local: bool = False, duration: float = 0.0,
                            fps: float = 30.0) -> None:
        """Stop before anything is paid for when the output drive has no room for clips (BUG-234).

        On the work folder's own drive clips are linked, not copied, and a download has just shown there is room.
        `review_source`: the video Review & edit will keep beside its project. It is copied there when it is the
        person's own file (`local`) or lies on another drive, and a preview of it is always made.
        """
        needed = MIN_OUTPUT_FREE_BYTES
        try:
            output_dir = os.path.abspath(self.settings.local_output_dir)
            os.makedirs(output_dir, exist_ok=True)
            same_drive = os.stat(output_dir).st_dev == os.stat(work_dir).st_dev
            if same_drive and not review_source:
                return
            if review_source:
                needed += int(max(0.0, duration) * PREVIEW_BYTES_PER_SECOND * (1.5 if fps > 31 else 1))
                if local or not same_drive:
                    needed += os.path.getsize(review_source)
            free = shutil.disk_usage(output_dir).free
        except OSError as error:
            logger.warning("Free space of the output drive could not be read: %s", type(error).__name__)
            return
        if free < needed:
            raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))

    def _save_clips_locally(
        self,
        job_id: str,
        rendered_clips: list[tuple[str, ClipPlanSegment]],
        durations_ms: Optional[dict[int, int]] = None,
        progress=None,
        unsaved: Optional[list[tuple[int, Exception]]] = None,
    ) -> list[ClipArtifact]:
        """Copy rendered clips to the local output directory.

        A clip that can't be saved goes to ``unsaved`` with its error, and the others go on; without
        that list the error is raised. A clip keeps its number, so what is known about it still fits.
        """
        artifacts = []
        for i, (clip_path, segment) in enumerate(rendered_clips):
            try:
                artifacts.append(self._save_clip_locally(job_id, i, clip_path, segment, durations_ms))
            except OSError as error:
                # Half a copy is no clip, and on a full drive its space is needed for the list of the others.
                for name in (f"clip_{i:02d}.mp4", f"clip_{i:02d}.srt", f"clip_{i:02d}.youtube.txt"):
                    try:
                        os.unlink(os.path.join(self.settings.local_output_dir, job_id, name))
                    except OSError:
                        pass
                if unsaved is None:
                    raise
                logger.error("clip_%02d could not be saved to the output folder: %s", i, error)
                unsaved.append((i, error))
            if progress: progress(i + 1, len(rendered_clips))
        return artifacts

    def _save_clip_locally(self, job_id: str, i: int, clip_path: str, segment: ClipPlanSegment,
                           durations_ms: Optional[dict[int, int]]) -> ClipArtifact:
        output_dir = self._get_local_output_dir(job_id)
        dest = os.path.join(output_dir, f"clip_{i:02d}.mp4")
        # The work directory is removed after the job. Linking on the same
        # filesystem keeps the saved clip without duplicating its bytes at
        # the point when all rendered clips and the downloaded source are
        # still present. Copy when the output folder is on another volume
        # or its filesystem does not permit hard links.
        try:
            os.link(clip_path, dest)
        except OSError as error:
            if error.errno not in (errno.EXDEV, errno.EPERM, errno.EACCES,
                                   getattr(errno, "ENOTSUP", errno.EPERM),
                                   getattr(errno, "EOPNOTSUPP", errno.EPERM)):
                raise
            shutil.copy2(clip_path, dest)
        file_size = os.path.getsize(dest)
        logger.info(f"Saved clip_{i:02d}.mp4 ({file_size / 1024 / 1024:.1f} MB): {dest}")

        subtitle_url = None
        if segment.subtitle_path and os.path.isfile(segment.subtitle_path):
            srt_dest = os.path.join(output_dir, f"clip_{i:02d}.srt")
            shutil.copy2(segment.subtitle_path, srt_dest)
            subtitle_url = f"file://{os.path.abspath(srt_dest)}"
        if segment.description or segment.output_chapters:
            self._write_upload_notes(os.path.join(output_dir, f"clip_{i:02d}.youtube.txt"), segment)

        return ClipArtifact(
            clip_index=i,
            s3_url=f"file://{os.path.abspath(dest)}",
            duration_ms=(durations_ms or {}).get(i, segment.end_time_ms - segment.start_time_ms),
            start_time_ms=segment.start_time_ms,
            end_time_ms=segment.end_time_ms,
            virality_score=segment.virality_score,
            layout_type=segment.layout_type,
            summary=segment.summary,
            tags=segment.tags or [],
            render_fallback=segment.render_fallback,
            description=segment.description,
            chapters=self._chapter_dicts(segment),
            subtitle_url=subtitle_url,
            editorial=editorial_summary(segment.editorial),
            chat=segment.chat,
        )

    @staticmethod
    def _chapter_dicts(segment: ClipPlanSegment) -> Optional[list[dict]]:
        """Chapters on the clip's timeline, or None when there are too few for
        YouTube (it needs three or more, the first at 0:00)."""
        if len(segment.output_chapters) < 3:
            return None
        return [{"time_ms": t_ms, "title": title} for t_ms, title in segment.output_chapters]

    @staticmethod
    def _write_upload_notes(path: str, segment: ClipPlanSegment) -> None:
        """Title, description, chapters and tags ready to paste into an upload."""
        def stamp(ms: int) -> str:
            s = ms // 1000
            return f"{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"

        lines = [segment.summary or "", ""]
        if segment.description:
            lines += [segment.description, ""]
        if len(segment.output_chapters) >= 3:
            lines += [f"{stamp(t_ms)} {title}" for t_ms, title in segment.output_chapters] + [""]
        if segment.tags:
            lines.append("Tags: " + ", ".join(str(tag) for tag in segment.tags))
        try:
            with open(path, "w", encoding="utf-8") as f:
                f.write("\n".join(lines).strip() + "\n")
        except OSError as e:
            logger.warning(f"Could not write upload notes: {e}")

    def _filter_transcript_for_clip(
        self,
        all_segments,
        start_time_ms: int,
        end_time_ms: int,
    ):
        """Filter transcript segments that overlap with clip timeframe."""
        filtered = []
        for seg in all_segments:
            if seg.end_time_ms <= start_time_ms:
                continue
            if seg.start_time_ms >= end_time_ms:
                continue
            filtered.append(seg)
        return filtered

    async def _diagnostic_heartbeat(self):
        from dataclasses import replace
        while True:
            await asyncio.sleep(1)
            previous = self._last_live_progress
            if previous and self.progress_callback:
                try:
                    self.progress_callback(replace(previous, stages=self._stage_progress.snapshot(),
                        diagnostics=self._diagnostics.snapshot()))
                except Exception:
                    logger.debug('Live diagnostic update unavailable')

    def _update_progress(
        self,
        job_id: str,
        status: JobStatus,
        progress: float,
        step: str,
        clips_completed: int = 0,
        total_clips: int = 0,
        error: Optional[str] = None,
        output: Optional[dict] = None,
        stage_id=None, stage_percent=None, completed=None, total=None, unit=None,
    ) -> None:
        """Update job progress via callback and webhook."""
        tracker = getattr(self, '_stage_progress', None)
        stages = tracker.update(status.value, stage_id, stage_percent, completed, total, unit) if tracker else None
        diagnostics = getattr(self, '_diagnostics', None)
        if diagnostics and tracker and tracker.active:
            diagnostics.stage = tracker.active
        # Scans may decode hundreds of frames in a second. Keep the bridge
        # responsive and below its message-rate limit, while retaining state.
        key = (job_id, status.value, stage_id)
        now = time.monotonic()
        terminal = status.value in ('completed', 'failed', 'cancelled')
        if not terminal and key == getattr(self, '_last_progress_key', None) and now - getattr(self, '_last_progress_at', 0) < .15:
            return
        self._last_progress_key, self._last_progress_at = key, now
        if getattr(self, '_overall_job', None) != job_id:
            self._overall_job, self._overall_progress = job_id, 0
        self._overall_progress = max(self._overall_progress, min(100, progress))
        progress = self._overall_progress
        if self.progress_callback:
            try:
                self._last_live_progress = ClippingJobProgress(
                    job_id=job_id,
                    status=status,
                    progress_percent=progress,
                    current_step=step,
                    clips_completed=clips_completed,
                    total_clips=total_clips,
                    error=error, stages=stages, diagnostics=diagnostics.snapshot() if diagnostics else None,
                )
                self.progress_callback(self._last_live_progress)
            except Exception as e:
                logger.warning(f"Progress callback failed: {e}")

        if self._current_callback_url:
            self._send_webhook(
                job_id=job_id,
                status=status,
                progress=progress,
                step=step,
                clips_completed=clips_completed,
                total_clips=total_clips,
                error=error,
                output=output,
            )

    def _send_webhook(
        self,
        job_id: str,
        status: JobStatus,
        progress: float,
        step: str,
        clips_completed: int = 0,
        total_clips: int = 0,
        error: Optional[str] = None,
        output: Optional[dict] = None,
    ) -> None:
        """Send webhook notification for job status update."""
        event_map = {
            JobStatus.PENDING: "job.started",
            JobStatus.DOWNLOADING: "job.progress",
            JobStatus.TRANSCRIBING: "job.progress",
            JobStatus.PLANNING: "job.progress",
            JobStatus.RENDERING: "job.progress",
            JobStatus.UPLOADING: "job.progress",
            JobStatus.COMPLETED: "job.completed",
            JobStatus.FAILED: "job.failed",
        }
        event = event_map.get(status, "job.progress")

        status_map = {
            JobStatus.PENDING: "queued",
            JobStatus.DOWNLOADING: "running",
            JobStatus.TRANSCRIBING: "running",
            JobStatus.PLANNING: "running",
            JobStatus.RENDERING: "running",
            JobStatus.UPLOADING: "running",
            JobStatus.COMPLETED: "succeeded",
            JobStatus.FAILED: "failed",
        }
        api_status = status_map.get(status, "running")

        is_terminal = status in (JobStatus.COMPLETED, JobStatus.FAILED)
        if not is_terminal and not self.webhook_service.should_send_progress(job_id):
            return

        payload = self.webhook_service.build_payload(
            event=event,
            job_id=job_id,
            status=api_status,
            progress_percent=progress,
            current_step=step,
            external_job_id=self._current_external_job_id,
            owner_user_id=self._current_owner_user_id,
            clips_completed=clips_completed,
            total_clips=total_clips,
            error=error,
            output=output,
        )

        logger.info("Sending webhook event: %s", event)

        try:
            asyncio.create_task(
                self.webhook_service.send(self._current_callback_url, payload)
            )
        except RuntimeError as e:
            logger.warning(f"Could not send webhook (no event loop): {e}")
