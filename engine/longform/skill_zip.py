"""
Checks a skill zip and unpacks it for review, for Long-form's Style workspace (BridgeClip). Nothing
in the zip runs, here or later, unless the person allows its scripts.

    skill_zip.py <zip> <out folder>

Prints one JSON line. When the zip passes every check, its files are unpacked into <out folder> (the
skill's own folder, without any top folder the zip wraps it in):
    {"ok": true, "name", "description", "files": [{"path", "size"}], "skillMd", "licence", "scripts"}
Otherwise nothing is unpacked and every reason is listed:
    {"ok": false, "problems": [...]}

Refused: more than 500 files or 200 MB unpacked, absolute paths, "..", ":" (drive letters and NTFS
streams), Windows device names (CON, NUL, COM1 ...), a name part ending in a dot or a space (Windows
drops them, so "tool.exe." would land as a program), links, encrypted entries, programs (.exe, .dll,
.msi, .so, .dylib ...), two entries that are the same file on Windows (case, trailing dots and spaces),
no SKILL.md or more than one at the top, and a SKILL.md without a "name" (lowercase letters, digits and
dashes, at most 64) and a "description". The folders and files macOS adds (__MACOSX/, .DS_Store, ._*)
are left out. Standard library only.
"""

import json
import os
import re
import stat
import sys
import zipfile

MAX_FILES = 500
MAX_TOTAL = 200 * 1024 * 1024  # main accepts zips up to 80 MB
MAX_SKILL_MD = 256 * 1024
PROGRAMS = {".exe", ".dll", ".msi", ".so", ".dylib", ".com", ".scr", ".sys", ".cpl"}
SCRIPTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".bash", ".ps1", ".bat", ".cmd", ".vbs", ".rb", ".pl"}
NAME = re.compile(r"^[a-z0-9-]{1,64}$")
LICENCE = re.compile(r"^(licen[cs]e|copying)(\.[a-z]+)?$", re.IGNORECASE)
DEVICE = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\..*)?$", re.IGNORECASE)


def done(result):
    print(json.dumps(result))
    sys.exit(0)


def macos_extra(name):
    parts = name.split("/")
    return parts[0] == "__MACOSX" or parts[-1] == ".DS_Store" or parts[-1].startswith("._")


def windows_key(path):
    """The path as Windows sees it: case-insensitive, trailing dots and spaces dropped from each part."""
    return "/".join(part.rstrip(". ").casefold() for part in path.split("/"))


def front_matter(text):
    match = re.match(r"^\s*---\r?\n(.*?)\r?\n---", text, re.DOTALL)
    lines = match.group(1).splitlines() if match else []

    def field(key):
        for index, line in enumerate(lines):
            found = re.match(r"^%s:\s*(.*)$" % key, line)
            if not found:
                continue
            value = found.group(1).strip()
            # A YAML block ("description: >-" then indented lines): the lines joined.
            if value in (">", ">-", ">+", "|", "|-", "|+"):
                block = []
                for following in lines[index + 1:]:
                    if following.strip() and not following[:1].isspace():
                        break
                    block.append(following.strip())
                return " ".join(part for part in block if part)
            return value.strip("\"'")
        return ""

    return field("name"), field("description")


