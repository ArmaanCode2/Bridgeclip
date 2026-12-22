import { ipcMain, session, WebContentsView, type BrowserWindow } from 'electron'
import { watch, type FSWatcher } from 'fs'
import { createServer } from 'net'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { CliRun } from '../assistant/cli-process'
import { logger, errorSummary } from '../logger'
import { longformWindow, sendToWindow } from './events'
import { chapterSource, outputTail, startHyperframes } from './hyperframes-cli'
import { checkedBox, checkedShape, checkedShot, checkedTargets, forgetPointing, rememberPointing } from './review-notes'
import { storageOf } from './runner'
import { findVideo, tryReadProject } from './videos'
import { formatOf } from './phases'
import type { ReviewBox, ReviewPlayerState, ReviewPointing, ReviewSession, ReviewShape } from '../../shared/longform-review'

/**
 * Director review's live player (docs/LONGFORM_NEXT_PLAN.md Phase 2). HyperFrames' own player
 * (`npx hyperframes play`) serves the chapter on a free local port, and a sandboxed view of its own,
 * placed over the Chapter view, shows it: no Node, its own session with every permission refused,
 * and no way to navigate away from the player. BridgeClip's window keeps refusing webviews and frames.
 * One review at a time; it stops when the view closes, the video is deleted or BridgeClip quits.
 */

const CHAPTER_ID = /^ch\d{2}$/
const PARTITION = 'longform-review'
const START_TIMEOUT_MS = 2 * 60 * 1000
const RELOAD_QUIET_MS = 1500
const OUTPUT_LIMIT = 8 * 1024
/** Files whose change shows in the player; everything under these folders is the CLI's or a render's. */
const WATCHED = /\.(html|js|css|json|png|jpe?g|webp|svg|gif|wav|mp3|m4a|woff2?|ttf|otf)$/i
const IGNORED = /^(\.hyperframes|node_modules|renders|\.work|tools)([\\/]|$)/
const PLAYER = "document.querySelector('hyperframes-player')"
const PLAYER_TIMEOUT_MS = 1500

interface Review {
  videoId: string
  chapter: string
  videoFolder: string
  folder: string
  origin: string
  server: CliRun
  view: WebContentsView
  /** The window the view sits in; a new window (after a close) never reuses this review. */
  window: BrowserWindow
  /** Removes the listeners this review put on its window. */
  detach: () => void
  watcher: FSWatcher | null
  reloadTimer: NodeJS.Timeout | null
  mode: ReviewShape | null
  closed: boolean
}

interface PendingOpen {
  gen: number
  videoId: string
  origin: string | null
  controller: AbortController
  server: CliRun | null
  view: WebContentsView | null
  window: BrowserWindow
  stopped: boolean
  viewClosed: boolean
}

let current: Review | null = null
let pending: PendingOpen | null = null
let openGen = 0
let closeGen = 0
let quitting = false
let chain: Promise<unknown> = Promise.resolve()

/** Opening and closing one after another, so two quick clicks never start two players. */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task, task)
  chain = next.catch(() => undefined)
  return next
}

function checkedChapter(raw: unknown): string {
  if (typeof raw !== 'string' || !CHAPTER_ID.test(raw)) throw new Error('Invalid chapter')
  return raw
}

function sessionView(review: Review): ReviewSession {
  return { videoId: review.videoId, chapter: review.chapter, url: `${review.origin}/` }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('No free port'))))
    })
  })
}

function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Waits until the player answers, or fails with what HyperFrames printed. */
async function waitForPlayer(origin: string, server: CliRun, output: () => string, signal: AbortSignal): Promise<void> {
  let exited = false
  void server.exited.then(() => { exited = true })
  const end = Date.now() + START_TIMEOUT_MS
  while (Date.now() < end) {
    if (signal.aborted) throw new Error('The review was closed while the player started.')
    if (exited) throw new Error(`HyperFrames’ player stopped before it was ready: ${outputTail(output()) || 'it printed nothing.'}`)
    try {
      const response = await fetch(`${origin}/`, { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) })
      await response.body?.cancel().catch(() => {})
      if (response.ok) return
    } catch { /* not listening yet */ }
    if (signal.aborted) throw new Error('The review was closed while the player started.')
    await waitOrAbort(500, signal)
  }
  throw new Error(`HyperFrames’ player didn’t start within 2 minutes. ${outputTail(output())}`.trim())
}

