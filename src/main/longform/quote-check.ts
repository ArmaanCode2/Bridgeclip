import { lookup as dnsLookup } from 'dns'
import { Agent } from 'undici'
import { assertPublicWebUrl, isPublicAddress } from '../network-policy'
import type { QuoteCheckResult, ResearchSource } from '../../shared/longform-content'

/**
 * BridgeClip's own quote check (docs/LONGFORM_PLAN.md § 5a): for each source with a web address, fetch
 * the page and look for every quote word for word. It only reads public pages and never edits
 * sources.json. A page it can't read gives `unreadable` with the reason, never a guess.
 */

const MAX_PAGE_BYTES = 5 * 1024 * 1024
/** How much of a downloaded page is turned into text; a longer page is cut here. */
const MAX_PAGE_CHARS = 1_000_000
const TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 3
const PAGES_AT_ONCE = 3
/** A page with less text than this is a shell that needs a browser to fill in. */
const MIN_PAGE_TEXT = 200
const MAX_TAG = 4000

const PDF_DETAIL = 'PDF pages can’t be checked here'

// ---- Page text --------------------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚',
  ldquo: '“', rdquo: '”', bdquo: '„', hellip: '…', laquo: '«', raquo: '»', middot: '·', bull: '•', copy: '©', reg: '®',
  shy: '', times: '×', deg: '°', prime: '′', Prime: '″', eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë', aacute: 'á',
  agrave: 'à', acirc: 'â', auml: 'ä', iacute: 'í', icirc: 'î', iuml: 'ï', oacute: 'ó', ocirc: 'ô', ouml: 'ö', uacute: 'ú',
  ucirc: 'û', uuml: 'ü', ccedil: 'ç', ntilde: 'ñ', aring: 'å', szlig: 'ß', oelig: 'œ', aelig: 'æ', thinsp: ' ', ensp: ' ', emsp: ' '
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,10});/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small',
  'span', 'strong', 'sub', 'sup', 'time', 'u', 'var'
])

const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
const isNameChar = (code: number): boolean => isLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58
const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13)

/** The end of the `</name …>` closing tag that follows `from`, or -1 when the page never closes it. One pass, no backtracking. */
function closingTagEnd(html: string, name: string, from: number): number {
  for (let at = html.indexOf('</', from); at >= 0; at = html.indexOf('</', at + 2)) {
    if (html.slice(at + 2, at + 2 + name.length).toLowerCase() !== name) continue
    let end = at + 2 + name.length
    while (end < html.length && isSpace(html.charCodeAt(end))) end++
    if (html[end] === '>') return end + 1
  }
  return -1
}

/**
 * The text between tags. Comments, script and style blocks are cut (to their end, or the end of the page
 * when they never close). Found with `indexOf` scans that only move forward, so a page made of thousands
 * of `<!--` or `<` can't take quadratic time. A `<` that doesn't start a tag stays as text.
 */
function stripMarkup(html: string): string {
  const kept: string[] = []
  let textFrom = 0
  let at = html.indexOf('<')
  // The next `>` at or after `at`; moved on only when `at` passes it, or -1 when there is none left.
  let greater = -2
  while (at >= 0) {
    let end: number
    let gap = ' '
    if (html.startsWith('<!--', at)) {
      const close = html.indexOf('-->', at + 4)
      end = close < 0 ? html.length : close + 3
    } else {
      const next = html.charCodeAt(at + 1)
      if (!isLetter(next) && next !== 47 && next !== 33 && next !== 63) {
        at = html.indexOf('<', at + 1)
        continue
      }
      if (greater !== -1 && greater < at) greater = html.indexOf('>', at)
      if (greater < 0 || greater - at > MAX_TAG) {
        at = html.indexOf('<', at + 1)
        continue
      }
      end = greater + 1
      let nameStart = at + 1
      if (next === 47) nameStart++
      let nameEnd = nameStart
      while (nameEnd < greater && isNameChar(html.charCodeAt(nameEnd))) nameEnd++
      const name = html.slice(nameStart, nameEnd).toLowerCase()
      const nameFinished = nameEnd === greater || isSpace(html.charCodeAt(nameEnd))
      if (next !== 47 && (name === 'script' || name === 'style') && (nameFinished || html[nameEnd] === '/')) {
        const close = closingTagEnd(html, name, end)
        end = close < 0 ? html.length : close
      } else if (nameFinished && INLINE_TAGS.has(name)) {
        // A word split by <b> or <i> stays one word; any other tag is a break between words.
        gap = ''
      }
    }
    kept.push(html.slice(textFrom, at), gap)
    textFrom = end
    at = html.indexOf('<', end)
  }
  kept.push(html.slice(textFrom))
  return kept.join('')
}

