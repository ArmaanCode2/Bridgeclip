/**
 * Hides keys, web addresses and paths in text that goes to the log: the engine's rules
 * (engine/clip_engine/logging_safety.py, where each one is explained), for output the engine didn't write through its
 * own logging (BUG-310). Both read the samples in tests/fixtures/log-redaction.json: change them together.
 */

const URLS = /(?:[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/@]+@\S+|(?:https?|s3|file):\/\/\S+)/gi
const PATHS = /(?<![\p{L}\p{N}_])(?:\/[\p{L}\p{N}_. -]+){2,}|[A-Za-z]:\\\S+/gu
const PART = 'access|session|key|id|hash|value|secret|token|primary|secondary|master|private|public|auth|bearer|client'
const NAME = `(?:authorization|api[_ -]?key|token|password|secret)(?:[_-](?:${PART})){0,3}`
const NUMBERED_NAME = `(?:authorization|api[_ -]?key|token|password|secret)[0-9]{0,8}(?:[_-](?:(?:${PART})[0-9]{0,8}|[0-9]{1,8})){0,3}`
const NAMES_BEFORE_VALUE = [NAME, NUMBERED_NAME].map((name) => new RegExp(
  name + String.raw`(?:\\?['"])?\s*[:=]{1,3}>?\s*(?:(?:Bearer|Basic|Digest)\s+|(?:Token|Api-Key)\s+(?![\s:=]))?`, 'gi'))
const QUOTED_VALUE = /\\"(?:\\\\|\\[^"]|[^"\\])*(?:\\")?|[bBrRuU]{0,2}'(?:\\[^\n]|[^'\\])*'?|[bBrRuU]{0,2}"(?:\\[^\n]|[^"\\])*"?/y
const UNQUOTED_VALUE = /[^\s,;"}]*/y
const AUTHORIZATION_LINE = /authorization[ \t]*(?::(?![ \t]*(?:(?:Bearer|Basic|Api-Key)\s|Token[ \t]+[^\s=]+(?:\s|$)|[bru]{0,2}\\?['"]))[ \t]*[a-z][a-z0-9-]*[ \t]|=[ \t]*(?:Digest|NTLM|Negotiate|OAuth|Hawk|AWS4-HMAC-SHA256)[ \t])[^\r\n]*/gi
const CREDENTIAL_PAIRS = [NAME, NUMBERED_NAME].map((name) => new RegExp(
  String.raw`(?:\(|(?<=[\[(,])\s{0,20}\[)\s{0,20}[bru]{0,2}\\?['"][A-Za-z0-9_.-]{0,80}` + name + String.raw`\\?['"]\s{0,20},\s{0,20}` +
  String.raw`(?:\\"(?:\\\\|\\[^"]|[^"\\])*(?:\\"|$)|[bru]{0,2}'(?:\\[^\n]|[^'\\])*(?:'|$)|[bru]{0,2}"(?:\\[^\n]|[^"\\])*(?:"|$))` +
  String.raw`(?=\s{0,20},?\s{0,20}(?:[)\]]|$))`, 'gi'))
const BARE_SCHEME = /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr]\s+['"]?(?:(?=[A-Za-z0-9._~+/-]*(?:[0-9]|[a-z][A-Z][A-Za-z0-9._~+/-]*[a-z][A-Z]))[A-Za-z0-9._~+/-]{6,}|[A-Za-z0-9._~+/-]{24,})=*|[Bb][Aa][Ss][Ii][Cc]\s+['"]?(?=[A-Za-z0-9+/]*(?:[0-9=]|[a-z][A-Z]))(?=[0-9+/]*[A-Za-z])(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)(?![A-Za-z0-9+/=]))/g
const JWT = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{13,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g
const BARE_SECRET = /(?<![A-Za-z0-9])(?:sk-(?:or-v1-|ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9])/g

type Span = [start: number, end: number, label: string]

/** Where the value that starts at `at` ends, by the given pattern, or null when there is none. */
function endOf(pattern: RegExp, text: string, at: number): number | null {
  pattern.lastIndex = at
  return pattern.test(text) ? pattern.lastIndex : null
}

function* namedSecrets(text: string, names: RegExp): Generator<Span> {
  for (const name of text.matchAll(names)) {
    const start = name.index + name[0].length
    // Text run on after a closing quote is still part of the value.
    const end = endOf(UNQUOTED_VALUE, text, endOf(QUOTED_VALUE, text, start) ?? start) ?? start
    if (end > start) yield [name.index, end, '[redacted credential]']
  }
}

/** Every rule reads the original text, so hiding one thing never hides from the next rule that another starts in it. */
export function safeLogText(text: string): string {
  const all = (pattern: RegExp, from: string, label: string): Span[] => [...from.matchAll(pattern)].map((match) => [match.index, match.index + match[0].length, label])
  const found: Span[] = [
    ...all(URLS, text, '[redacted URL]'),
    // A path takes the words after it too, so the path inside an address is not looked at.
    ...all(PATHS, text.replace(URLS, (url) => '\0'.repeat(url.length)), '[redacted path]'),
    ...NAMES_BEFORE_VALUE.flatMap((names) => [...namedSecrets(text, names)]),
    ...[AUTHORIZATION_LINE, ...CREDENTIAL_PAIRS, BARE_SCHEME, JWT, BARE_SECRET].flatMap((pattern) => all(pattern, text, '[redacted credential]'))
  ]
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : 1))
  let shown = ''
  let from = 0
  for (const [start, end, label] of found) {
    if (start >= from) shown += text.slice(from, start) + label
    from = Math.max(from, end)
  }
  return shown + text.slice(from)
}
