"""BUG-029: a dropped connection must not end cloud transcription within seconds, and a run that
stops part-way keeps the chunks it already paid for so Continue transcribes only the rest.
"""

import asyncio
import json
from dataclasses import asdict
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from clip_engine.services import ai_clipping_pipeline as pipeline_module
from clip_engine.services import transcription_service as stt
from clip_engine.services.ai_clipping_pipeline import AIClippingPipeline, ClippingJobRequest, JobStatus
from clip_engine.services.intelligence_planner import ClipPlanResponse, ClipPlanSegment
from clip_engine.services.rendering_service import RenderingService, RenderResult
from clip_engine.services.transcription_service import TranscriptionResult, TranscriptSegment, TranscriptWord

TURBO = stt.BUDGET_TRANSCRIPTION_MODEL


def reply(text="Hello.", start=.1, end=.5):
    return {"text": text, "words": [{"word": text, "start": start, "end": end}], "usage": {"seconds": 2, "cost": 0.001}}


@pytest.fixture
def service(monkeypatch):
    svc = stt.TranscriptionService.__new__(stt.TranscriptionService)
    svc.settings = SimpleNamespace(transcription_model=TURBO, openrouter_api_key="test-key", transcription_diarize=True)
    svc.progress_callback = None
    sleeps = []
    monkeypatch.setattr(stt.asyncio, "sleep", AsyncMock(side_effect=lambda seconds: sleeps.append(seconds)))
    monkeypatch.setattr(stt.random, "uniform", lambda *_: 0)
    svc.sleeps = sleeps
    return svc


def run(service, monkeypatch, tmp_path, responses, duration=2):
    path = tmp_path / "source.wav"
    path.write_bytes(b"offline audio")
    request = AsyncMock(side_effect=responses)
    monkeypatch.setattr(service, "_request_transcript", request)
    monkeypatch.setattr(service, "_audio_duration", lambda _: duration)
    monkeypatch.setattr(service, "_extract_chunk", lambda *a: None)
    result = asyncio.run(service.transcribe_audio(str(path)))
    return result, [c.args[3] for c in request.call_args_list]


def test_a_short_connection_drop_is_retried_on_the_same_model(service, monkeypatch, tmp_path):
    dropped = stt._dropped_connection
    result, models = run(service, monkeypatch, tmp_path, [dropped(), dropped(), dropped(), reply()])
    assert result.full_text == "Hello."
    assert models == [TURBO] * 4
    assert service.sleeps == [2.0, 5.0, 10.0]
    assert result.api_costs.attempts == 4


def test_a_connection_that_stays_down_fails_after_about_two_minutes_without_switching_models(service, monkeypatch, tmp_path):
    with pytest.raises(stt.TranscriptionProviderError) as caught:
        run(service, monkeypatch, tmp_path, [stt._dropped_connection() for _ in range(10)])
    assert caught.value.reason == "network"
    assert service.sleeps == list(stt.CONNECTION_RETRY_WAITS)
    assert 90 <= sum(service.sleeps) <= 150
    # Seven requests to the one model: the old code dropped three models in about seven seconds.
    assert len(service._request_transcript.call_args_list) == 7
    assert {c.args[3] for c in service._request_transcript.call_args_list} == {TURBO}


def test_a_provider_error_or_slow_answer_keeps_the_old_recovery(service, monkeypatch, tmp_path):
    # A 503 or a read timeout reached the provider: one retry, then the next model, as before.
    result, models = run(service, monkeypatch, tmp_path, [stt.TranscriptionProviderError("network", 503),
                                                          stt.TranscriptionProviderError("network"), reply()])
    assert models == [TURBO, TURBO, stt.BUDGET_FALLBACK_MODEL]
    assert result.full_text == "Hello."


def test_a_reply_lost_while_the_connection_goes_down_waits_on_the_same_model(service, monkeypatch, tmp_path):
    # The audio went out, then Wi-Fi dropped before the answer came back, and stayed down a while.
    lost, dropped = stt._lost_reply, stt._dropped_connection
    result, models = run(service, monkeypatch, tmp_path, [lost(), dropped(), dropped(), reply()])
    assert result.full_text == "Hello."
    assert models == [TURBO] * 4
    assert service.sleeps == [2.0, 5.0, 10.0]


