import importlib.util
import io
import json
import os
import struct
import sys
import tracemalloc
import zipfile
from pathlib import Path
from unittest import mock

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "engine" / "longform" / "skill_zip.py"
SPEC = importlib.util.spec_from_file_location("skill_zip", SCRIPT)
skill_zip = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(skill_zip)

SKILL_MD = '---\nname: brand-colors\ndescription: "Picks brand colours"\n---\n# Brand\nUse refs.\n'


def run_skill_zip(zip_path: Path, out_dir: Path) -> dict:
    captured = io.StringIO()
    with mock.patch.object(sys, "argv", [str(SCRIPT), str(zip_path), str(out_dir)]), \
            mock.patch.object(sys, "stdout", captured):
        with pytest.raises(SystemExit) as exc:
            skill_zip.main()
        assert exc.value.code == 0
    return json.loads(captured.getvalue())


def write_zip(path: Path, entries: list[tuple[str, bytes | str]]) -> Path:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries:
            zf.writestr(name, data)
    return path


def forge_skill_md_bomb(path: Path, real_size: int = 5 * 1024 * 1024, claimed_size: int = 100) -> Path:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("SKILL.md", b"\x00" * real_size)
    raw = bytearray(buf.getvalue())
    l_off = raw.find(b"PK\x03\x04")
    c_off = raw.find(b"PK\x01\x02")
    struct.pack_into("<I", raw, l_off + 22, claimed_size)
    struct.pack_into("<I", raw, c_off + 24, claimed_size)
    path.write_bytes(bytes(raw))
    return path


def test_forged_file_size_bomb_rejected_with_bounded_memory(tmp_path: Path):
    zpath = forge_skill_md_bomb(tmp_path / "bomb.zip", real_size=12 * 1024 * 1024, claimed_size=100)
    tracemalloc.start()
    try:
        result = run_skill_zip(zpath, tmp_path / "out")
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert result["ok"] is False
    assert result["problems"]
    # archive.read() decompresses the full 12 MB stream in C (~30 MB peak in tracemalloc).
    # Chunked streaming stays well under 2 MB.
    assert peak < 2 * 1024 * 1024, f"peak allocation too high: {peak:,} bytes"


def test_forged_inner_skill_md_bomb_rejected_cleanly(tmp_path: Path):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("a/SKILL.md", b"\x00" * (12 * 1024 * 1024))
        zf.writestr("b/SKILL.md", SKILL_MD)
    raw = bytearray(buf.getvalue())
    l_off = raw.find(b"PK\x03\x04")
    c_off = raw.find(b"PK\x01\x02")
    struct.pack_into("<I", raw, l_off + 22, 100)
    struct.pack_into("<I", raw, c_off + 24, 100)
    zpath = tmp_path / "inner-bomb.zip"
    zpath.write_bytes(bytes(raw))

    tracemalloc.start()
    try:
        result = run_skill_zip(zpath, tmp_path / "out")
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert result["ok"] is False
    assert any("a/SKILL.md" in p for p in result["problems"])
    assert peak < 2 * 1024 * 1024, f"peak allocation too high: {peak:,} bytes"


def test_large_cjk_emoji_skill_md_omits_skill_md_from_stdout(tmp_path: Path):
    # ~195 KB UTF-8 of CJK + emoji expands >500 KB under ensure_ascii=True if emitted.
    body = ("日本語🎨" * 15000).encode("utf-8")
    assert len(body) < 256 * 1024
    skill_md = b'---\nname: unicode-skill\ndescription: "CJK test"\n---\n' + body
    assert len(skill_md) < 256 * 1024
    zpath = write_zip(tmp_path / "unicode.zip", [("SKILL.md", skill_md)])
    out = tmp_path / "out"
    captured = io.StringIO()
    with mock.patch.object(sys, "argv", [str(SCRIPT), str(zpath), str(out)]), \
            mock.patch.object(sys, "stdout", captured):
        with pytest.raises(SystemExit) as exc:
            skill_zip.main()
        assert exc.value.code == 0
    raw_stdout = captured.getvalue()
    result = json.loads(raw_stdout)
    assert result["ok"] is True
    assert "skillMd" not in result
    assert len(raw_stdout) < 10_000
    assert (out / "SKILL.md").read_bytes() == skill_md


def test_inner_skill_md_over_limit_keeps_skip_label_behavior(tmp_path: Path):
    big = SKILL_MD + ("x" * (300 * 1024))
    zpath = write_zip(tmp_path / "multi-big.zip", [("a/SKILL.md", big), ("b/SKILL.md", SKILL_MD)])
    result = run_skill_zip(zpath, tmp_path / "out")
    assert result["ok"] is True
    assert result["generatedSkillMd"] is True
    assert any("over 256 KB" in f for f in result["fixes"])


