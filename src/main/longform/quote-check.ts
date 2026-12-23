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

/** HTML 4's named entities (BUG-092), as names in code-point order from U+00A0, then name:code pairs. */
const LATIN1_ENTITIES = `
  nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro
  para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil
  Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave
  Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml
  igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute
  thorn yuml
`
const OTHER_ENTITIES = `
  quot:34 amp:38 apos:39 lt:60 gt:62 OElig:338 oelig:339 Scaron:352 scaron:353 Yuml:376 fnof:402 circ:710 tilde:732
  Alpha:913 Beta:914 Gamma:915 Delta:916 Epsilon:917 Zeta:918 Eta:919 Theta:920 Iota:921 Kappa:922 Lambda:923 Mu:924
  Nu:925 Xi:926 Omicron:927 Pi:928 Rho:929 Sigma:931 Tau:932 Upsilon:933 Phi:934 Chi:935 Psi:936 Omega:937 alpha:945
  beta:946 gamma:947 delta:948 epsilon:949 zeta:950 eta:951 theta:952 iota:953 kappa:954 lambda:955 mu:956 nu:957
  xi:958 omicron:959 pi:960 rho:961 sigmaf:962 sigma:963 tau:964 upsilon:965 phi:966 chi:967 psi:968 omega:969
  thetasym:977 upsih:978 piv:982 ensp:8194 emsp:8195 thinsp:8201 zwnj:8204 zwj:8205 lrm:8206 rlm:8207 ndash:8211
  mdash:8212 lsquo:8216 rsquo:8217 sbquo:8218 ldquo:8220 rdquo:8221 bdquo:8222 dagger:8224 Dagger:8225 bull:8226
  hellip:8230 permil:8240 prime:8242 Prime:8243 lsaquo:8249 rsaquo:8250 oline:8254 frasl:8260 euro:8364 image:8465
  weierp:8472 real:8476 trade:8482 alefsym:8501 larr:8592 uarr:8593 rarr:8594 darr:8595 harr:8596 crarr:8629 lArr:8656
  uArr:8657 rArr:8658 dArr:8659 hArr:8660 forall:8704 part:8706 exist:8707 empty:8709 nabla:8711 isin:8712 notin:8713
  ni:8715 prod:8719 sum:8721 minus:8722 lowast:8727 radic:8730 prop:8733 infin:8734 ang:8736 and:8743 or:8744 cap:8745
  cup:8746 int:8747 there4:8756 sim:8764 cong:8773 asymp:8776 ne:8800 equiv:8801 le:8804 ge:8805 sub:8834 sup:8835
  nsub:8836 sube:8838 supe:8839 oplus:8853 otimes:8855 perp:8869 sdot:8901 lceil:8968 rceil:8969 lfloor:8970
  rfloor:8971 lang:9001 rang:9002 loz:9674 spades:9824 clubs:9827 hearts:9829 diams:9830
`
const NAMED_ENTITIES: Record<string, string> = (() => {
  const table: Record<string, string> = {}
  LATIN1_ENTITIES.trim().split(/\s+/).forEach((name, index) => { table[name] = String.fromCodePoint(0xa0 + index) })
  for (const pair of OTHER_ENTITIES.trim().split(/\s+/)) {
    const [name, code] = pair.split(':')
    table[name] = String.fromCodePoint(Number(code))
  }
  // Spaces and invisible marks read as what they look like on the page.
  for (const name of ['nbsp', 'ensp', 'emsp', 'thinsp']) table[name] = ' '
  for (const name of ['shy', 'zwnj', 'zwj', 'lrm', 'rlm']) table[name] = ''
  return table
})()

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
/**
 * A <sup> holding only a footnote number or marker ("12", "[3]", "4,5") that links to its note: dropped,
 * so the words around it meet (BUG-092). One without a link is an exponent (km², 10⁶) and stays.
 */
const SUP_FOOTNOTE = /^[\s,\-–[\]]*\d[\s\d,\-–[\]]{0,23}$/

/** Whether the text up to a tag ends in a number, with or without a full stop or comma. `run` follows what is in `kept`. */
function endsInNumber(kept: string[], run: string): boolean {
  let text = run
  // Between the number and its footnote there are a few tags at most, such as the link around it.
  for (let back = 1; !text && back <= 6 && back <= kept.length; back++) text = kept[kept.length - back]
  return /\d[.,]?$/.test(text.slice(-2))
}

