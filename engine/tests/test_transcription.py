"""Offline tests for BridgeClip's OpenRouter transcription parsing and vocabulary hints."""

import pytest

from clip_engine.services.transcription_service import TranscriptSegment, TranscriptWord, find_sentence_end_boundary, last_sentence_end_between, split_long_lines, whole_word_end

from clip_engine.error_policy import safe_failure_code, safe_processing_error
from clip_engine.services.transcription_service import (
    TranscriptionError,
    TranscriptionProviderError,
    TranscriptionService,
    normalize_keyterms,
)


def parse(words, *, duration=20.0, text="spoken words", usage=None, model=None):
    service = TranscriptionService.__new__(TranscriptionService)
    response = {"text": text, "words": words, "language": "en", "usage": usage or {}}
    return service._parse_openrouter_response(response, duration, model)


def word(text, start, end, speaker=None):
    return {"word": text, "start": start, "end": end, "speaker": speaker}


def test_provider_http_400_keeps_a_safe_actionable_code():
    error = TranscriptionProviderError("bad_request", 400)
    assert safe_processing_error(error) == "Transcription request rejected by provider"
    assert safe_failure_code(error) == "transcription.bad_request"
    assert error.status_code == 400


def test_missing_word_timestamps_has_its_own_code():
    error = TranscriptionError("Transcription response did not include word timestamps", reason="missing_word_timestamps")
    assert safe_processing_error(error) == "Transcription response lacked word timestamps"
    assert safe_failure_code(error) == "transcription.missing_word_timestamps"


class TestParseTranscriptionResponse:
    def test_splits_on_speaker_change_and_sentence_end(self):
        result = parse([
            word("So", 0.0, 0.2, 0), word("anyway.", 0.3, 0.8, 0),
            word("No", 1.0, 1.2, 1), word("way.", 1.2, 1.6, 1),
        ])
        assert [s.text for s in result.segments] == ["So anyway.", "No way."]
        assert [s.speaker_label for s in result.segments] == ["S1", "S2"]

    def test_timestamps_stay_on_audio_timeline(self):
        result = parse([word("Hi.", 4.0, 8.0)])
        assert result.segments[0].start_time_ms == 4000
        assert result.segments[0].end_time_ms == 8000

    def test_no_diarization_leaves_speaker_blank(self):
        result = parse([word("Just", 0.0, 0.2), word("me.", 0.2, 0.5)])
        assert len(result.segments) == 1
        assert result.segments[0].speaker_label is None

    @pytest.mark.parametrize("words", [[word("bad", None, 1.0)], [word("bad", 2.0, 1.0)], [word("bad", 40.0 + i, 41.0 + i) for i in range(5)]])
    def test_rejects_invalid_timestamps(self, words):
        with pytest.raises(TranscriptionProviderError):
            parse(words)

    @pytest.mark.parametrize("model", ["openai/whisper-large-v3-turbo", "microsoft/mai-transcribe-2"])
    def test_one_odd_word_does_not_refuse_the_reply(self, model):
        # BUG-222: a blank word, or an end seconds after the sound, cost a whole paid part.
        result = parse([
            word("So", 1.0, 1.4), word(" ", 1.4, 1.5), word("it", 1.5, 1.5), word("began", 1.5, 2.0), word("late.", 19.0, 23.0), word("ghost", 30.0, 31.0),
        ], model=model)
        words = [w for s in result.segments for w in s.words]
        assert [w.word for w in words] == ["So", "it", "began", "late."]
        assert words[-1].end_time_ms == 20_000

    def test_whisper_words_with_one_start_all_get_a_length(self):
        result = parse([word("it", 1.5, 1.5), word("really", 1.5, 1.5), word("began.", 1.5, 2.1)], model="openai/whisper-large-v3")
        assert [(w.start_time_ms, w.end_time_ms) for w in result.segments[0].words] == [(1500, 1700), (1700, 1900), (1900, 2100)]

    def test_two_speakers_at_once_keep_their_times(self):
        result = parse([word("Yes", 1.0, 2.0, 0), word("No", 1.0, 1.8, 1)], model="microsoft/mai-transcribe-2")
        assert [(s.text, s.start_time_ms, s.end_time_ms) for s in result.segments] == [("Yes", 1000, 2000), ("No", 1000, 1800)]

    @pytest.mark.parametrize("mark", ["।", "॥", "۔", "؟"])
    def test_other_scripts_end_a_sentence_too(self, mark):
        result = parse([word("एक", 0.0, 0.4), word("दो" + mark, 0.5, 0.9), word("तीन", 1.0, 1.4)])
        assert [s.text for s in result.segments] == ["एक दो" + mark, "तीन"]

    def test_requires_word_timings_for_spoken_text(self):
        with pytest.raises(Exception, match="word timestamps"):
            parse([], text="Hello")

    def test_uses_returned_usage(self):
        result = parse([word("Hi.", 0.0, 0.2)], usage={"seconds": 3.5, "cost": 0.01})
        assert result.api_costs.audio_duration_seconds == 3.5
        assert result.api_costs.estimated_cost_usd == 0.01


