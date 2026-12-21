"""Keep source URLs, paths, and provider diagnostics out of application logs."""

import logging
import re

_URL = re.compile(
    r"(?:[a-z][a-z0-9+.-]{1,20}://[^\s/@]+@\S+|(?:https?|s3|file)://\S+)",
    re.IGNORECASE,
)
_PATH = re.compile(r"(?<![\w])(?:/[\w. -]+){2,}|[A-Za-z]:\\\S+")
_CREDENTIAL = re.compile(
    r"(?i)(?<![A-Za-z0-9_.-])(?:[A-Za-z0-9_.-]{0,80}(?:authorization|api[_ -]?key|token|password|secret)"
    r"(?:[_-](?:access|session|key|id|hash|value|secret|token|primary|secondary|master|private|public|auth|bearer|client)){0,3})"
    r"(?:\\?['\"])?\s*[:=]\s*"
    r"(?:(?:Bearer|Basic|Token|Api-Key|Digest)\s+)?"
    r"(?:\\\"(?:(?:Bearer|Basic|Token|Api-Key|Digest)\s+)?(?:\\\\|\\[^\"]|[^\"\\])*\\\"?"
    r"|'(?:(?:Bearer|Basic|Token|Api-Key|Digest)\s+)?(?:\\.|[^'\\])*'?"
    r"|\"(?:(?:Bearer|Basic|Token|Api-Key|Digest)\s+)?(?:\\.|[^\"\\])*\"?"
    r"|[^\s,;\"'}\]\)>]+)"
)
_BARE_SECRET = re.compile(
    r"(?<![A-Za-z0-9])(?:"
    r"sk-(?:or-v1-|ant-|proj-)?[A-Za-z0-9_-]{20,}"
    r"|AIza[0-9A-Za-z_-]{30,}"
    r"|hf_[A-Za-z0-9]{20,}"
    r"|(?:AKIA|ASIA)[0-9A-Z]{16}"
    r"|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|github_pat_[A-Za-z0-9_]{20,}"
    r"|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"
    r")(?![A-Za-z0-9])"
)


def safe_log_text(value: object) -> str:
    text = str(value)
    text = _URL.sub("[redacted URL]", text)
    text = _CREDENTIAL.sub("[redacted credential]", text)
    text = _BARE_SECRET.sub("[redacted credential]", text)
    text = _PATH.sub("[redacted path]", text)
    return text[:1000]


class SafeDiagnosticsFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            record.msg = safe_log_text(record.getMessage())
        except Exception:
            record.msg = "[diagnostic unavailable]"
        record.args = ()
        record.exc_info = None
        record.exc_text = None
        record.stack_info = None
        return True


def install_safe_logging() -> None:
    root = logging.getLogger()
    for handler in root.handlers:
        if not any(isinstance(item, SafeDiagnosticsFilter) for item in handler.filters):
            handler.addFilter(SafeDiagnosticsFilter())
