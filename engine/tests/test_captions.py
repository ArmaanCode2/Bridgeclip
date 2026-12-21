"""Unit tests for caption generation timing and reveal behavior."""

from clip_engine.config import CaptionStyle
from clip_engine.services.caption_generator import CaptionGeneratorService
from clip_engine.services.rendering_service import RenderingService
from clip_engine.services.transcription_service import TranscriptWord


def _events(style, words, emphasis=None, tmp_path=None):
    import asyncio

    from clip_engine.services.transcription_service import TranscriptSegment

    out = tmp_path / "c.ass"
    asyncio.run(CaptionGeneratorService().generate_captions(
        transcript_segments=[TranscriptSegment(
            words[0].start_time_ms, words[-1].end_time_ms,
            " ".join(w.word for w in words), words=words,
        )],
        clip_start_ms=0, clip_end_ms=words[-1].end_time_ms + 2000, output_path=str(out),
        caption_style=style, emphasis_words=emphasis,
    ))
    return [l for l in out.read_text().splitlines() if l.startswith("Dialogue:")]


WORDS = [
    TranscriptWord(word="We", start_time_ms=0, end_time_ms=300),
    TranscriptWord(word="made", start_time_ms=300, end_time_ms=600),
    TranscriptWord(word="$14,500.", start_time_ms=600, end_time_ms=1200),
]


def test_every_preset_renders_layered_events(tmp_path):
    from clip_engine.config import get_available_presets, get_caption_preset

    for preset in get_available_presets():
        events = _events(get_caption_preset(preset["id"]), WORDS, tmp_path=tmp_path)
        assert events, preset["id"]
        # The crisp face is always the top layer.
        assert any(e.startswith("Dialogue: 4,") for e in events), preset["id"]


def test_hide_mode_hides_future_words_on_the_face(tmp_path):
    style = CaptionStyle()
    style.future_words = "hide"
    style.uppercase = False
    face = [e for e in _events(style, WORDS, tmp_path=tmp_path) if e.startswith("Dialogue: 4,")]
    assert "\\alpha&HFF&" in face[0].split("}made")[0].rsplit("{", 1)[1]
    assert "\\alpha&HFF&" not in face[-1]


def test_group_pops_in_once(tmp_path):
    style = CaptionStyle()
    face = [e for e in _events(style, WORDS, tmp_path=tmp_path) if e.startswith("Dialogue: 4,")]
    assert "\\fscx82" in face[0]
    assert not any("\\fscx82" in e for e in face[1:])


def test_group_clears_after_linger(tmp_path):
    from clip_engine.services.caption_generator import MAX_LINGER_MS

    events = _events(CaptionStyle(), WORDS, tmp_path=tmp_path)
    last_end = max(CaptionGeneratorService._parse_ass_time(e.split(",")[2]) for e in events)
    assert last_end == WORDS[-1].end_time_ms + MAX_LINGER_MS


def test_trailing_punctuation_dropped():
    service = CaptionGeneratorService()
    style = CaptionStyle()
    assert service._display_word("business.", style) == "BUSINESS"
    assert service._display_word("really?", style) == "REALLY?"
    assert service._display_word("{bad}", style) == "BAD"


def test_provider_line_breaks_cannot_inject_subtitle_script_lines(tmp_path):
    from clip_engine.config import get_caption_preset
    from clip_engine.services.transcription_service import TranscriptSegment

    injected = ("hi\r\n[V4+ Styles]\nStyle: Default,Arial,400,&H000000FF,&H000000FF,&H0,&H0,0,0,0,0,"
                "100,100,0,0,1,0,0,5,0,0,0,1\n[Events]\nDialogue: 9,0:00:00.00,9:00:00.00,Default,,0,0,0,,INJECTED")
    words = [WORDS[0], TranscriptWord(word=injected, start_time_ms=300, end_time_ms=600), WORDS[2]]
    events = _events(get_caption_preset("editorial"), words, tmp_path=tmp_path)
    lines = (tmp_path / "c.ass").read_text().splitlines()
    assert sum(line.startswith("Style:") for line in lines) == 1
    assert sum(line.startswith("[") for line in lines) == 3
    assert not any(line.startswith("Dialogue: 9,") for line in lines)
    assert all(line.startswith("Dialogue: ") for line in lines[lines.index("[Events]") + 2:])
    assert events

    cue = TranscriptWord(word="hi\n\n2\n00:00:00,000 --> 09:00:00,000\nFAKE", start_time_ms=300, end_time_ms=600)
    srt = CaptionGeneratorService().generate_srt(
        [TranscriptSegment(0, 1200, "x", words=[WORDS[0], cue, WORDS[2]])], 0, 2000, str(tmp_path / "c.srt"))
    blocks = open(srt, encoding="utf-8").read().strip().split("\n\n")
    assert len(blocks) == 1 and len(blocks[0].splitlines()) <= 4


def test_karaoke_sweep_spans_gaps_between_words(tmp_path):
    from clip_engine.config import get_caption_preset

    words = [
        TranscriptWord(word="one", start_time_ms=0, end_time_ms=200),
        TranscriptWord(word="two", start_time_ms=500, end_time_ms=700),
    ]
    face = [e for e in _events(get_caption_preset("sweep"), words, tmp_path=tmp_path)
            if e.startswith("Dialogue: 4,")]
    assert len(face) == 1
    assert "\\kf50" in face[0] and "\\kf20" in face[0]


