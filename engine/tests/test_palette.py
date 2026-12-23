"""The Style workspace's reference board picture (engine/longform/palette.py)."""

import importlib.util
from pathlib import Path

import pytest
from PIL import Image

PALETTE = Path(__file__).resolve().parents[1] / "longform" / "palette.py"
spec = importlib.util.spec_from_file_location("longform_palette", PALETTE)
palette = importlib.util.module_from_spec(spec)
spec.loader.exec_module(palette)


def picture(path, colour):
    Image.new("RGB", (64, 48), colour).save(path)
    return str(path)


def colours_on(sheet):
    return {colour for _, colour in Image.open(sheet).convert("RGB").getcolors(1 << 24)}


def test_the_board_draws_every_reference_and_skips_one_it_cannot_read(tmp_path):
    # BUG-275: the first 24 were drawn, and one bad picture ended the whole drawing.
    paths = [picture(tmp_path / f"{n}.png", (n * 4, 200, 90)) for n in range(30)]
    broken = tmp_path / "broken.png"
    broken.write_bytes(b"not a picture")
    out = tmp_path / "board.png"
    result = palette.board(str(out), [paths[0], str(broken), *paths[1:]])
    assert result["ok"] and result["skipped"] == 1
    drawn = colours_on(out)
    assert {(n * 4, 200, 90) for n in range(30)} <= drawn
    assert result["width"] == 1600 and result["height"] < 3000


def test_a_picture_that_is_too_large_is_skipped(tmp_path, monkeypatch):
    monkeypatch.setattr(palette, "MAX_PIXELS", 100)
    small = tmp_path / "small.png"
    Image.new("RGB", (8, 8), (250, 10, 10)).save(small)
    result = palette.board(str(tmp_path / "board.png"), [picture(tmp_path / "huge.png", (1, 2, 3)), str(small)])
    assert result["skipped"] == 1 and (250, 10, 10) in colours_on(tmp_path / "board.png")


def test_nothing_readable_and_unreadable_colours_still_say_so(tmp_path, capsys):
    broken = tmp_path / "broken.png"
    broken.write_bytes(b"x")
    for call in (lambda: palette.board(str(tmp_path / "out.png"), [str(broken)]), lambda: palette.colours(str(broken), 6)):
        with pytest.raises(SystemExit):
            call()
        assert "error" in capsys.readouterr().out