def test_dot_root_skill_md_beats_nested_and_keeps_siblings(tmp_path: Path):
    z1 = write_zip(tmp_path / "dot-vs-sub.zip", [
        ("./SKILL.md", SKILL_MD),
        ("sub/SKILL.md", "---\nname: sub\n---\n"),
    ])
    r1 = run_skill_zip(z1, tmp_path / "out1")
    assert r1["ok"] is True
    assert r1["generatedSkillMd"] is False
    assert r1["name"] == "brand-colors"

    z2 = write_zip(tmp_path / "dot-readme.zip", [
        ("./SKILL.md", SKILL_MD),
        ("README.md", "# Hello\n"),
        ("./LICENSE", "MIT\n"),
        ("./__MACOSX/._SKILL.md", "junk"),
    ])
    out2 = tmp_path / "out2"
    r2 = run_skill_zip(z2, out2)
    assert r2["ok"] is True
    assert r2["leftOut"] == []
    assert sorted(f["path"] for f in r2["files"]) == ["LICENSE", "README.md", "SKILL.md"]
    assert r2["licence"] == "LICENSE"
    assert (out2 / "README.md").exists()


def test_dot_duplicate_double_slash_and_literal_dot_entry(tmp_path: Path):
    z_dup = write_zip(tmp_path / "dup-dot.zip", [
        ("./SKILL.md", SKILL_MD),
        ("SKILL.md", SKILL_MD),
    ])
    r_dup = run_skill_zip(z_dup, tmp_path / "out-dup")
    assert r_dup["ok"] is False
    assert any("same file on Windows" in p for p in r_dup["problems"])

    z_slash = write_zip(tmp_path / "slash.zip", [
        ("a//SKILL.md", SKILL_MD),
        ("a//README.md", "hi\n"),
    ])
    r_slash = run_skill_zip(z_slash, tmp_path / "out-slash")
    assert r_slash["ok"] is True
    assert sorted(f["path"] for f in r_slash["files"]) == ["README.md", "SKILL.md"]
    assert r_slash["leftOut"] == []

    z_dot_file = write_zip(tmp_path / "literal-dot.zip", [
        ("SKILL.md", SKILL_MD),
        (".", "bad"),
    ])
    r_dot = run_skill_zip(z_dot_file, tmp_path / "out-dot")
    assert r_dot["ok"] is False
    assert r_dot["problems"]


def test_dot_multi_skill_no_index_error_and_outer_licence(tmp_path: Path):
    z_multi = write_zip(tmp_path / "dot-multi.zip", [
        ("./a/SKILL.md", "# No front matter\n"),
        ("./b/SKILL.md", "# Other\n"),
    ])
    r_multi = run_skill_zip(z_multi, tmp_path / "out-multi")
    assert r_multi["ok"] is True
    assert r_multi["generatedSkillMd"] is True

    z_case = write_zip(tmp_path / "case-multi.zip", [
        ("Pkg/a/SKILL.md", "# A\n"),
        ("pkg/b/SKILL.md", "# B\n"),
    ])
    r_case = run_skill_zip(z_case, tmp_path / "out-case")
    assert r_case["ok"] is True
    assert sorted(f["path"] for f in r_case["files"]) == ["SKILL.md", "a/SKILL.md", "b/SKILL.md"]

    z_exe_dot = write_zip(tmp_path / "exe-dot.zip", [
        ("SKILL.md", SKILL_MD),
        ("evil.exe/.", "MZ"),
    ])
    r_exe = run_skill_zip(z_exe_dot, tmp_path / "out-exe")
    assert r_exe["ok"] is False
    assert r_exe["problems"]

    z_long = write_zip(tmp_path / "long-name.zip", [
        ("SKILL.md", SKILL_MD),
        ("sub/" + ("a" * 310) + ".md", "x"),
    ])
    r_long = run_skill_zip(z_long, tmp_path / "out-long")
    assert r_long["ok"] is False
    assert any("longer than 300" in p for p in r_long["problems"])

    z_lic = write_zip(tmp_path / "outer-lic.zip", [
        ("./LICENSE", "MIT\n"),
        ("./pkg/SKILL.md", SKILL_MD),
    ])
    r_lic = run_skill_zip(z_lic, tmp_path / "out-lic")
    assert r_lic["ok"] is True
    assert r_lic["licence"] is not None
    assert "LICENSE" in r_lic["licence"]
    assert os.path.exists(tmp_path / "out-lic" / "SKILL.md")

    # Leading slash or '..' in macOS-named entries must be rejected, not silently skipped.
    for bad_entry in ("/__MACOSX/evil.exe", "../._evil", "/._foo"):
        z_mac = write_zip(tmp_path / f"mac-{abs(hash(bad_entry))}.zip", [
            ("SKILL.md", SKILL_MD),
            (bad_entry, "bad"),
        ])
        r_mac = run_skill_zip(z_mac, tmp_path / f"out-mac-{abs(hash(bad_entry))}")
        assert r_mac["ok"] is False, f"expected {bad_entry} to fail validation"
        assert r_mac["problems"]