/** The readable text of an HTML page: no script, style, comments or tags; common entities decoded. */
export function htmlToText(html: string): string {
  return decodeEntities(stripMarkup(html))
}

// ---- Matching ---------------------------------------------------------------------------------------

/** Lowercase, NFKC, curly quotes and dashes made plain, spacing around hyphens and runs of spaces collapsed. */
export function normalizeForMatch(text: string): string {
  return text.normalize('NFKC').toLowerCase()
    .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/ ?- ?/g, '-')
    .trim()
}

/**
 * Whether the quote is on the page word for word. A quote with an ellipsis (… or ...) is split there:
 * every part must appear, in order. Both texts must already be normalized.
 */
export function findQuote(page: string, quote: string): { found: boolean; detail: string | null } {
  const parts = normalizeForMatch(quote).split(/ ?\[?\.{3,}\]? ?/).map((part) => part.trim()).filter(Boolean)
  if (!parts.length) return { found: false, detail: 'The quote is empty.' }
  let from = 0
  for (const [index, part] of parts.entries()) {
    const at = page.indexOf(part, from)
    if (at < 0) {
      if (parts.length === 1) return { found: false, detail: 'These words aren’t on the page as written.' }
      return { found: false, detail: `Part ${index + 1} of ${parts.length} of the quote (the words between its “…”) isn’t on the page, or comes out of order.` }
    }
    from = at + part.length
  }
  return { found: true, detail: null }
}

// ---- Fetching ---------------------------------------------------------------------------------------

/** `cut` is true when only the first MAX_PAGE_CHARS of the page were read. */
type Page = { text: string; cut: boolean } | { problem: string }

const REDIRECTS = new Set([301, 302, 303, 307, 308])

function charsetOf(contentType: string, head: Buffer): string {
  const fromHeader = contentType.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1]
  const fromMeta = head.toString('latin1').match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1]
  return (fromHeader ?? fromMeta ?? 'utf-8').toLowerCase()
}

function decodeBody(body: Buffer, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType, body.subarray(0, 4096))).decode(body)
  } catch {
    return new TextDecoder('utf-8').decode(body)
  }
}

/** The body, or null when it is bigger than the cap. */
async function readBody(response: Response): Promise<Buffer | null> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_PAGE_BYTES) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let size = 0
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.length
    if (size > MAX_PAGE_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(Buffer.from(part.value))
  }
  return Buffer.concat(chunks)
}

function statusProblem(status: number): string {
  if (status === 401 || status === 403) return `The site didn’t let BridgeClip read this page (${status}).`
  if (status === 404 || status === 410) return `The page wasn’t found (${status}).`
  if (status === 429) return 'The site asked BridgeClip to slow down (429).'
  return `The page answered with an error (${status}).`
}

/**
 * Connects only to public addresses. The name is resolved here, when each socket opens, and every
 * address must be public, so a DNS that answers differently the second time can't point a request
 * inside the network. `onBlocked` runs when an address is refused.
 */
export function publicOnlyAgent(onBlocked: () => void): Agent {
  return new Agent({
    connect: {
      lookup(hostname, options, callback) {
        dnsLookup(hostname, { all: true }, (error, addresses) => {
          if (error) {
            callback(error, '', 0)
            return
          }
          if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
            onBlocked()
            callback(new Error('Only public web pages can be read.'), '', 0)
            return
          }
          if (options.all) callback(null, addresses)
          else callback(null, addresses[0].address, addresses[0].family)
        })
      }
    }
  })
}

