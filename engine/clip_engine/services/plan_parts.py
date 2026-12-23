"""
Plan Parts - the picks of each finished planning request, kept in the run's folder.

A job that stops at a plan limit, or fails later, keeps them in plan_parts.json, so
Continue asks only for the parts that are missing (BUG-210). A part is known by a
fingerprint of the model and everything it was asked: another transcript, range or
option gives another fingerprint, so old picks are never used for a new question.
"""

import hashlib
import json
import logging
import os
import re
import stat
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

PLAN_PARTS_NAME = "plan_parts"
VERSION = 1
MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_PARTS = 200
MAX_PICKS = 500
MAX_INSIGHTS_CHARS = 20_000
_KEY = re.compile(r"[0-9a-f]{64}")

Picks = tuple[list, Optional[str]]


def fingerprint(messages: list[dict], options: dict[str, Any]) -> str:
    """One question to one model: its texts (pictures left out) and the options that shape the answer."""
    texts = [[message.get("role"), content if isinstance(content, str) else [part["text"] for part in content if part.get("type") == "text"]]
             for message in messages for content in [message.get("content") or ""]]
    asked = json.dumps([VERSION, options, texts], ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(asked.encode("utf-8", "surrogatepass")).hexdigest()


def _checked(clips: Any, insights: Any) -> Optional[Picks]:
    """Saved picks of the right shape. What they say is checked again as any model's reply is."""
    if not isinstance(clips, list) or len(clips) > MAX_PICKS or not all(isinstance(clip, dict) for clip in clips):
        return None
    if insights is not None and (not isinstance(insights, str) or len(insights) > MAX_INSIGHTS_CHARS):
        return None
    return clips, insights


def read_parts(path: Optional[str]) -> dict[str, Picks]:
    """The picks an earlier run saved; none when the file is missing, damaged or not a plain file."""
    if not path:
        return {}
    try:
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE_BYTES:
            return {}
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError, RecursionError):
        return {}
    parts = data.get("parts") if isinstance(data, dict) and data.get("version") == VERSION else None
    if not isinstance(parts, dict) or len(parts) > MAX_PARTS:
        return {}
    found = {}
    for key, part in parts.items():
        picks = _checked(part.get("clips"), part.get("insights")) if isinstance(part, dict) and _KEY.fullmatch(key) else None
        if picks is not None:
            found[key] = picks
    return found


class PlanParts:
    """The finished parts of one run. `save` writes the whole file; `earlier` is the file of the run it continues."""

    def __init__(self, save: Callable[[dict], Any], earlier: Optional[str] = None):
        self._save = save
        # All of them, not only those asked for: this run can stop before it plans, or be continued with the
        # provider the earlier one had.
        self._parts: dict[str, Picks] = read_parts(earlier)
        if self._parts:
            self._write()

    def get(self, key: str) -> Optional[Picks]:
        """Picks of the same question, when an earlier run has them."""
        return self._parts.get(key)

    def put(self, key: str, clips: list, insights: Optional[str]) -> None:
        picks = _checked(clips, insights[:MAX_INSIGHTS_CHARS] if isinstance(insights, str) else None)
        if picks is None:
            return
        self._parts.pop(key, None)
        while len(self._parts) >= MAX_PARTS:
            # The oldest go first: picks of another model or range from many runs ago.
            del self._parts[next(iter(self._parts))]
        self._parts[key] = picks
        self._write()

    def clear(self) -> None:
        """The plan led to no clips: asking the same again must not give the same picks for free, for ever."""
        if self._parts:
            self._parts = {}
            self._write()

    def _write(self) -> None:
        try:
            self._save({"version": VERSION, "parts": {key: {"clips": clips, "insights": insights}
                                                      for key, (clips, insights) in self._parts.items()}})
        except Exception:
            # Only a later Continue would miss them.
            logger.warning("Could not save the picks of a finished part", exc_info=True)