def test_two_lost_replies_move_to_the_next_model_without_extra_charged_retries(service, monkeypatch, tmp_path):
    # A reply lost after the audio was sent may already be charged: two on one model at most, as before.
    lost = stt._lost_reply
    result, models = run(service, monkeypatch, tmp_path, [lost(), lost(), reply()])
    assert models == [TURBO, TURBO, stt.BUDGET_FALLBACK_MODEL]
    assert result.full_text == "Hello."


def test_a_reply_lost_after_the_audio_was_sent_is_marked_as_such(monkeypatch, tmp_path):
    import httpx

    def reset(request):
        raise httpx.ReadError("connection reset while reading the reply", request=request)

    real = httpx.AsyncClient

    class Offline(real):
        def __init__(self, *args, **kwargs):
            kwargs.pop("transport", None)
            super().__init__(*args, transport=httpx.MockTransport(reset), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", Offline)
    svc = stt.TranscriptionService.__new__(stt.TranscriptionService)
    svc.settings = SimpleNamespace(transcription_source="endpoint", transcription_endpoint_url="http://127.0.0.1:1/v1",
                                   transcription_endpoint_api_key="", transcription_endpoint_model="whisper-1")
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")
    with pytest.raises(stt.TranscriptionProviderError) as caught:
        asyncio.run(svc._request_endpoint_transcript(str(audio), None, None, "whisper-1"))
    assert getattr(caught.value, "reply_lost", False)
    assert not stt._connection_lost(caught.value)


def test_connect_failures_are_marked_as_dropped_connections(tmp_path):
    svc = stt.TranscriptionService.__new__(stt.TranscriptionService)
    # Nothing listens on port 1: the connection is refused before anything is sent.
    svc.settings = SimpleNamespace(transcription_source="endpoint", transcription_endpoint_url="http://127.0.0.1:1/v1",
                                   transcription_endpoint_api_key="", transcription_endpoint_model="whisper-1")
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")
    with pytest.raises(stt.TranscriptionProviderError) as caught:
        asyncio.run(svc._request_endpoint_transcript(str(audio), None, None, "whisper-1"))
    assert stt._connection_lost(caught.value)


def test_each_finished_chunk_but_the_last_is_handed_on_with_where_it_ends(service, monkeypatch, tmp_path):
    saved = []
    service.chunk_callback = lambda segments, language, until, left_out: saved.append((len(segments), until))
    responses = [reply("One.", 10, 11), reply("Two.", 10, 11), reply("Three.", 10, 11)]
    path = tmp_path / "source.wav"
    path.write_bytes(b"audio")
    monkeypatch.setattr(service, "_request_transcript", AsyncMock(side_effect=responses))
    monkeypatch.setattr(service, "_audio_duration", lambda _: 900)
    monkeypatch.setattr(service, "_extract_chunk", lambda *a: None)
    asyncio.run(service.transcribe_audio(str(path), timeline_offset_seconds=60))
    # Three five-minute chunks starting 60 s into the source: saved after the first two.
    assert saved == [(1, 360.0), (2, 660.0)]


def segment(start_ms, text):
    return TranscriptSegment(start_ms, start_ms + 800, text, words=[TranscriptWord(text, start_ms, start_ms + 800)])


def write_partial(path, until, rows, start=None, duration=900.0):
    path.write_text(json.dumps({
        "segments": [asdict(s) for s in rows], "full_text": " ".join(s.text for s in rows), "language": "en",
        "status": "available", "captions_available": True, "source_range": [start, until],
        "partial_until_seconds": until, "source_duration_seconds": duration}), encoding="utf-8")
    return str(path)


def test_a_partial_transcript_gives_its_words_and_where_to_continue(tmp_path):
    path = write_partial(tmp_path / stt.PARTIAL_TRANSCRIPT_NAME, 600.0, [segment(1000, "One."), segment(400_000, "Two.")])
    assert stt.is_partial_transcript(path)
    rows, language, until, left_out = stt.load_partial_transcript(path, (None, None), 900.0)
    assert [r.text for r in rows] == ["One.", "Two."]
    assert (language, until, left_out) == ("en", 600.0, [])
    # Another video length, or a range ending before where it stopped, is refused.
    for wanted, duration in [((None, None), 1200.0), ((None, 500.0), 900.0)]:
        with pytest.raises(stt.SavedTranscriptError):
            stt.load_partial_transcript(path, wanted, duration)
    # A partial starting later than this run needs is refused too.
    (tmp_path / "later").mkdir()
    later = write_partial(tmp_path / "later" / stt.PARTIAL_TRANSCRIPT_NAME, 600.0, [segment(130_000, "Mid.")], start=120.0)
    with pytest.raises(stt.SavedTranscriptError):
        stt.load_partial_transcript(later, (60.0, None), 900.0)


def test_a_segment_crossing_the_stop_point_is_kept_and_a_partial_may_start_earlier(tmp_path):
    # The last word of the saved chunk was given to it by its midpoint (299.5 s) but ends after 300 s.
    crossing = TranscriptSegment(290_000, 300_200, "Long sentence", words=[TranscriptWord("Long", 290_000, 291_000),
                                                                          TranscriptWord("sentence", 299_000, 300_200)])
    path = write_partial(tmp_path / stt.PARTIAL_TRANSCRIPT_NAME, 300.0, [segment(1000, "Early."), crossing])
    rows, _, _, _ = stt.load_partial_transcript(path, (None, None), 900.0)
    assert [r.text for r in rows] == ["Early.", "Long sentence"]
    # Saved by a full-source run, continued for a range starting at 60 s: what comes before it is left out.
    rows, _, until, _ = stt.load_partial_transcript(path, (60.0, None), 900.0)
    assert [r.text for r in rows] == ["Long sentence"] and until == 300.0


def test_joining_drops_the_words_the_padded_window_heard_again():
    prefix = [segment(290_000, "Before.")]
    continuation = [
        TranscriptSegment(296_000, 301_500, "again new", words=[TranscriptWord("again", 296_000, 297_000), TranscriptWord("new", 300_500, 301_500)]),
        segment(310_000, "Later."),
    ]
    joined = stt.join_after(prefix, continuation, 300.0)
    assert [s.text for s in joined] == ["Before.", "new", "Later."]
    assert joined[1].start_time_ms == 300_500


def _line(*words):
    timed = [TranscriptWord(text, start, end) for text, start, end in words]
    return TranscriptSegment(timed[0].start_time_ms, timed[-1].end_time_ms, " ".join(w.word for w in timed), words=timed)


def _joined_words(saved, continued, left_out=()):
    return [w.word for s in stt.join_after([saved], [continued], 300.0, left_out) for w in s.words]


def test_a_word_at_the_stop_that_both_runs_time_a_little_differently_stays_once():
    """BUG-312: the same word at 299.95 s and at 300.05 s was there twice, or not at all."""
    after = ("market", 300_400, 300_800)
    # Saved just before the stop, heard again just after it.
    assert _joined_words(_line(("the", 299_300, 299_600), ("stock", 299_800, 300_100)),
                         _line(("the", 299_320, 299_620), ("Stock,", 299_900, 300_200), after)) == ["the", "stock", "market"]
    # The first run heard it just after the stop and left it to the next one, which hears it just before.
    assert _joined_words(_line(("the", 299_300, 299_600)),
                         _line(("the", 299_320, 299_620), ("stock", 299_800, 300_100), after),
                         [{"word": "stock", "at": 300.05}]) == ["the", "stock", "market"]
    # Heard and left out, and on the same side now: once.
    assert _joined_words(_line(("the", 299_300, 299_600)),
                         _line(("stock", 299_900, 300_200), after), [{"word": "stock", "at": 300.02}]) == ["the", "stock", "market"]
    # A saved word that the second run times a little further away is not taken for one that was left out.
    assert _joined_words(_line(("stock", 299_400, 299_700)), _line(("stock", 299_670, 299_970), after)) == ["stock", "market"]


def test_a_word_written_another_way_and_a_real_repeat_are_told_apart_at_the_stop():
    after = ("dollars", 300_400, 300_800)
    assert _joined_words(_line(("twenty", 299_760, 300_080)), _line(("20", 299_780, 300_100), after)) == ["twenty", "dollars"]
    # "no no": each saved word answers for one word only.
    assert _joined_words(_line(("no", 299_800, 299_980)),
                         _line(("no", 299_810, 299_990), ("no", 300_020, 300_200), after)) == ["no", "no", "dollars"]


def test_a_stopped_run_saves_the_words_it_left_to_the_next_part(tmp_path):
    """BUG-312: without them, Continue can't tell a word nobody kept from one that is there already."""
    path = write_partial(tmp_path / stt.PARTIAL_TRANSCRIPT_NAME, 300.0, [segment(1000, "One.")])
    data = json.loads((tmp_path / stt.PARTIAL_TRANSCRIPT_NAME).read_text(encoding="utf-8"))
    data["left_out"] = [{"word": "stock", "at": 300.05}, {"word": 3, "at": 1}, {"word": "x", "at": -1}, "odd"]
    (tmp_path / stt.PARTIAL_TRANSCRIPT_NAME).write_text(json.dumps(data), encoding="utf-8")
    assert stt.load_partial_transcript(path, (None, None), 900.0)[3] == [{"word": "stock", "at": 300.05}]


@pytest.fixture
def local_pipeline(monkeypatch, tmp_path):
    monkeypatch.setattr(pipeline_module.CoherenceReviewer, "prepare", AsyncMock(return_value=True))
    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "local_mode", True)
    monkeypatch.setattr(settings, "local_output_dir", str(tmp_path / "out"))
    monkeypatch.setattr(settings.__class__, "temp_directory", property(lambda self: str(tmp_path / "work")))
    calls = SimpleNamespace(starts=[], planned=[])

    def build(stop_after_first_chunk=False):
        pipeline = AIClippingPipeline()
        pipeline.local_mode = True

        async def download(url, output_dir):
            meta = SimpleNamespace(title="Test", duration_seconds=900.0, width=1920, height=1080)
            return SimpleNamespace(video_path=str(tmp_path / "source.mp4"), metadata=meta, file_size_bytes=1)

        async def transcribe(video_path, work_dir, keyterms=None, start_seconds=None, end_seconds=None, language=None, chunk_offset=0):
            calls.starts.append(start_seconds)
            calls.offsets = getattr(calls, "offsets", []) + [chunk_offset]
            calls.language = language
            if stop_after_first_chunk:
                # The first five minutes come back and are saved, then the connection stays down.
                pipeline.transcription_service.chunk_callback([segment(1000, "First.")], "en", 300.0)
                raise stt._dropped_connection()
            begin = round((start_seconds or 0) * 1000)
            # transcribe() pads its window back 5 s: the first words here are already in the saved part.
            rows = [segment(begin - 4000, "First."), segment(begin + 1000, "Second."), segment(begin + 400_000, "Third.")]
            return TranscriptionResult(segments=rows, full_text="First. Second. Third.", language="en")

        async def plan(**kwargs):
            calls.planned.append([s.text for s in kwargs["transcript_result"].segments])
            return ClipPlanResponse(segments=[ClipPlanSegment(0, 20_000, 0.8)], total_clips=1)

        async def render(request):
            open(request.output_path, "wb").write(b"mp4")
            return RenderResult(output_path=request.output_path, file_size_bytes=3, duration_ms=20_000)

        monkeypatch.setattr(pipeline.video_downloader, "download_video", download)
        monkeypatch.setattr(pipeline.transcription_service, "transcribe", transcribe)
        monkeypatch.setattr(pipeline.intelligence_planner, "plan_clips", plan)
        monkeypatch.setattr(pipeline.rendering_service, "render_clip", render)
        return pipeline

    return build, calls, tmp_path / "out"