let sessionReady = false
const allowedOrigins = new Map<number, string>()

/**
 * The libraries chapters load from jsDelivr (docs/LONGFORM_3D_RECIPE.md), pinned to an exact version.
 * Blocking them leaves a chapter that never moves in Review.
 */
const CDN_SCRIPT = /^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:gsap|three)@\d+\.\d+\.\d+\/[A-Za-z0-9._+/-]+$/
/** Where a data: URL would become a page of its own instead of a part of the chapter. */
const PAGE_TYPES = new Set(['mainFrame', 'subFrame', 'object'])

/**
 * What the review player may load: its own origin, the chapter's pinned CDN scripts (as scripts only), and
 * data: and blob: parts of the page, which never reach the network. Anything else is refused.
 */
function isAllowedRequest(rawUrl: string, allowed: string | null, resourceType: string | undefined): boolean {
  if (!allowed) return false
  if (/^data:/i.test(rawUrl)) return resourceType !== undefined && !PAGE_TYPES.has(resourceType)
  if (/^blob:/i.test(rawUrl)) return rawUrl.toLowerCase().startsWith(`blob:${allowed.toLowerCase()}/`)
  try {
    const parsed = new URL(rawUrl)
    // The parsed form, so a path that climbs out of the package is judged by where it lands.
    if (resourceType === 'script' && CDN_SCRIPT.test(parsed.href)) return true
    const allowedUrl = new URL(allowed)
    return (parsed.protocol === 'http:' || parsed.protocol === 'ws:')
      && parsed.host === allowedUrl.host
      && !parsed.username
      && !parsed.password
  } catch {
    return false
  }
}

function reviewSession(): Electron.Session {
  const ses = session.fromPartition(PARTITION)
  if (!sessionReady) {
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    ses.on('will-download', (event) => event.preventDefault())
    ses.webRequest.onBeforeRequest((details, callback) => {
      const allowed = allowedOrigins.get(details.webContentsId ?? -1) ?? null
      callback({ cancel: !isAllowedRequest(details.url, allowed, details.resourceType) })
    })
    sessionReady = true
  }
  return ses
}

function createView(window: BrowserWindow, origin: string): WebContentsView {
  const view = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, '../preload/reviewPlayer.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      session: reviewSession(),
      backgroundThrottling: false,
      spellcheck: false
    }
  })
  const contents = view.webContents
  allowedOrigins.set(contents.id, origin)
  try {
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    const sameOrigin = (url: string): boolean => {
      try { return new URL(url).origin === origin } catch { return false }
    }
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event, url) => { if (!sameOrigin(url)) event.preventDefault() })
    contents.on('will-frame-navigate', (event) => { if (!sameOrigin(event.url)) event.preventDefault() })
    contents.on('will-redirect', (event, url) => { if (!sameOrigin(url)) event.preventDefault() })
    contents.on('will-attach-webview', (event) => event.preventDefault())
    contents.on('did-finish-load', () => {
      // A reload runs the drawing layer's script again: give it back the pointing mode.
      if (current?.view === view && current.mode) contents.send('review-player:mode', current.mode)
    })
    view.setBackgroundColor('#000000')
    view.setVisible(false)
    window.contentView.addChildView(view)
  } catch (error) {
    allowedOrigins.delete(contents.id)
    try { contents.close() } catch { /* Already closed or destroyed. */ }
    throw error
  }
  return view
}

function startWatcher(review: Review): FSWatcher | null {
  try {
    const watcher = watch(review.folder, { recursive: true }, (_event, name) => {
      const file = typeof name === 'string' ? name : ''
      if (!file || IGNORED.test(file) || !WATCHED.test(file)) return
      scheduleReload()
    })
    // The chapter's folder renamed or removed: no more automatic reloads; Reload still works.
    watcher.on('error', (error) => {
      logger.warn('longform.review.watch_failed', errorSummary(error))
      watcher.close()
      if (review.watcher === watcher) review.watcher = null
    })
    return watcher
  } catch {
    return null
  }
}

