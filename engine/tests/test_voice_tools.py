"""BUG-120: narration that is not in Latin letters.

The word tokens keep a-z and 0-9 only, so a script line in Devanagari, Cyrillic or Chinese has few or
no tokens. The check used to score "no tokens on either side" as a perfect match, and the aligner
skipped such words as "only symbols". Both now say what happened: the paragraph was not compared, and
its words were not matched. English lines, and lines in accented Latin letters, are scored as before.
"""

from longform import voice_tools

HINDI = "नमस्ते दुनिया"  # "namaste duniya"
RUSSIAN = "привет мир"  # "privet mir"


def test_a_line_in_another_script_is_not_compared_instead_of_scoring_100_percent():
    for line in (HINDI, RUSSIAN):
        assert voice_tools.subtokens(line.split()[0]) == []
        assert voice_tools.check_ratio(line, "something else entirely")[0] is None
        assert voice_tools.check_ratio(line, line)[0] is None
        assert voice_tools.check_ratio(line, "")[0] is None


def test_a_mostly_non_latin_line_with_a_number_or_a_name_is_still_not_compared():
    # A few Latin tokens in a Hindi line would be scored against everything that was heard.
    assert voice_tools.check_ratio(HINDI + " 2024 में NASA", "namaste duniya")[0] is None


def test_text_written_without_spaces_is_not_scored_on_the_few_latin_tokens_in_it():
    # One "word" here is a whole clause. A digit or a name inside it gives it a token, and the line
    # would be scored on those tokens alone: 100% for a garbled take, or 0% for a good one.
    japanese = (
        "東京は2024年にオリンピックを開催しました。"
        " NASAも参加しました。"
    )
    assert voice_tools.check_ratio(japanese, "東京は2024年に何か NASA")[0] is None
    chinese = "我们在2024年去了北京。"
    assert voice_tools.check_ratio(chinese, "2024")[0] is None
    thai = "สวัสดีครับ ปี 2024"
    assert voice_tools.check_ratio(thai, "2024")[0] is None


def test_english_lines_are_scored_as_before():
    exact, script, heard = voice_tools.check_ratio("The cat sat on 3 mats.", "the cat sat on three mats")
    assert exact == 1.0
    assert script == heard == ["the", "cat", "sat", "on", "three", "mats"]
    assert voice_tools.check_ratio("The cat sat on the mat", "a dog ran off")[0] < 0.5
    # One word in another alphabet does not switch the check off for an English line.
    ratio = voice_tools.check_ratio("The value of π is known", "the value of pi is known")[0]
    assert ratio is not None and 0.8 < ratio < 1.0
    # Nothing to say and nothing heard is still a match; so is a line of symbols only.
    assert voice_tools.check_ratio("", "")[0] == 1.0
    assert voice_tools.check_ratio("— …", "")[0] == 1.0


def test_accented_latin_text_is_scored_as_before():
    # Accented letters are dropped on both sides alike, so these lines compare as they always did.
    assert voice_tools.check_ratio("À bientôt", "à bientôt")[0] == 1.0
    assert voice_tools.check_ratio("Il va à Paris", "il va à paris")[0] == 1.0
    assert voice_tools.check_ratio("à é", "")[0] == 1.0


def test_a_word_in_another_script_is_something_to_hear():
    for word in ("नमस्ते", "привет", "π", "東京", "cat", "3"):
        assert voice_tools.nothing_to_hear(word) is False, word
    # Symbols, and Latin words the tokens drop on both sides alike, are skipped as before.
    for word in ("—", "…", "...", "“”", "", "à", "é", "À"):
        assert voice_tools.nothing_to_hear(word) is True, word