def test_a_run_stopped_mid_transcription_continues_after_the_saved_part(local_pipeline):
    build, calls, out = local_pipeline
    failed = asyncio.run(build(stop_after_first_chunk=True).process_video(ClippingJobRequest(video_url="local.mp4", job_id="first")))
    assert failed.status == JobStatus.FAILED and failed.failure_stage == "transcription"
    partial = out / "first" / stt.PARTIAL_TRANSCRIPT_NAME
    saved = json.loads(partial.read_text())
    assert saved["partial_until_seconds"] == 300.0 and saved["source_range"] == [None, 300.0]
    assert not (out / "first" / "transcript.json").exists()

    resumed = asyncio.run(build().process_video(ClippingJobRequest(
        video_url="local.mp4", job_id="second", resume_transcript_path=str(partial))))
    assert resumed.status == JobStatus.COMPLETED, resumed.error
    # Only the rest was transcribed, the saved words weren't repeated, and its chunks are numbered after the saved one.
    assert calls.starts == [None, 300.0]
    assert calls.offsets[-1] == 1
    assert calls.planned[-1] == ["First.", "Second.", "Third."]
    whole = json.loads((out / "second" / "transcript.json").read_text())
    assert [s["text"] for s in whole["segments"]] == ["First.", "Second.", "Third."]
    assert not (out / "second" / stt.PARTIAL_TRANSCRIPT_NAME).exists()
    assert resumed.output.metrics["requested_settings"]["transcription_model"] != "saved transcript"