/**
 * The review ends with its window: closed, reloaded (the page's own cleanup never runs then), or its
 * page crashed. Otherwise the player would keep running, painted over whatever comes next.
 */
function watchWindow(window: BrowserWindow, review: () => Review | null): () => void {
  const end = (): void => { if (review() && current === review()) stopReview() }
  const navigated = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (details.isMainFrame && !details.isSameDocument) end()
  }
  window.once('closed', end)
  window.webContents.on('did-start-navigation', navigated)
  window.webContents.on('render-process-gone', end)
  return () => {
    window.removeListener('closed', end)
    if (window.isDestroyed()) return
    window.webContents.removeListener('did-start-navigation', navigated)
    window.webContents.removeListener('render-process-gone', end)
  }
}

function scheduleReload(): void {
  const review = current
  if (!review) return
  if (review.reloadTimer) clearTimeout(review.reloadTimer)
  review.reloadTimer = setTimeout(() => {
    review.reloadTimer = null
    void reloadReview().catch((error) => logger.warn('longform.review.reload_failed', errorSummary(error)))
  }, RELOAD_QUIET_MS)
}

function closePendingView(entry: PendingOpen): void {
  if (!entry.view || entry.viewClosed) return
  entry.viewClosed = true
  allowedOrigins.delete(entry.view.webContents.id)
  try { if (!entry.window.isDestroyed()) entry.window.contentView.removeChildView(entry.view) } catch { /* closing */ }
  try { entry.view.webContents.close() } catch { /* closed */ }
}

function abortPending(entry: PendingOpen | null): void {
  if (!entry) return
  entry.origin = null
  if (!entry.controller.signal.aborted) entry.controller.abort()
  closePendingView(entry)
  if (entry.server && !entry.stopped) {
    entry.stopped = true
    entry.server.stop()
  }
}