function stripMarkup(html: string): string {
  const kept: string[] = []
  // Where the text of an open <sup> starts in `kept`, or -1; and whether it holds a link.
  let supFrom = -1
  let supLink = false
  let textFrom = 0
  let at = html.indexOf('<')
  // The next `>` at or after `at`; moved on only when `at` passes it, or -1 when there is none left.
  let greater = -2
  while (at >= 0) {
    let end: number
    let gap = ' '
    let tagName = ''
    let closing = false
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
      if (nameFinished) {
        tagName = name
        closing = next === 47
      }
      if (next !== 47 && (name === 'script' || name === 'style') && (nameFinished || html[nameEnd] === '/')) {
        const close = closingTagEnd(html, name, end)
        end = close < 0 ? html.length : close
      } else if (nameFinished && INLINE_TAGS.has(name)) {
        // A word split by <b> or <i> stays one word; any other tag is a break between words.
        gap = ''
      }
    }
    if (tagName === 'sup' && !closing && /\d/.test(html[end] ?? '') && endsInNumber(kept, html.slice(textFrom, at))) gap = '^'
    if (tagName === 'a' && !closing && supFrom >= 0) supLink = true
    if (tagName === 'sup' && closing && supFrom >= 0 && supLink && SUP_FOOTNOTE.test(kept.slice(supFrom).join('') + html.slice(textFrom, at))) {
      kept.length = supFrom
      if (kept[supFrom - 1] === '^') kept[supFrom - 1] = ''
      kept.push(gap)
    } else kept.push(html.slice(textFrom, at), gap)
    if (tagName === 'sup') {
      supFrom = closing ? -1 : kept.length
      supLink = false
    }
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
  // A superscript after a number is not part of it: "2019³" is a footnote and "10⁶" a power, never 20193 or 106.
  return text.replace(/(\d[.,]?)(?=[⁰¹²³⁴-⁹])/g, '$1^').normalize('NFKC').toLowerCase()
    .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    // Reference markers between words ([1], [12–14], [a], [citation needed]); never "[...]" (BUG-092).
    .replace(/\[(?:\d{1,3}(?:[,–-]\d{1,3})*|[a-z]|(?:note|nb) ?\d{1,3}|citation needed)\]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ ?- ?/g, '-')
    .trim()
}

const DIGIT = /\d/

/**
 * Whether a number at the edge of the found words goes on beyond them (BUG-243): "5 million" is not in
 * "25 million" or "1.5 million", nor "250" in "1,250" or "250,000".
 */
function cutsNumber(page: string, at: number, end: number): boolean {
  // "10" in "10^6" is another number; "2019" in "2019^3" has a footnote after it.
  if (page[end] === '^' && DIGIT.test(page[end + 1] ?? '') && /(?:^|\D)(?:10|2)$/.test(page.slice(Math.max(0, end - 3), end))) return true
  const before = DIGIT.test(page[at]) && (DIGIT.test(page[at - 1] ?? '') || (/[.,]/.test(page[at - 1] ?? '') && DIGIT.test(page[at - 2] ?? '')))
  return before || (DIGIT.test(page[end - 1]) && (DIGIT.test(page[end] ?? '') || (/[.,]/.test(page[end] ?? '') && DIGIT.test(page[end + 1] ?? ''))))
}

/** Where the words stand on the page from `from` on, with no number cut; -1 when they don't. */
function findWords(page: string, words: string, from: number): number {
  let at = page.indexOf(words, from)
  while (at >= 0 && cutsNumber(page, at, at + words.length)) at = page.indexOf(words, at + 1)
  return at
}

/** One word between two "…" needs this much, or almost any page has it somewhere. */
const MIN_PART_LETTERS = 6

/**
 * Whether the quote is on the page word for word. A quote with an ellipsis (… or ...) is split there:
 * every part must appear, in order. Both texts must already be normalized.
 */
export function findQuote(page: string, quote: string): { found: boolean; detail: string | null } {
  const wanted = normalizeForMatch(quote)
  const marked = search(page, wanted)
  if (marked.found || !page.includes('^')) return marked
  // A quote copied with its footnote glued on ("in 20193 the war") is on the page as well.
  const plain = search(page.replaceAll('^', ''), wanted.replaceAll('^', ''))
  return plain.found ? plain : marked
}

function search(page: string, quote: string): { found: boolean; detail: string | null } {
  const parts = quote.split(/ ?\[?\.{3,}\]? ?/).map((part) => part.trim()).filter(Boolean)
  if (!parts.length) return { found: false, detail: 'The quote is empty.' }
  let from = 0
  for (const [index, part] of parts.entries()) {
    if (parts.length > 1 && !part.includes(' ') && part.replace(/[^\p{L}\p{N}]/gu, '').length < MIN_PART_LETTERS) {
      return { found: false, detail: `Part ${index + 1} of ${parts.length} of the quote (“${part}”) is too short to look for on its own. Quote more words around the “…”.` }
    }
    const at = findWords(page, part, from)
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
      // The whole page (at most 5 MB) becomes text first, then the text is cut: scripts and markup
      // before the article no longer push it past the cut (BUG-092).
      const isHtml = /html/.test(contentType) || (contentType === '' && /<html|<!doctype/i.test(full.slice(0, 2000)))
      const whole = normalizeForMatch(isHtml ? htmlToText(full) : full)
      if (whole.length < MIN_PAGE_TEXT) return { problem: 'The page has almost no text. It may need a browser to load its content.' }
      const cut = whole.length > MAX_PAGE_CHARS
      return { text: cut ? whole.slice(0, MAX_PAGE_CHARS) : whole, cut }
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
        // Past the cut nothing is known, so it isn't "not found" (BUG-092).
        results.push({
          source: source.id,
          quote,
          status: found ? 'found' : page.cut ? 'unreadable' : 'not-found',
          detail: !found && page.cut ? 'The page is longer than BridgeClip reads (its first million characters of text), and these words aren’t in that part.' : detail
        })
      }
    }
  }
  return results
}