@pytest.mark.parametrize("chosen, used", [("auto", "en"), ("de", "de")])
def test_a_language_chosen_after_the_stop_names_the_whole_transcript(local_pipeline, monkeypatch, chosen, used):
    """Local Whisper took a German video for English and stopped; the person chooses German and presses Continue."""
    build, calls, out = local_pipeline
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "transcription_source", "local")
    monkeypatch.setattr(settings, "local_whisper_language", chosen)
    (out / "stopped").mkdir(parents=True)
    partial = write_partial(out / "stopped" / stt.PARTIAL_TRANSCRIPT_NAME, 300.0, [segment(1000, "First.")])
    assert json.loads(open(partial, encoding="utf-8").read())["language"] == "en"
    resumed = asyncio.run(build().process_video(ClippingJobRequest(
        video_url="local.mp4", job_id="second", resume_transcript_path=str(partial))))
    assert resumed.status == JobStatus.COMPLETED, resumed.error
    assert calls.language == used
    assert json.loads((out / "second" / "transcript.json").read_text(encoding="utf-8"))["language"] == used


@pytest.mark.parametrize("partial_until, expected_offset", [(120.0, 1), (240.0, 2)])
def test_resuming_gemini_partial_transcript_divides_chunk_offset_by_120s(local_pipeline, monkeypatch, partial_until, expected_offset):
    build, calls, out = local_pipeline
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "transcription_source", "gemini")
    partial_dir = out / "gemini-partial"
    partial_dir.mkdir(parents=True)
    partial = write_partial(partial_dir / stt.PARTIAL_TRANSCRIPT_NAME, partial_until, [segment(1000, "First.")])

    resumed = asyncio.run(build().process_video(ClippingJobRequest(
        video_url="local.mp4", job_id=f"gemini-resume-{int(partial_until)}", resume_transcript_path=str(partial))))
    assert resumed.status == JobStatus.COMPLETED, resumed.error
    assert calls.starts[-1] == partial_until
    assert calls.offsets[-1] == expected_offset