/** Starts HyperFrames' player for the chapter and the view that shows it; a review open for another chapter closes first. */
export function openReview(id: unknown, rawChapter: unknown): Promise<ReviewSession> {
  if (quitting) return Promise.reject(new Error('BridgeClip is quitting.'))
  const video = findVideo(id)
  const chapter = checkedChapter(rawChapter)
  const queuedAt = closeGen
  return serial(async () => {
    if (quitting) throw new Error('BridgeClip is quitting.')
    if (closeGen !== queuedAt) throw new Error('The review was closed while the player started.')
    const freshVideo = findVideo(video.id)
    const window = longformWindow()
    if (!window || window.isDestroyed()) throw new Error('BridgeClip’s window is not open.')
    if (current && current.videoId === freshVideo.id && current.chapter === chapter && !current.closed && current.window === window) return sessionView(current)
    stopReview()
    const folder = chapterSource(freshVideo.folder, chapter)
    if (!folder) throw new Error(`This chapter has no HyperFrames project yet (video/${chapter}/index.html). Run the chapter first.`)
    const entry: PendingOpen = { gen: ++openGen, videoId: freshVideo.id, origin: null, controller: new AbortController(), server: null, view: null, window, stopped: false, viewClosed: false }
    pending = entry
    const cancelIfWindowGone = (): void => abortPending(entry)
    const onStartNav = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
      if (details.isMainFrame && !details.isSameDocument) cancelIfWindowGone()
    }
    window.once('closed', cancelIfWindowGone)
    window.webContents.on('did-start-navigation', onStartNav)
    window.webContents.on('render-process-gone', cancelIfWindowGone)
    const detachPending = (): void => {
      window.removeListener('closed', cancelIfWindowGone)
      if (!window.isDestroyed()) {
        window.webContents.removeListener('did-start-navigation', onStartNav)
        window.webContents.removeListener('render-process-gone', cancelIfWindowGone)
      }
    }
    const checkActive = (): void => {
      if (quitting) throw new Error('BridgeClip is quitting.')
      if (entry.controller.signal.aborted || openGen !== entry.gen || closeGen !== queuedAt) {
        throw new Error('The review was closed while the player started.')
      }
      if (window.isDestroyed()) throw new Error('BridgeClip’s window closed while the player started.')
    }
    let server: CliRun | null = null
    let view: WebContentsView | null = null
    let detachView: (() => void) | null = null
    let committed = false
    try {
      const port = await freePort()
      checkActive()
      findVideo(freshVideo.id)
      let output = ''
      server = startHyperframes({ videoFolder: freshVideo.folder, storageFolder: storageOf(freshVideo), chapter, args: ['play', '--no-open', '--port', String(port)] })
      entry.server = server
      const collect = (chunk: Buffer): void => { output = (output + chunk.toString('utf8')).slice(-OUTPUT_LIMIT) }
      server.child.stdout?.on('data', collect)
      server.child.stderr?.on('data', collect)
      const origin = `http://127.0.0.1:${port}`
      entry.origin = origin
      await waitForPlayer(origin, server, () => output, entry.controller.signal)
      checkActive()
      view = createView(window, origin)
      entry.view = view
      await view.webContents.loadURL(`${origin}/`)
      checkActive()
      let review: Review | null = null
      detachView = watchWindow(window, () => review)
      review = { videoId: freshVideo.id, chapter, videoFolder: freshVideo.folder, folder, origin, server, view, window, detach: detachView, watcher: null, reloadTimer: null, mode: null, closed: false }
      const target = review
      current = target
      committed = true
      target.watcher = startWatcher(target)
      void server.exited.then(() => {
        if (current === target && !target.closed) {
          stopReview()
          sendToWindow('longform:reviewEvent', { type: 'closed', reason: `HyperFrames’ player stopped. ${outputTail(output, 3)}`.trim() })
        }
      })
      return sessionView(target)
    } catch (error) {
      if (!committed) {
        detachView?.()
        closePendingView(entry)
        if (server && !entry.stopped) {
          entry.stopped = true
          server.stop()
        }
      }
      const cancelled = quitting || entry.controller.signal.aborted || closeGen !== queuedAt || window.isDestroyed()
      if (view && !cancelled && error instanceof Error) throw new Error(`The player page didn’t load: ${error.message}`)
      throw error
    } finally {
      detachPending()
      if (pending === entry) pending = null
    }
  })
}

/** Closes the view and stops the player. Safe to call when nothing is open. */
function stopReview(): void {
  const review = current
  if (!review) return
  current = null
  review.closed = true
  forgetPointing()
  review.detach()
  review.watcher?.close()
  allowedOrigins.delete(review.view.webContents.id)
  if (review.reloadTimer) clearTimeout(review.reloadTimer)
  try { if (!review.window.isDestroyed()) review.window.contentView.removeChildView(review.view) } catch { /* the window is closing */ }
  try { review.view.webContents.close() } catch { /* already closed */ }
  review.server.stop()
}

export function closeReview(): Promise<void> {
  const myClose = ++closeGen
  abortPending(pending)
  return serial(async () => {
    if (closeGen === myClose) stopReview()
  })
}

/** After a delete: a review of that video stops. */
export function forgetReviewVideo(videoId: string): void {
  if (pending?.videoId === videoId) abortPending(pending)
  if (current?.videoId === videoId) stopReview()
}

export function stopReviewForQuit(): void {
  quitting = true
  abortPending(pending)
  stopReview()
}

/** A run changed the chapter's files: an open review of it reloads. */
export function reviewChanged(videoId: string, chapter: string): void {
  if (current?.videoId === videoId && current.chapter === chapter) scheduleReload()
}