def test_karaoke_sweep_clamps_straddling_first_word_and_sorts_words(tmp_path):
    import asyncio

    from clip_engine.config import get_caption_preset
    from clip_engine.services.transcription_service import TranscriptSegment

    words = [
        TranscriptWord(word="two", start_time_ms=5300, end_time_ms=5700),
        TranscriptWord(word="   ", start_time_ms=5250, end_time_ms=5290),
        TranscriptWord(word="one", start_time_ms=4500, end_time_ms=5200),
    ]
    out = tmp_path / "sweep.ass"
    asyncio.run(CaptionGeneratorService().generate_captions(
        transcript_segments=[TranscriptSegment(4500, 5700, "one two", words=words)],
        clip_start_ms=5000, clip_end_ms=7000, output_path=str(out),
        caption_style=get_caption_preset("sweep"),
    ))
    face = [e for e in out.read_text().splitlines() if e.startswith("Dialogue: 4,")]
    assert len(face) == 1
    assert "\\kf30" in face[0] and "\\kf40" in face[0]
    assert face[0].index("ONE") < face[0].index("TWO")

    # Equal start_time_ms ties order by end_time_ms ascending.
    tied = [
        TranscriptWord(word="second", start_time_ms=1000, end_time_ms=1500),
        TranscriptWord(word="first", start_time_ms=1000, end_time_ms=1200),
    ]
    out2 = tmp_path / "ties.ass"
    asyncio.run(CaptionGeneratorService().generate_captions(
        transcript_segments=[TranscriptSegment(1000, 1500, "first second", words=tied)],
        clip_start_ms=0, clip_end_ms=2500, output_path=str(out2),
        caption_style=get_caption_preset("sweep"),
    ))
    tied_face = [e for e in out2.read_text().splitlines() if e.startswith("Dialogue: 4,")]
    assert tied_face[0].index("FIRST") < tied_face[0].index("SECOND")


def test_emphasis_words_get_accent_color(tmp_path):
    from clip_engine.config import get_caption_preset

    style = get_caption_preset("pop")
    events = [e for e in _events(style, WORDS, ["14,500"], tmp_path) if e.startswith("Dialogue: 4,")]
    accent = CaptionGeneratorService()._hex_to_ass(style.emphasis_color)
    # Emphasized before it's spoken and while spoken, never for other words.
    assert all(f"\\1c{accent}}}$14,500" in e for e in events)
    assert not any(f"{accent}}}WE" in e or f"{accent}}}MADE" in e for e in events)


def test_caption_timebase_includes_audio_padding(monkeypatch, tmp_path):
    """Captions are timed against the padded render window and end with the edited output."""
    import asyncio

    from clip_engine.services.clip_editor import TimeMap
    from clip_engine.services.layout_analyzer import ClipLayoutPlan, LayoutType, ShotLayout
    from clip_engine.services.rendering_service import RenderRequest
    from clip_engine.services.transcription_service import TranscriptSegment

    monkeypatch.setattr(RenderingService, "_verify_ffmpeg", lambda self: None)
    service = RenderingService()
    captured = {}

    async def fake_generate(**kwargs):
        captured.update(kwargs)
        return None

    monkeypatch.setattr(service.caption_generator, "generate_captions", fake_generate)

    start_ms, duration_ms = 1000, 2000
    window_start_ms, window_ms = service._compute_padded_range(start_ms, duration_ms)
    words = [TranscriptWord(word="hello", start_time_ms=1200, end_time_ms=1600)]
    request = RenderRequest(
        video_path="in.mp4", output_path=str(tmp_path / "out.mp4"),
        start_time_ms=start_ms, end_time_ms=start_ms + duration_ms,
        source_width=1920, source_height=1080,
        transcript_segments=[TranscriptSegment(1200, 1600, "hello", words=words)],
    )
    plan = ClipLayoutPlan([ShotLayout(0, window_ms, LayoutType.SCREEN)], 1920, 1080)
    asyncio.run(service._generate_captions(
        request, 1080, 1920, window_start_ms, TimeMap([(0, window_ms)]), plan, False,
    ))

    pad_ms = service.settings.audio_padding_ms
    assert captured["clip_start_ms"] == start_ms - pad_ms
    assert captured["clip_end_ms"] == start_ms + duration_ms + pad_ms


def test_a_pause_starts_a_new_caption_group():
    from clip_engine.services.caption_generator import PAUSE_BREAK_MS

    words = [
        TranscriptWord(word="So", start_time_ms=0, end_time_ms=200),
        TranscriptWord(word="anyway", start_time_ms=250, end_time_ms=600),
        TranscriptWord(word="later", start_time_ms=600 + PAUSE_BREAK_MS + 1, end_time_ms=1500),
        TranscriptWord(word="that", start_time_ms=1500 + PAUSE_BREAK_MS, end_time_ms=2200),
    ]
    groups = CaptionGeneratorService()._group_words(words, 6)
    # Only a silence longer than PAUSE_BREAK_MS splits the line.
    assert [g.text for g in groups] == ["So anyway", "later that"]


def test_a_line_clears_during_a_pause_instead_of_holding_the_next_words(tmp_path):
    words = [
        TranscriptWord(word="hold", start_time_ms=0, end_time_ms=300),
        TranscriptWord(word="on", start_time_ms=300, end_time_ms=600),
        TranscriptWord(word="okay", start_time_ms=3000, end_time_ms=3400),
    ]
    style = CaptionStyle()
    face = [e for e in _events(style, words, tmp_path=tmp_path) if e.startswith("Dialogue: 4,")]
    # "on" is no longer highlighted until "okay" starts 2.4 s later, and "okay"
    # is not on screen during the pause.
    assert not any(e.split(",")[2] > "0:00:01.30" and e.split(",")[1] < "0:00:03.00" for e in face)
    assert not any("OKAY" in e.upper() and e.split(",")[1] < "0:00:03.00" for e in face)