def spoken(count, *, word_ms=300, gap_ms=100, pauses=(), start=0):
    """Words without punctuation; `pauses` maps a word's index to the silence before it."""
    words, at, pauses = [], start, dict(pauses)
    for index in range(count):
        at += pauses.get(index, 0)
        words.append(TranscriptWord(f"w{index}", at, at + word_ms))
        at += word_ms + gap_ms
    return TranscriptSegment(words[0].start_time_ms, words[-1].end_time_ms, " ".join(w.word for w in words), "S1", words, ["(laughter)"])


def test_words_an_older_transcript_saved_without_a_length_get_one():
    from clip_engine.services.transcription_service import _saved_segment, _with_lengths
    lines = [[("So", 1000, 1400), ("it.", 1500, 1500)], [("Really", 1500, 1500), ("began", 1500, 2100), ("late", 9000, 9000)]]
    first, second = _with_lengths([_saved_segment({
        "start_time_ms": raw[0][1], "end_time_ms": raw[-1][2], "text": " ".join(w for w, _, _ in raw),
        "words": [{"word": w, "start_time_ms": a, "end_time_ms": b} for w, a, b in raw]}) for raw in lines])
    assert [(w.start_time_ms, w.end_time_ms) for w in first.words] == [(1000, 1400), (1500, 1700)]
    assert [(w.start_time_ms, w.end_time_ms) for w in second.words] == [(1700, 1900), (1900, 2100), (9000, 9040)]
    assert (first.end_time_ms, second.start_time_ms, second.end_time_ms) == (1700, 1700, 9040)


class TestSpeechWithoutPunctuation:
    """BUG-225: a minute on one line, and clips that ended inside a word."""

    def test_a_long_line_is_split_at_its_longest_pauses(self):
        line = spoken(150, pauses={40: 900, 90: 1200, 120: 500})
        lines = split_long_lines([line])
        assert all(part.end_time_ms - part.start_time_ms <= 20_000 for part in lines)
        assert {"w40", "w90"} <= {part.words[0].word for part in lines}
        assert [w for part in lines for w in part.words] == line.words, "every word stays, with its times"
        assert " ".join(part.text for part in lines) == line.text
        assert {part.speaker_label for part in lines} == {"S1"}
        assert [part.audio_events for part in lines] == [[]] * (len(lines) - 1) + [["(laughter)"]]

    def test_without_any_pause_it_is_split_near_the_middle(self):
        lines = split_long_lines([spoken(75, gap_ms=0)])
        assert [len(part.words) for part in lines] in ([37, 38], [38, 37])

    def test_short_lines_and_lines_without_word_times_stay(self):
        whole = TranscriptSegment(0, 90_000, "no word times")
        short = spoken(10)
        assert split_long_lines([whole, short]) == [whole, short]

    def test_a_clip_ends_at_the_next_pause(self):
        lines = split_long_lines([spoken(150, pauses={90: 1200})])
        end = next(w.end_time_ms for part in lines for w in part.words if w.word == "w89")
        assert find_sentence_end_boundary(lines, end - 3000) == end
        assert find_sentence_end_boundary(lines, end + 100) == end, "just after it: the same end"
        assert find_sentence_end_boundary(lines, end + 700) == end + 700, "already in the silence"
        assert last_sentence_end_between(lines, end - 5000, end + 5000) == end

    def test_without_a_pause_near_it_ends_after_the_word(self):
        lines = split_long_lines([spoken(150)])
        assert find_sentence_end_boundary(lines, 20_150) == 20_300
        assert find_sentence_end_boundary(lines, 20_350) == 20_350, "between two words"
        assert last_sentence_end_between(lines, 10_000, 30_000) is None
        assert whole_word_end(lines, 20_150) == 20_000
        assert whole_word_end(lines, 20_350) == 20_350

    def test_a_sentence_end_still_comes_first(self):
        words = [TranscriptWord("One", 0, 400), TranscriptWord("pause", 1500, 1900), TranscriptWord("end.", 2000, 2400), TranscriptWord("More", 2500, 2900)]
        line = TranscriptSegment(0, 2900, "One pause end. More", None, words)
        assert find_sentence_end_boundary([line], 300, tolerance_ms=0) == 2400
        assert last_sentence_end_between([line], 0, 2900) == 2400


class TestNormalizeKeyterms:
    def test_enforces_provider_limits(self):
        terms = ["  BridgeClip  ", "bridgeclip", "one two three four five six", "bad<chars>", "x" * 80, "", None]
        cleaned = normalize_keyterms(terms)
        assert cleaned[0] == "BridgeClip"
        assert "bridgeclip" not in cleaned
        assert not any("six" in t or "<" in t for t in cleaned)
        assert all(len(t) < 50 for t in cleaned)
        assert len(cleaned) == 2

    def test_caps_count(self):
        assert len(normalize_keyterms([f"term{i}" for i in range(1500)])) == 200