/** Where the Chapter view keeps room for the player, in its CSS pixels; null hides the view (a dialog is open, or it scrolled away). */
export function setReviewBounds(raw: unknown): void {
  const review = current
  const window = review?.window
  if (!review || !window || window.isDestroyed()) return
  if (raw === null) {
    review.view.setVisible(false)
    return
  }
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
  const number = (key: string): number | null => (typeof value?.[key] === 'number' && Number.isFinite(value[key]) ? value[key] as number : null)
  const x = number('x')
  const y = number('y')
  const width = number('width')
  const height = number('height')
  if (x === null || y === null || width === null || height === null) throw new Error('Invalid bounds')
  const zoom = window.webContents.getZoomFactor()
  const [maxWidth, maxHeight] = window.getContentSize()
  const left = Math.min(Math.max(0, Math.round(x * zoom)), maxWidth)
  const top = Math.min(Math.max(0, Math.round(y * zoom)), maxHeight)
  const bounds = { x: left, y: top, width: Math.min(Math.max(0, Math.round(width * zoom)), maxWidth - left), height: Math.min(Math.max(0, Math.round(height * zoom)), maxHeight - top) }
  if (bounds.width < 16 || bounds.height < 16) {
    review.view.setVisible(false)
    return
  }
  review.view.setBounds(bounds)
  review.view.setVisible(true)
}

/** Runs a fixed snippet in the player page; null when it fails or takes over 1.5 seconds (a page stuck or reloading). */
async function inPlayer<T>(review: Review, code: string): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      review.view.webContents.executeJavaScript(code) as Promise<T>,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PLAYER_TIMEOUT_MS) })
    ])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function reviewState(): Promise<ReviewPlayerState | null> {
  const review = current
  if (!review) return null
  const raw = await inPlayer<Record<string, unknown>>(review, `(() => { const p = ${PLAYER}; return p ? { time: Number(p.currentTime), duration: Number(p.duration), paused: !!p.paused, ready: !!p.ready } : null })()`)
  if (!raw) return null
  const seconds = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
  return { time: seconds(raw.time), duration: seconds(raw.duration), paused: raw.paused === true, ready: raw.ready === true }
}

/** Pauses at a time in seconds (a note's moment). */
export async function seekReview(raw: unknown): Promise<void> {
  const review = current
  if (!review) throw new Error('The review is not open.')
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 36000) throw new Error('Invalid time')
  await inPlayer(review, `(() => { const p = ${PLAYER}; if (!p) return false; p.pause(); p.seek(${raw.toFixed(3)}); return true })()`)
}

/** Loads the chapter again, back at the same moment. */
export async function reloadReview(): Promise<void> {
  const review = current
  if (!review) return
  const before = await reviewState()
  const contents = review.view.webContents
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 20_000)
    contents.once('did-finish-load', () => { clearTimeout(timer); resolve() })
    contents.reload()
  })
  if (current !== review) return
  if (before && before.time > 0) {
    for (let waited = 0; waited < 15_000; waited += 250) {
      if ((await reviewState())?.ready) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    await seekReview(before.time).catch(() => {})
  }
  sendToWindow('longform:reviewEvent', { type: 'reloaded' })
}

// ---- Pointing -------------------------------------------------------------------------------------------

/** Turns the drawing layer on (box, circle or a click) or off. */
export function setPointMode(raw: unknown): void {
  const review = current
  if (!review) throw new Error('The review is not open.')
  review.mode = raw === null ? null : checkedShape(raw)
  review.view.webContents.send('review-player:mode', review.mode)
  // Keys go to the player only while pointing; afterwards typing belongs to BridgeClip's own page.
  if (review.mode) review.view.webContents.focus()
  else if (!review.window.isDestroyed()) review.window.webContents.focus()
}

/** Removes the drawn mark from the player (after a note is saved or the pointing dropped). */
export function clearPointMark(): void {
  current?.view.webContents.send('review-player:clear')
}

/**
 * Runs in the chapter's own page (the player's same-origin frame). For each point of a grid inside the
 * drawn shape, the nearest element with an id in a shot; the ones hit most and smallest come first, and
 * full-frame layers only when nothing smaller was hit. Invisible elements (opacity 0) are skipped.
 */
