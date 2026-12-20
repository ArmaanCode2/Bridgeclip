"""
Checks a skill zip and unpacks it for review, for Long-form's Style workspace (BridgeClip). Nothing
in the zip runs, here or later, unless the person allows its scripts.

    skill_zip.py <zip> <out folder>

Prints one JSON line. When the zip passes every check, its files are unpacked into <out folder> (the
skill's own folder: the folder of its shallowest SKILL.md, without anything outside it):
    {"ok": true, "name", "originalName", "description", "files": [{"path", "size"}], "licence", "scripts",
     "generatedSkillMd", "fixes": [...]}
Otherwise nothing is unpacked and every reason is listed:
    {"ok": false, "problems": [...]}

Refused: more than 500 files or 200 MB unpacked, absolute paths, "..", ":" (drive letters and NTFS
streams), the other characters Windows doesn't allow in file names (? * " < > | and control
characters), Windows device names (CON, NUL, COM1 ...), a name part ending in a dot or a space (Windows
drops them, so "tool.exe." would land as a program), links, encrypted entries, programs (.exe, .dll,
.msi, .so, .dylib ...), two entries that are the same file on Windows (case, trailing dots and spaces),
a zip with no files, and a SKILL.md over 256 KB. An entry that can't be unpacked (a compression method
zipfile doesn't read, damaged data) or written is named in the problems. The folders and files macOS
adds (__MACOSX/, .DS_Store, ._*) are left out. Standard library only.

Accepted and said in "fixes" (docs/LONGFORM_SHORTS_PLAN.md Phase 1): a SKILL.md in any letter case or
deeper in the zip (its folder is the skill; files outside it are left out); a "name" that isn't 1-64
lowercase letters, digits and dashes, or none (a safe name is made from it, the skill's folder or the
zip's file name); no "description"; several SKILL.md side by side, or none (BridgeClip writes a SKILL.md
that lists the skills, or points to the README, or lists the files).
"""

import errno
import json
import os
import re
import stat
import sys
import unicodedata
import zipfile

MAX_FILES = 500
MAX_TOTAL = 200 * 1024 * 1024  # main accepts zips up to 80 MB
MAX_SKILL_MD = 256 * 1024
PROGRAMS = {".exe", ".dll", ".msi", ".so", ".dylib", ".com", ".scr", ".sys", ".cpl"}
SCRIPTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".bash", ".ps1", ".bat", ".cmd", ".vbs", ".rb", ".pl"}
# A letter or digit first, as the Skills list's own check wants (BUG-126): "-brand" could never be ticked.
NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
# Characters Windows doesn't allow in a file name (":" has its own check), and control characters (BUG-125).
FORBIDDEN = re.compile(r'[?*"<>|\x00-\x1f]')
UNREADABLE_TEXT = "%s couldn't be unpacked: it uses a compression method BridgeClip can't read, or it is damaged."
LICENCE = re.compile(r"^(licen[cs]e|copying)(\.[a-z]+)?$", re.IGNORECASE)
README = re.compile(r"^readme(\.(md|markdown|txt))?$", re.IGNORECASE)
# Control characters (but newline, which the body uses) and the mark for undecodable bytes, kept out of a written SKILL.md.
CONTROL = re.compile(r"[\x00-\x09\x0b-\x1f\x7f�]")
# Skills or files a SKILL.md written by BridgeClip lists.
MAX_LISTED = 100
DEVICE = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\..*)?$", re.IGNORECASE)


def done(result):
    # ensure_ascii=False keeps non-ASCII/emoji filenames compact (4 bytes vs 12 ASCII escapes).
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(0)


def safe_name(text):
    """A skill folder name made from any text: lowercase letters, digits and dashes, a letter or digit first, at most 64."""
    text = unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode("ascii").lower()
    text = re.sub(r"[\s_.]+", "-", text)
    text = re.sub(r"-{2,}", "-", re.sub(r"[^a-z0-9-]", "", text)).strip("-")
    return text[:64].rstrip("-")