@pytest.mark.parametrize("saved, chosen, source, told", [
    ("en", "auto", "local", "en"),       # settled on by the stopped run
    ("en", "hi", "local", "hi"),         # another one is chosen in Settings now: that one counts
    ("English", "auto", "local", None),  # another service's name for it is no code Whisper knows
    (None, "auto", "local", None),       # it was never sure
    ("en", "auto", "cloud", None),
])
def test_continue_keeps_only_a_language_whisper_can_go_on_with(local_pipeline, monkeypatch, saved, chosen, source, told):
    build, calls, out = local_pipeline
    settings = pipeline_module.get_settings()
    monkeypatch.setattr(settings, "transcription_source", source)
    monkeypatch.setattr(settings, "local_whisper_language", chosen)
    folder = out / "language"
    folder.mkdir(parents=True)
    path = write_partial(folder / stt.PARTIAL_TRANSCRIPT_NAME, 300.0, [segment(1000, "First.")])
    data = json.loads((folder / stt.PARTIAL_TRANSCRIPT_NAME).read_text(encoding="utf-8"))
    (folder / stt.PARTIAL_TRANSCRIPT_NAME).write_text(json.dumps({**data, "language": saved}), encoding="utf-8")
    pipeline = build()
    asked = []
    real = pipeline.transcription_service.transcribe

    async def transcribe(**options):
        asked.append(options.get("language"))
        return await real(**options)

    monkeypatch.setattr(pipeline.transcription_service, "transcribe", transcribe)
    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url="local.mp4", job_id="again", resume_transcript_path=path)))
    assert result.status == JobStatus.COMPLETED, result.error
    assert asked == [told]