const HIT_TEST = `(area) => {
  const points = []
  if (area.shape === 'point' || area.w < 4 || area.h < 4) points.push([area.x + area.w / 2, area.y + area.h / 2])
  else {
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
      const px = area.x + area.w * (i + 0.5) / 5
      const py = area.y + area.h * (j + 0.5) / 5
      if (area.shape === 'circle') {
        const dx = (px - (area.x + area.w / 2)) / (area.w / 2)
        const dy = (py - (area.y + area.h / 2)) / (area.h / 2)
        if (dx * dx + dy * dy > 1) continue
      }
      points.push([px, py])
    }
  }
  const visible = (node) => {
    for (let at = node; at && at !== document.body; at = at.parentElement) {
      if (Number(getComputedStyle(at).opacity) < 0.05) return false
    }
    return true
  }
  const hits = new Map()
  let shot = null
  for (const [px, py] of points) {
    const seen = new Set()
    for (const element of document.elementsFromPoint(px, py)) {
      const host = element.closest('[data-composition-src]')
      if (!host) continue
      if (!shot) shot = host.getAttribute('data-composition-src')
      let node = element
      while (node && node !== host && !node.id) node = node.parentElement
      if (!node || node === host || seen.has(node) || !visible(node)) continue
      seen.add(node)
      const entry = hits.get(node) || { node, host, count: 0 }
      entry.count += 1
      hits.set(node, entry)
    }
  }
  const frame = 1920 * 1080
  const list = [...hits.values()].map(({ node, host, count }) => {
    const r = node.getBoundingClientRect()
    return {
      id: node.id, tag: node.tagName.toLowerCase(), classes: [...node.classList].slice(0, 4),
      text: (node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      box: { x: r.left, y: r.top, w: r.width, h: r.height },
      shot: host.getAttribute('data-composition-src'), count, area: r.width * r.height
    }
  })
  const small = list.filter((target) => target.area < frame * 0.6)
  return { shot, targets: (small.length ? small : list).sort((a, b) => b.count - a.count || a.area - b.area).slice(0, 8) }
}`

type Rect = { left: number; top: number; width: number; height: number }
type Drawn = { x: number; y: number; w: number; h: number }

/** A 16:9 chapter: the drawn shape in composition pixels, with the iframe's own x and y scales (as before shorts). */
export function wideBox(drawn: Drawn, frame: Rect, cw: number, ch: number): Drawn {
  const sx = cw / frame.width
  const sy = ch / frame.height
  return { x: (drawn.x - frame.left) * sx, y: (drawn.y - frame.top) * sy, w: drawn.w * sx, h: drawn.h * sy }
}

/**
 * A tall (vertical short) chapter: one scale, with the picture centred in the iframe's rectangle, so it
 * is right whether the player sizes the iframe to the picture or letterboxes the picture inside it.
 */
export function tallBox(drawn: Drawn, frame: Rect, cw: number, ch: number): Drawn {
  const scale = Math.min(frame.width / cw, frame.height / ch)
  const left = frame.left + (frame.width - cw * scale) / 2
  const top = frame.top + (frame.height - ch * scale) / 2
  return { x: (drawn.x - left) / scale, y: (drawn.y - top) / scale, w: drawn.w / scale, h: drawn.h / scale }
}

/** The drawn shape in composition pixels: a tall picture (a short) with tallBox, any other with wideBox, as before shorts. */
export function frameBox(drawn: Drawn, frame: Rect, cw: number, ch: number): Drawn {
  return cw < ch ? tallBox(drawn, frame, cw, ch) : wideBox(drawn, frame, cw, ch)
}