/**
 * The page's text, normalized for matching. Every address, the first and each redirect, must be a
 * public web address, checked before the request and again when the connection is made; at most
 * 3 redirects, 15 seconds in all and 5 MB (only the first million characters are read).
 */
async function loadPage(url: string): Promise<Page> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let blocked = false
  const agent = publicOnlyAgent(() => { blocked = true })
  try {
    let current = url
    for (let redirects = 0; ; redirects++) {
      try {
        await assertPublicWebUrl(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code) return { problem: 'The site’s address couldn’t be found.' }
        return { problem: redirects ? 'The page sends BridgeClip to an address that isn’t a public website.' : 'This address isn’t a public web page.' }
      }
      const response = await fetch(current, {
        redirect: 'manual',
        signal,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; BridgeClip quote check)', accept: 'text/html,text/plain;q=0.9,*/*;q=0.1' },
        dispatcher: agent
      } as RequestInit & { dispatcher: Agent })
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => {})
        if (!location) return { problem: 'The page redirects without saying where to.' }
        if (redirects >= MAX_REDIRECTS) return { problem: 'The page redirects more than 3 times.' }
        current = new URL(location, current).href
        continue
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        return { problem: statusProblem(response.status) }
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const isPdf = contentType.includes('pdf')
      const isText = /^(text\/|application\/xhtml)/.test(contentType) || contentType === ''
      if (!isPdf && !isText) {
        await response.body?.cancel().catch(() => {})
        return { problem: `This kind of page (${contentType.split(';')[0]}) can’t be checked here.` }
      }
      if (isPdf) {
        await response.body?.cancel().catch(() => {})
        return { problem: PDF_DETAIL }
      }
      const body = await readBody(response)
      if (!body) return { problem: 'The page is larger than 5 MB.' }
      // A PDF sent without its type.
      if (body.subarray(0, 5).toString('latin1') === '%PDF-') return { problem: PDF_DETAIL }
      const full = decodeBody(body, contentType)
      const cut = full.length > MAX_PAGE_CHARS
      const decoded = cut ? full.slice(0, MAX_PAGE_CHARS) : full
      const text = normalizeForMatch(/html/.test(contentType) || (contentType === '' && /<html|<!doctype/i.test(decoded.slice(0, 2000))) ? htmlToText(decoded) : decoded)
      if (text.length < MIN_PAGE_TEXT) return { problem: 'The page has almost no text. It may need a browser to load its content.' }
      return { text, cut }
    }
  } catch {
    if (blocked) return { problem: 'The site’s address isn’t a public website.' }
    return { problem: signal.aborted ? 'The page took longer than 15 seconds to load.' : 'The page couldn’t be reached.' }
  } finally {
    await agent.close().catch(() => {})
  }
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function inPool<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) await work(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/** One result per quote, in source order. Sources without a web address give `no-url`. */
export async function checkSourceQuotes(sources: ResearchSource[]): Promise<QuoteCheckResult[]> {
  const urls = [...new Set(sources.filter((source) => source.url && source.quotes.length).map((source) => source.url!))]
  const pages = new Map<string, Page>()
  await inPool(urls, PAGES_AT_ONCE, async (url) => { pages.set(url, await loadPage(url)) })

  const results: QuoteCheckResult[] = []
  for (const source of sources) {
    const page = source.url ? pages.get(source.url) : undefined
    for (const [quote, entry] of source.quotes.entries()) {
      if (!source.url || !page) results.push({ source: source.id, quote, status: 'no-url', detail: 'This source has no web address.' })
      else if ('problem' in page) results.push({ source: source.id, quote, status: 'unreadable', detail: page.problem })
      else {
        const { found, detail } = findQuote(page.text, entry.text)
        results.push({
          source: source.id,
          quote,
          status: found ? 'found' : 'not-found',
          detail: !found && page.cut ? 'These words aren’t in the first million characters of the page, which is as much as BridgeClip reads.' : detail
        })
      }
    }
  }
  return results
}
