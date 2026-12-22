"""Keep source URLs, paths, and provider diagnostics out of application logs."""

import logging
import re
from collections.abc import Iterator

_URL = re.compile(
    r"(?:[a-z][a-z0-9+.-]{1,20}://[^\s/@]+@\S+|(?:https?|s3|file)://\S+)",
    re.IGNORECASE,
)
_PATH = re.compile(r"(?<![\w])(?:/[\w. -]+){2,}|[A-Za-z]:\\\S+")
# Numbered ones too: password2, api_key_2, token1_secret.
_NAME = (
    r"(?:authorization|api[_ -]?key|token|password|secret)[0-9]{0,8}"
    r"(?:[_-](?:(?:access|session|key|id|hash|value|secret|token|primary|secondary|master|private|public|auth|bearer|client)[0-9]{0,8}"
    r"|[0-9]{1,8})){0,3}"
)
# A secret's name up to where its value starts: name=, name: or "name": and any scheme before the credential.
_NAME_BEFORE_VALUE = re.compile(
    r"(?i)" + _NAME + r"(?:\\?['\"])?\s*[:=]{1,3}>?\s*(?:(?:Bearer|Basic|Digest)\s+|(?:Token|Api-Key)\s+(?![:=]))?"
)
# A quoted value, which may be escaped JSON or Python bytes, and may be cut off.
_QUOTED_VALUE = re.compile(
    r"\\\"(?:\\\\|\\[^\"]|[^\"\\])*(?:\\\")?|[bBrRuU]{0,2}'(?:\\.|[^'\\])*'?|[bBrRuU]{0,2}\"(?:\\.|[^\"\\])*\"?"
)
# An unquoted value runs to a space or separator, over quotes and brackets inside it.
_UNQUOTED_VALUE = re.compile(r"[^\s,;\"}]*")
# An unquoted Authorization header whose credential is spread along the line (Digest, NTLM, AWS4, ...).
_AUTHORIZATION_LINE = re.compile(
    r"(?i)authorization[ \t]*(?:"
    r":(?![ \t]*(?:(?:Bearer|Basic|Api-Key)\s|Token[ \t]+[^\s=]+(?:\s|\Z)|[bru]{0,2}\\?['\"]))[ \t]*[a-z][a-z0-9-]*[ \t]"
    r"|=[ \t]*(?:Digest|NTLM|Negotiate|OAuth|Hawk|AWS4-HMAC-SHA256)[ \t])[^\r\n]*"
)
# A header as a pair: ("name", "value"), or ["name", "value"] inside a list.
_CREDENTIAL_PAIR = re.compile(
    r"(?i)(?:\(|(?<=[\[(,])\s{0,20}\[)\s{0,20}[bru]{0,2}\\?['\"][A-Za-z0-9_.-]{0,80}" + _NAME + r"\\?['\"]\s{0,20},\s{0,20}"
    r"(?:\\\"(?:\\\\|\\[^\"]|[^\"\\])*(?:\\\"|\Z)|[bru]{0,2}'(?:\\.|[^'\\])*(?:'|\Z)|[bru]{0,2}\"(?:\\.|[^\"\\])*(?:\"|\Z))"
    r"(?=\s{0,20},?\s{0,20}(?:[)\]]|\Z))"
)
# A scheme and its credential with no header name. The credential must look like one, so "Bearer
# authentication failed" and "Basic setup" stay readable. Case-sensitive apart from the scheme.
_BARE_SCHEME = re.compile(
    r"(?<![A-Za-z0-9_-])(?:"
    r"(?i:bearer)\s+['\"]?(?:(?=[A-Za-z0-9._~+/-]*(?:[0-9]|[a-z][A-Z][A-Za-z0-9._~+/-]*[a-z][A-Z]))[A-Za-z0-9._~+/-]{6,}"
    r"|[A-Za-z0-9._~+/-]{24,})=*"
    r"|(?i:basic)\s+['\"]?(?=[A-Za-z0-9+/]*(?:[0-9=]|[a-z][A-Z]))(?=[0-9+/]*[A-Za-z])"
    r"(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)(?![A-Za-z0-9+/=]))"
)
# header.claims.signature. It starts where the run of letters does: starting at each "eyJ" took quadratic time.
_JWT = re.compile(r"(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{13,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")
_BARE_SECRET = re.compile(
    r"(?<![A-Za-z0-9])(?:"
    r"sk-(?:or-v1-|ant-|proj-)?[A-Za-z0-9_-]{20,}"
    r"|AIza[0-9A-Za-z_-]{20,}"
    r"|hf_[A-Za-z0-9]{20,}"
    r"|(?:AKIA|ASIA)[0-9A-Z]{16}"
    r"|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|github_pat_[A-Za-z0-9_]{20,}"
    r")(?![A-Za-z0-9])"
)


def _named_secrets(text: str) -> Iterator[tuple[int, int]]:
    """Where each secret's name and value are. Every name is looked at by itself, inside values too, so one
    match can never swallow the place where the next secret starts."""
    unquoted = (0, -1)
    for name in _NAME_BEFORE_VALUE.finditer(text):
        quoted = _QUOTED_VALUE.match(text, name.end())
        # Text run on after a closing quote is still part of the value.
        end = quoted.end() if quoted else name.end()
        # Any position in the same unquoted run ends where the run does, so a long run is read once.
        if not unquoted[0] <= end <= unquoted[1]:
            unquoted = (end, _UNQUOTED_VALUE.match(text, end).end())
        if unquoted[1] > name.end():
            yield name.start(), unquoted[1]


def safe_log_text(value: object) -> str:
    """Replaces every stretch of text that any rule finds, overlapping ones together. All rules read the
    original text, so hiding one thing never hides from the next rule that another starts inside it."""
    text = str(value)
    found = [(*match.span(), "[redacted URL]") for match in _URL.finditer(text)]
    # A path takes the words after it too, so the path inside an address is not looked at.
    without_addresses = _URL.sub(lambda match: "\0" * len(match[0]), text)
    found.extend((*match.span(), "[redacted path]") for match in _PATH.finditer(without_addresses))
    found.extend((*span, "[redacted credential]") for span in _named_secrets(text))
    for pattern in (_AUTHORIZATION_LINE, _CREDENTIAL_PAIR, _BARE_SCHEME, _JWT, _BARE_SECRET):
        found.extend((*match.span(), "[redacted credential]") for match in pattern.finditer(text))
    parts, shown_from = [], 0
    for start, end, label in sorted(found):
        if start >= shown_from:
            parts += [text[shown_from:start], label]
        shown_from = max(shown_from, end)
    return ("".join(parts) + text[shown_from:])[:1000]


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