/** The drawing layer reports a finished shape, in the player page's CSS pixels. */
async function pointAt(review: Review, raw: unknown): Promise<void> {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const shape = checkedShape(value.shape)
  const number = (key: string): number => {
    const n = value[key]
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 20000) throw new Error('Invalid shape')
    return n
  }
  const drawn = { x: number('x'), y: number('y'), w: number('w'), h: number('h') }
  const frame = await inPlayer<Record<string, number>>(review, `(() => {
    const p = ${PLAYER}
    const f = p && p.shadowRoot && p.shadowRoot.querySelector('iframe')
    const r = f && f.getBoundingClientRect()
    return r && r.width > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height, cw: Number(p.compositionWidth) || 1920, ch: Number(p.compositionHeight) || 1080, time: Number(p.currentTime) || 0 } : null
  })()`)
  // Numbers from the page are checked like any input: it runs the chapter's own scripts.
  const finiteIn = (value: unknown, min: number, max: number): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null)
  const left = finiteIn(frame?.left, -20000, 20000)
  const top = finiteIn(frame?.top, -20000, 20000)
  const width = finiteIn(frame?.width, 1, 20000)
  const height = finiteIn(frame?.height, 1, 20000)
  // When the player doesn't say the picture's size, it is the video's own frame: 1080×1920 for a short, 1920×1080 otherwise.
  const vertical = formatOf(tryReadProject(review.videoFolder)) === 'vertical'
  const cw = finiteIn(frame?.cw, 16, 8000) ?? (vertical ? 1080 : 1920)
  const ch = finiteIn(frame?.ch, 16, 8000) ?? (vertical ? 1920 : 1080)
  if (left === null || top === null || width === null || height === null) throw new Error('The player isn’t showing the chapter yet.')
  const time = finiteIn(frame?.time, 0, 36000) ?? 0
  const box: ReviewBox | null = checkedBox(frameBox(drawn, { left, top, width, height }, cw, ch))
  if (!box) throw new Error('That spot is outside the chapter’s picture.')
  const composition = review.view.webContents.mainFrame.framesInSubtree.find((candidate) => {
    try { return candidate.origin === review.origin && new URL(candidate.url).pathname.endsWith('/composition/index.html') } catch { return false }
  })
  type Found = { shot?: unknown; targets?: unknown } | null
  let found: Found = null
  if (composition) {
    try {
      found = await composition.executeJavaScript(`(${HIT_TEST})(${JSON.stringify({ ...box, shape })})`) as Found
    } catch (error) {
      logger.warn('longform.review.hit_test_failed', errorSummary(error))
    }
  }
  const targets = checkedTargets(found?.targets)
  // The area as drawn, a little larger so its edge shows; a click gets a 16:9 box around it.
  const pad = 12
  const area = shape === 'point' || drawn.w < 8 || drawn.h < 8
    ? { x: drawn.x - 120, y: drawn.y - 68, width: 240, height: 136 }
    : { x: drawn.x - pad, y: drawn.y - pad, width: drawn.w + pad * 2, height: drawn.h + pad * 2 }
  let crop: Buffer | null = null
  try {
    const image = await review.view.webContents.capturePage({ x: Math.max(0, Math.round(area.x)), y: Math.max(0, Math.round(area.y)), width: Math.max(1, Math.round(area.width)), height: Math.max(1, Math.round(area.height)) })
    const sized = image.getSize().width > 640 ? image.resize({ width: 640 }) : image
    crop = image.isEmpty() ? null : sized.toPNG()
  } catch (error) {
    logger.warn('longform.review.capture_failed', errorSummary(error))
  }
  if (current !== review) return
  if (!review.window.isDestroyed()) review.window.webContents.focus()
  const pointing: Omit<ReviewPointing, 'crop'> = {
    pointingId: randomUUID(),
    time: Math.round(time * 1000) / 1000,
    shot: targets[0]?.shot ?? checkedShot(found?.shot),
    shape,
    box,
    targets
  }
  rememberPointing({ videoId: review.videoId, chapter: review.chapter, pointing, crop })
  sendToWindow('longform:reviewPointed', { ...pointing, crop: crop ? `data:image/png;base64,${crop.toString('base64')}` : null } satisfies ReviewPointing)
}

let registered = false

/** The drawing layer's one message. Only the open review's own view, from its top frame, is heard. */
export function registerReviewPlayer(): void {
  if (registered) return
  registered = true
  ipcMain.on('review-player:shape', (event, raw) => {
    const review = current
    if (!review || event.sender !== review.view.webContents || event.senderFrame !== review.view.webContents.mainFrame) return
    void pointAt(review, raw).catch((error) => {
      sendToWindow('longform:reviewEvent', { type: 'pointFailed', reason: error instanceof Error ? error.message : 'The pointing failed.' })
    })
  })
}
