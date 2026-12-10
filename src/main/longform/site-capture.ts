import { BrowserWindow, session } from 'electron'
import { lookup } from 'dns/promises'
import { isIP } from 'net'
import { assertPublicWebUrl, isPublicAddress } from '../network-policy'
import { logger, errorSummary } from '../logger'
import { startCaptureProxy, type CaptureProxy } from './capture-proxy'
import type { StyleRefColour } from '../../shared/longform-style-chat'

/**
 * A website's look for the Style workspace (docs/LONGFORM_NEXT_PLAN.md Phase 3): a screenshot, a capped
 * full-page picture, the colours its styles declare and its font family names. A hidden window of its
 * own: sandboxed, no Node, an in-memory session that refuses every permission, download and pop-up, and
 * lets a request through only to a public web address (each one checked). 30 seconds at most. Fonts
 * are names only: a website's font files are never downloaded into a style.
 */

const PARTITION = 'longform-site-capture'
const TIMEOUT_MS = 30_000
const WIDTH = 1440
const HEIGHT = 900
const MAX_FULL_HEIGHT = 4000
const HEX = /^#[0-9a-f]{6}$/
const FONT = /^[\w .'-]{1,60}$/

export interface SiteCapture {
  url: string
  title: string | null
  screenshot: Buffer
  /** The page down to 4,000 px; null when it is no taller than the screen. */
  fullPage: Buffer | null
  colours: StyleRefColour[]
  fonts: string[]
}

/**
 * Answers are kept for a minute only, so a name that later points somewhere private isn't trusted for
 * long; a lookup that fails isn't kept at all. This is the first filter: the connection itself goes
 * through the capture proxy, which checks the address it connects to (BUG-094).
 */
const HOST_TTL_MS = 60_000
/** Distinct hosts one capture may reach: a page asking for thousands would tie up the app's lookups. */
const MAX_HOSTS = 64
const publicHosts = new Map<string, { ok: boolean; at: number }>()
const hostsPerPage = new Map<number, Set<string>>()

/** Every request the capture window makes: http(s) to a public address, or data/blob inside the page. */
async function allowed(url: string, contentsId: number | undefined): Promise<boolean> {
  let parsed: URL
  try { parsed = new URL(url) } catch { return false }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  if (parsed.username || parsed.password) return false
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (contentsId !== undefined) {
    const hosts = hostsPerPage.get(contentsId) ?? new Set<string>()
    if (!hosts.has(host) && hosts.size >= MAX_HOSTS) return false
    hosts.add(host)
    hostsPerPage.set(contentsId, hosts)
  }
  const known = publicHosts.get(host)
  if (known && Date.now() - known.at < HOST_TTL_MS) return known.ok
  let ok: boolean
  try {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) ok = false
    else if (isIP(host)) ok = isPublicAddress(host)
    else {
      const addresses = await lookup(host, { all: true })
      ok = addresses.length > 0 && addresses.every(({ address }) => isPublicAddress(address))
    }
  } catch {
    return false
  }
  if (publicHosts.size > 500) publicHosts.clear()
  publicHosts.set(host, { ok, at: Date.now() })
  return ok
}

let sessionReady = false

/** The checking proxy (BUG-094): one for the captures running now, closed when the last one ends. */
let proxy: Promise<CaptureProxy> | null = null
let proxyUsers = 0