def main():
    if len(sys.argv) != 3:
        done({"ok": False, "problems": ["usage: skill_zip.py <zip> <out folder>"]})
    zip_path, out = sys.argv[1], sys.argv[2]
    try:
        archive = zipfile.ZipFile(zip_path)
    except (zipfile.BadZipFile, OSError):
        done({"ok": False, "problems": ["It isn't a zip file BridgeClip can open."]})

    problems = []
    entries = [entry for entry in archive.infolist() if not macos_extra(entry.filename)]
    files = [entry for entry in entries if not entry.is_dir()]
    if len(files) > MAX_FILES:
        problems.append("It has %d files; at most %d are allowed." % (len(files), MAX_FILES))
    total = sum(entry.file_size for entry in files)
    if total > MAX_TOTAL:
        problems.append("It unpacks to %.1f MB; at most %d MB is allowed." % (total / 1024 / 1024, MAX_TOTAL // (1024 * 1024)))

    seen = {}
    for entry in entries:
        name = entry.filename
        shown = name[:120]
        parts = name.rstrip("/").split("/")
        if name.startswith("/") or "\\" in name:
            problems.append("%s has an absolute or Windows-style path." % shown)
        if ":" in name:
            problems.append("%s has a \":\" (a drive letter or a hidden NTFS stream)." % shown)
        if ".." in parts:
            problems.append("%s reaches outside the skill (\"..\")." % shown)
        if any(DEVICE.match(part.rstrip(". ")) for part in parts):
            problems.append("%s uses a name Windows keeps for devices." % shown)
        # Windows drops a trailing dot or space, so the program and script checks would read the wrong
        # name (BUG-095). "." alone (a zip made with ./SKILL.md) stays allowed.
        if any(part not in (".", "..") and part != part.rstrip(". ") for part in parts):
            problems.append("%s ends in a dot or a space, which Windows drops from file names." % shown)
        if stat.S_ISLNK((entry.external_attr >> 16) & 0xFFFF):
            problems.append("%s is a link." % shown)
        if entry.flag_bits & 0x1:
            problems.append("%s is encrypted." % shown)
        if not entry.is_dir():
            if os.path.splitext(name)[1].lower() in PROGRAMS:
                problems.append("%s is a program." % shown)
            key = windows_key(name)
            if key in seen:
                problems.append("%s and %s would be the same file on Windows." % (seen[key][:120], shown))
            seen[key] = name

    # SKILL.md at the top, or in the one folder the whole zip sits in (compared as Windows compares names).
    tops = {windows_key(entry.filename.split("/")[0]) for entry in files}
    root = ""
    if not any(windows_key(entry.filename) == "skill.md" for entry in files) and len(tops) == 1:
        root = files[0].filename.split("/")[0] + "/"
    at_top = [entry for entry in files if windows_key(entry.filename) == windows_key(root + "SKILL.md")]
    first_level = [entry for entry in files if entry.filename.count("/") == 1 and windows_key(entry.filename.split("/")[1]) == "skill.md"]
    if not at_top and len(first_level) > 1:
        problems.append("It holds more than one skill (a SKILL.md in each of several folders). Zip one skill at a time.")
    elif not at_top:
        problems.append("There is no SKILL.md at the top of the zip (or in its one top folder).")
    elif len(at_top) > 1 or at_top[0].filename != root + "SKILL.md":
        problems.append("The SKILL.md at the top must be exactly one file named SKILL.md.")

    skill_md, name, description = "", "", ""
    if len(at_top) == 1 and at_top[0].file_size > MAX_SKILL_MD:
        problems.append("SKILL.md is over 256 KB.")
    elif len(at_top) == 1:
        raw = archive.read(at_top[0])[:MAX_SKILL_MD]
        skill_md = raw.decode("utf-8-sig", errors="replace")
        name, description = front_matter(skill_md)
        if not NAME.match(name):
            problems.append("SKILL.md's name \"%s\" must be 1-64 lowercase letters, digits or dashes." % name[:64])
        if not description:
            problems.append("SKILL.md has no description.")

    if problems:
        done({"ok": False, "problems": problems[:40]})

    real_out = os.path.realpath(out)
    os.makedirs(real_out, exist_ok=True)
    listed, scripts, licence, written = [], [], None, 0
    for entry in files:
        if not entry.filename.startswith(root):
            continue
        relative = entry.filename[len(root):]
        target = os.path.realpath(os.path.join(real_out, *relative.split("/")))
        if not target.startswith(real_out + os.sep) or os.path.exists(target):
            done({"ok": False, "problems": ["%s would land outside the skill or on another file." % entry.filename[:120]]})
        os.makedirs(os.path.dirname(target), exist_ok=True)
        # The sizes in a zip can lie: stop at the real bytes, never past the declared size or MAX_TOTAL in all.
        with archive.open(entry) as source, open(target, "wb") as sink:
            size = 0
            while True:
                chunk = source.read(65536)
                if not chunk:
                    break
                size += len(chunk)
                written += len(chunk)
                if size > entry.file_size or written > MAX_TOTAL:
                    done({"ok": False, "problems": ["%s unpacks larger than it says." % entry.filename[:120]]})
                sink.write(chunk)
        listed.append({"path": relative, "size": size})
        if os.path.splitext(relative)[1].lower() in SCRIPTS:
            scripts.append(relative)
        if "/" not in relative and LICENCE.match(relative) and licence is None:
            licence = relative

    done({"ok": True, "name": name, "description": description[:400], "files": listed, "skillMd": skill_md, "licence": licence, "scripts": scripts})


if __name__ == "__main__":
    main()