def one_line(text, limit):
    """Text from the zip on one line, without control characters or the mark for undecodable bytes."""
    return re.sub(r"\s+", " ", CONTROL.sub(" ", text or "")).strip()[:limit]


def text_of(data):
    """Bytes from the zip as text: UTF-16 when they start with its byte-order mark, else UTF-8."""
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return data.decode("utf-16", errors="replace")
    return data.decode("utf-8-sig", errors="replace")


def more(count):
    return "\n- … and %d more" % (count - MAX_LISTED) if count > MAX_LISTED else ""


def written_skill_md(name, description, body):
    """A SKILL.md BridgeClip writes: front matter both readers parse (this file's and main's), then the body."""
    quoted = one_line(description, 300).replace('"', "'").replace("\\", "/")
    return '---\nname: %s\ndescription: "%s"\n---\n# %s\n\n%s\n' % (name, quoted, name, CONTROL.sub(" ", body).replace(" \n", "\n"))


def norm_parts(path):
    """Path parts without empty segments or '.', keeping '..' intact so the traversal check still sees it."""
    return [part for part in path.split("/") if part not in ("", ".")]


def read_member_capped(archive, entry, limit):
    """Reads up to limit + 1 bytes in 64 KB chunks so a forged zip header cannot inflate gigabytes at once."""
    with archive.open(entry) as handle:
        chunks = []
        total = 0
        while total <= limit:
            chunk = handle.read(min(65536, limit + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
    return b"".join(chunks), total > limit


def macos_extra(name):
    if name.startswith("/") or "\\" in name:
        return False
    raw_parts = name.split("/")
    if ".." in raw_parts:
        return False
    parts = [part for part in raw_parts if part and part != "."]
    if not parts:
        return False
    # "Icon\r" is a folder's custom icon in Finder.
    return parts[0] == "__MACOSX" or parts[-1] in (".DS_Store", "Icon\r") or parts[-1].startswith("._")


def windows_key(path):
    """The path as Windows sees it: case-insensitive, trailing dots and spaces dropped, '.' and '//' normalized."""
    return "/".join(part.rstrip(". ").casefold() for part in norm_parts(path))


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
    # BadZipFile, OSError, and a name the zip marks as UTF-8 that isn't (UnicodeDecodeError).
    except Exception:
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
        if FORBIDDEN.search(name):
            problems.append("%s has a character Windows doesn't allow in file names (? * \" < > | or a control character)."
                            % re.sub(r"[\x00-\x1f]", "?", shown))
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
        if len(name) > 300:
            problems.append("%s has a path longer than 300 characters." % shown)
        if not entry.is_dir():
            parts_norm = norm_parts(name)
            if not parts_norm or name.split("/")[-1] == ".":
                problems.append("%s isn't a valid file name." % shown)
                continue
            if os.path.splitext(parts_norm[-1])[1].lower() in PROGRAMS:
                problems.append("%s is a program." % shown)
            key = windows_key(name)
            if key in seen:
                problems.append("%s and %s would be the same file on Windows." % (seen[key][:120], shown))
            seen[key] = name

    if not files:
        problems.append("The zip has no files.")

    # Where the skill is: the shallowest SKILL.md, in any letter case, and its folder. Several side by side, or
    # none at all, and BridgeClip writes the SKILL.md (docs/LONGFORM_SHORTS_PLAN.md Phase 1).
    entry_parts = {id(entry): norm_parts(entry.filename) for entry in files}
    marked = [entry for entry in files if entry_parts[id(entry)] and windows_key(entry_parts[id(entry)][-1]) == "skill.md"]
    depth = min((len(entry_parts[id(entry)]) - 1 for entry in marked), default=0)
    shallowest = [entry for entry in marked if len(entry_parts[id(entry)]) - 1 == depth]
    chosen, inner, root = None, [], ""
    if len(shallowest) == 1:
        chosen = shallowest[0]
        parts = entry_parts[id(chosen)][:-1]
        root = "/".join(parts) + "/" if parts else ""
    elif shallowest:
        inner = sorted(shallowest, key=lambda entry: entry_parts[id(entry)])
        common = []
        for parts in zip(*[entry_parts[id(entry)][:-1] for entry in inner]):
            if len({windows_key(part) for part in parts}) != 1:
                break
            common.append(parts[0])
        root = "/".join(common) + "/" if common else ""
    elif files and all(len(entry_parts[id(entry)]) > 1 for entry in files) and len({windows_key(entry_parts[id(entry)][0]) for entry in files}) == 1:
        root = entry_parts[id(files[0])][0] + "/"

    skill_md, original, description, fixes = "", "", "", []
    if chosen is not None and chosen.file_size > MAX_SKILL_MD:
        problems.append("SKILL.md is over 256 KB.")
    elif chosen is not None:
        limit = min(MAX_SKILL_MD, chosen.file_size)
        try:
            raw, too_large = read_member_capped(archive, chosen, limit)
        # An unknown method (NotImplementedError), damaged data (BadZipFile, zlib.error, LZMAError, OSError
        # from bz2, EOFError): whatever reading raises, the reason is told by name (BUG-125).
        except Exception:
            raw, too_large = None, False
            problems.append(UNREADABLE_TEXT % "SKILL.md")
        if too_large:
            problems.append("SKILL.md unpacks larger than it says.")
        elif raw is not None:
            skill_md = raw.decode("utf-8-sig", errors="replace")
            original, description = front_matter(skill_md)
    # Inside the skill's folder is compared as Windows compares names ("Pkg/" and "pkg/" are one folder).
    root_parts = norm_parts(root) if root else []
    root_keys = [windows_key(part) for part in root_parts]

    def relative_to_root(path):
        """The path inside the skill's folder, or None when it is outside it."""
        parts = norm_parts(path)
        if len(parts) <= len(root_parts) or [windows_key(part) for part in parts[:len(root_parts)]] != root_keys:
            return None
        return "/".join(parts[len(root_parts):])

    skills = []
    for entry in inner:
        if len(problems) >= 40:
            break
        title, about = "", ""
        if entry.file_size > MAX_SKILL_MD:
            fixes.append("%s is over 256 KB, so it is listed without its name." % entry.filename[:120])
        else:
            try:
                data, too_large = read_member_capped(archive, entry, min(MAX_SKILL_MD, entry.file_size))
            except Exception:
                problems.append(UNREADABLE_TEXT % entry.filename[:120])
                continue
            if too_large:
                problems.append("%s unpacks larger than it says." % entry.filename[:120])
                continue
            title, about = front_matter(text_of(data))
        skills.append((relative_to_root(entry.filename) or entry.filename, one_line(title, 64), one_line(about, 200)))

    if problems:
        done({"ok": False, "problems": problems[:40]})

    # The skill's folder name: SKILL.md's name when it is one, else made from it, else the skill's folder or the
    # zip's file name (the zip's name first for several skills: their shared folder is often a generic "skills").
    stem = os.path.splitext(os.path.basename(zip_path))[0]
    folder = root_parts[-1] if root_parts else ""
    if chosen is not None and NAME.match(original):
        name, name_source = original, "skillmd"
    else:
        order = [("folder", folder), ("zip", stem)] if not inner else [("zip", stem), ("folder", folder)]
        if chosen is not None:
            order.insert(0, ("skillmd", original))
        name, name_source = next(((safe_name(text), kind) for kind, text in order if safe_name(text)), ("skill", "default"))
    outside = sorted(entry.filename for entry in files if relative_to_root(entry.filename) is None)
    generated = chosen is None
    if chosen is not None:
        named = relative_to_root(chosen.filename)
        if named != "SKILL.md":
            fixes.append("The skill's file is named \"%s\"; it is installed as SKILL.md." % named[:120])
        if len(root_parts) > 1 and not outside:
            fixes.append("SKILL.md is in \"%s\"; that folder is installed as the skill." % root.rstrip("/")[:200])
        if not original:
            fixes.append("SKILL.md has no name; the skill is installed as \"%s\"." % name)
        elif original != name:
            fixes.append("SKILL.md's name \"%s\" isn't 1-64 lowercase letters, digits or dashes; the skill is installed as \"%s\"." % (one_line(original, 64), name))
        if not description:
            fixes.append("SKILL.md has no description.")
    # Windows can't make a folder named like a device (NUL, CON, COM1 ...).
    if DEVICE.match(name):
        fixes.append("\"%s\" is a name Windows keeps for devices; the skill is installed as \"%s-skill\"." % (name, name))
        name = name + "-skill"
    if chosen is None and inner:
        def skill_label(path, title):
            if title:
                return title
            parts = norm_parts(path)
            return parts[-2] if len(parts) >= 2 else (folder or "skill")

        description = "Several skills: " + ", ".join(skill_label(path, title) for path, title, _ in skills[:MAX_LISTED])
        lines = ["- `%s`: %s" % (path[:200], ". ".join(part for part in (title, about) if part) or "no name") for path, title, about in skills[:MAX_LISTED]]
        skill_md = written_skill_md(name, description, "BridgeClip wrote this file: the zip held several skills side by side, installed together as one. "
                                    "Read the SKILL.md of the one the task needs; its paths are relative to its own folder. "
                                    "The names and descriptions below are copied from the zip as written there.\n\n" + "\n".join(lines) + more(len(skills)))
        fixes.append("The zip holds %d skills side by side (%s); they are installed together as one skill, with a SKILL.md BridgeClip wrote that lists them."
                     % (len(skills), ", ".join(path for path, _, _ in skills[:5]) + (", …" if len(skills) > 5 else "")))
    elif chosen is None:
        by_relative = {relative_to_root(entry.filename): entry for entry in files if relative_to_root(entry.filename)}
        inside = sorted(by_relative)
        readme = next((relative for relative in inside if "/" not in relative and README.match(relative)), None)
        if readme:
            try:
                with archive.open(by_relative[readme]) as handle:
                    text = text_of(handle.read(65536))
            except Exception:
                done({"ok": False, "problems": [UNREADABLE_TEXT % by_relative[readme].filename[:120]]})
            description = next((one_line(line, 300) for line in text.splitlines()
                                if one_line(line, 300) and not line.lstrip().startswith(("#", "---", "===", "<", "![", "[!["))), "")
            body = ("BridgeClip wrote this file: the zip had no SKILL.md. Read %s first. The description above is that file's "
                    "first line, copied from the zip as written there." % readme)
            fixes.append("The zip has no SKILL.md, so BridgeClip wrote one that points to %s." % readme)
        else:
            body = "BridgeClip wrote this file: the zip had no SKILL.md. Its files:\n\n" + "\n".join("- `%s`" % relative[:200] for relative in inside[:MAX_LISTED]) + more(len(inside))
            fixes.append("The zip has no SKILL.md, so BridgeClip wrote one that lists its files.")
        skill_md = written_skill_md(name, description, body)
    if outside:
        fixes.append("%d %s outside the skill's folder \"%s\" %s left out (listed below)." % (
            len(outside), "file" if len(outside) == 1 else "files", root.rstrip("/")[:200], "was" if len(outside) == 1 else "were"))
    # A licence beside the skill's folder or above it, when the folder has none of its own.
    outer_licence = None
    if not any(LICENCE.match(relative) for relative in (relative_to_root(entry.filename) for entry in files) if relative and "/" not in relative):
        for depth_up in range(len(root_parts) - 1, -1, -1):
            keys = root_keys[:depth_up]
            outer_licence = next((entry.filename for entry in files
                                  if len(entry_parts[id(entry)]) - 1 == depth_up and [windows_key(part) for part in entry_parts[id(entry)][:depth_up]] == keys
                                  and LICENCE.match(entry_parts[id(entry)][-1])), None)
            if outer_licence:
                break

    real_out = os.path.realpath(out)
    os.makedirs(real_out, exist_ok=True)
    listed, scripts, licence, written = [], [], None, 0
    for entry in files:
        inside_path = relative_to_root(entry.filename)
        if inside_path is None:
            continue
        # The skill's own file lands as SKILL.md whatever its letter case.
        relative = "SKILL.md" if entry is chosen else inside_path
        target = os.path.realpath(os.path.join(real_out, *relative.split("/")))
        if not target.startswith(real_out + os.sep) or os.path.exists(target):
            done({"ok": False, "problems": ["%s would land outside the skill or on another file." % entry.filename[:120]]})
        # An entry that can't be read or written is reported by name, never as a traceback with no
        # answer (BUG-125). Main removes everything unpacked so far.
        # Reading and writing fail apart: a damaged entry is the zip's fault, a file that can't be made is
        # this computer's. done() exits with SystemExit, which "except Exception" lets through.
        def unwritable(error):
            done({"ok": False, "problems": ["%s couldn't be written on this computer (%s)."
                                            % (entry.filename[:120], errno.errorcode.get(getattr(error, "errno", None), "an error"))]})

        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            sink = open(target, "wb")
        except OSError as error:
            unwritable(error)
        with sink:
            try:
                source = archive.open(entry)
            except Exception:
                done({"ok": False, "problems": [UNREADABLE_TEXT % entry.filename[:120]]})
            with source:
                # The sizes in a zip can lie: stop at the real bytes, never past the declared size or MAX_TOTAL in all.
                size = 0
                while True:
                    try:
                        chunk = source.read(65536)
                    except Exception:
                        done({"ok": False, "problems": [UNREADABLE_TEXT % entry.filename[:120]]})
                    if not chunk:
                        break
                    size += len(chunk)
                    written += len(chunk)
                    if size > entry.file_size or written > MAX_TOTAL:
                        done({"ok": False, "problems": ["%s unpacks larger than it says." % entry.filename[:120]]})
                    try:
                        sink.write(chunk)
                    except OSError as error:
                        unwritable(error)
        listed.append({"path": relative, "size": size})
        if os.path.splitext(relative)[1].lower() in SCRIPTS:
            scripts.append(relative)
        if "/" not in relative and LICENCE.match(relative) and licence is None:
            licence = relative

    if generated:
        target = os.path.join(real_out, "SKILL.md")
        if os.path.exists(target):
            done({"ok": False, "problems": ["SKILL.md would land on another file."]})
        data = skill_md.encode("utf-8")
        if len(data) > MAX_SKILL_MD:
            done({"ok": False, "problems": ["The generated SKILL.md is over 256 KB."]})
        try:
            with open(target, "wb") as sink:
                sink.write(data)
        except OSError as error:
            done({"ok": False, "problems": ["SKILL.md couldn't be written on this computer (%s)." % errno.errorcode.get(getattr(error, "errno", None), "an error")]})
        listed.append({"path": "SKILL.md", "size": len(data)})

    if licence is None and outer_licence:
        licence = "%s (outside the skill's folder, left out)" % outer_licence[:150]

    done({"ok": True, "name": name, "nameSource": name_source, "originalName": one_line(original, 200), "description": description[:400], "files": listed,
          "licence": licence, "scripts": scripts, "generatedSkillMd": generated, "fixes": fixes[:20], "leftOut": [item[:160] for item in outside[:500]]})


if __name__ == "__main__":
    try:
        main()
    # Anything not foreseen still ends in one JSON line, never a traceback that main reads as no answer (BUG-125).
    except Exception:
        done({"ok": False, "problems": ["BridgeClip couldn't read this zip. It may be damaged, or made in a way BridgeClip can't read."]})