/** Sends the capture session through the checking proxy; the function returned lets it go. */
async function throughProxy(ses: Electron.Session): Promise<() => void> {
  proxyUsers++
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    proxyUsers--
    if (proxyUsers === 0 && proxy) {
      const running = proxy
      proxy = null
      void running.then((open) => open.close(), () => {})
    }
  }
  try {
    proxy ??= startCaptureProxy()
    const { port } = await proxy
    // <-loopback>: names like localhost go to the proxy too, which refuses them, instead of straight out.
    await ses.setProxy({ proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' })
  } catch (error) {
    release()
    throw error
  }
  return release
}

function captureSession(): Electron.Session {
  const ses = session.fromPartition(PARTITION)
  if (!sessionReady) {
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    ses.on('will-download', (event) => event.preventDefault())
    ses.webRequest.onBeforeRequest((details, callback) => {
      void allowed(details.url, details.webContentsId).then((ok) => callback({ cancel: !ok }), () => callback({ cancel: true }))
    })
    sessionReady = true
  }
  return ses
}

/** Runs in the page: declared colours (backgrounds, text, headings, buttons, links, CSS custom properties) and font families. */
const READ_LOOK = `(() => {
  const toHex = (value) => {
    const m = /rgba?\\((\\d+)[, ]+(\\d+)[, ]+(\\d+)(?:[, /]+([\\d.]+))?\\)/.exec(value || '')
    if (!m || (m[4] !== undefined && Number(m[4]) < 0.5)) return null
    return '#' + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('')
  }
  const colours = []
  const add = (value, role) => { const hex = toHex(value); if (hex && !colours.some((c) => c.hex === hex)) colours.push({ hex, role }) }
  const style = (el) => (el ? getComputedStyle(el) : null)
  const body = style(document.body)
  if (body) { add(body.backgroundColor, 'background'); add(body.color, 'text') }
  for (const [selector, role] of [['header', 'header'], ['nav', 'navigation'], ['main', 'main'], ['footer', 'footer'], ['h1', 'heading'], ['h2', 'heading'], ['a', 'link'], ['button', 'button'], ['[class*="btn"]', 'button']]) {
    const el = document.querySelector(selector)
    const s = style(el)
    if (!s) continue
    add(s.backgroundColor, role + ' background')
    add(s.color, role)
  }
  const root = style(document.documentElement)
  if (root) {
    for (let i = 0; i < root.length && colours.length < 40; i++) {
      const name = root[i]
      if (!name.startsWith('--')) continue
      const value = root.getPropertyValue(name).trim()
      const probe = document.createElement('i')
      probe.style.color = value
      if (!probe.style.color) continue
      document.body.appendChild(probe)
      add(getComputedStyle(probe).color, name)
      probe.remove()
    }
  }
  const fonts = []
  for (const selector of ['body', 'h1', 'h2', 'button', 'nav']) {
    const s = style(document.querySelector(selector))
    if (!s) continue
    for (const part of s.fontFamily.split(',')) {
      const name = part.trim().replace(/^["']|["']$/g, '')
      if (name && !fonts.includes(name)) fonts.push(name)
    }
  }
  return { title: document.title, colours: colours.slice(0, 40), fonts: fonts.slice(0, 12), height: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) }
})()`

/** Captures a public page. Everything (loading, reading, picturing) shares one 30-second limit; `signal` stops it sooner. */
export async function captureSite(url: string, signal?: AbortSignal): Promise<SiteCapture> {
  try {
    await assertPublicWebUrl(url)
  } catch {
    throw new Error('Only public web addresses can be captured.')
  }
  if (signal?.aborted) throw new Error('Stopped.')
  const ses = captureSession()
  let releaseProxy: () => void
  try {
    releaseProxy = await throughProxy(ses)
  } catch (error) {
    logger.warn('longform.site_capture.proxy_failed', errorSummary(error))
    throw new Error('The page couldn’t be captured: BridgeClip couldn’t start its safe connection for it.')
  }
  // A Stop while the connection was being set up.
  if (signal?.aborted) {
    releaseProxy()
    throw new Error('Stopped.')
  }
  const window = new BrowserWindow({
    show: false,
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    paintWhenInitiallyHidden: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: ses, backgroundThrottling: false, spellcheck: false, disableDialogs: true }
  })
  const contents = window.webContents
  const contentsId = contents.id
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.setAudioMuted(true)
  // WebRTC's own connections never pass the request filter.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  // A page that hangs its renderer (a busy loop) would leave any step waiting forever: every step races this.
  const cutOff = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`The page took longer than ${TIMEOUT_MS / 1000} seconds.`)), TIMEOUT_MS)
    onAbort = () => reject(new Error('Stopped.'))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  cutOff.catch(() => {})
  const step = <T>(work: Promise<T>): Promise<T> => Promise.race([work, cutOff])
  try {
    await step(contents.loadURL(url))
    // Web fonts and late styles settle.
    await step(new Promise((resolve) => setTimeout(resolve, 1500)))
    const look = await step(contents.executeJavaScript(READ_LOOK)) as { title?: unknown; colours?: unknown; fonts?: unknown; height?: unknown }
    const screenshot = (await step(contents.capturePage())).toPNG()
    if (screenshot.length < 100) throw new Error('The page could not be pictured.')
    let fullPage: Buffer | null = null
    const height = typeof look.height === 'number' && Number.isFinite(look.height) ? Math.min(MAX_FULL_HEIGHT, Math.round(look.height)) : HEIGHT
    if (height > HEIGHT + 50) {
      window.setContentSize(WIDTH, height)
      await step(new Promise((resolve) => setTimeout(resolve, 800)))
      fullPage = (await step(contents.capturePage())).toPNG()
    }
    const colours = (Array.isArray(look.colours) ? look.colours : [])
      .filter((entry): entry is { hex: string; role: unknown } => !!entry && typeof entry === 'object' && typeof (entry as { hex?: unknown }).hex === 'string' && HEX.test((entry as { hex: string }).hex))
      .slice(0, 40)
      .map((entry) => ({ hex: entry.hex, share: null, role: typeof entry.role === 'string' ? entry.role.replace(/[^\w -]/g, '').slice(0, 60) : undefined }))
    const fonts = (Array.isArray(look.fonts) ? look.fonts : []).filter((name): name is string => typeof name === 'string' && FONT.test(name)).slice(0, 12)
    return {
      url: contents.getURL() || url,
      title: typeof look.title === 'string' && look.title.trim() ? look.title.trim().slice(0, 200) : null,
      screenshot,
      fullPage,
      colours,
      fonts
    }
  } catch (error) {
    logger.warn('longform.site_capture.failed', errorSummary(error))
    throw new Error(error instanceof Error && /seconds|pictured|public|^Stopped/.test(error.message) ? error.message : 'The page couldn’t be captured. It may block automated visits or need a login.')
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    hostsPerPage.delete(contentsId)
    if (!window.isDestroyed()) window.destroy()
    releaseProxy()
  }
}
