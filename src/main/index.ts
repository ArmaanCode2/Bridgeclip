import { awaitEditorSaveBeforeClose, stopEditorsForQuit } from './clip-editor'
import { clearUnsavedWork, unsavedCloseMessage, unsavedWork, type UnsavedKind } from './unsaved-work'
import { app, BrowserWindow, dialog, nativeTheme, shell, protocol } from 'electron'
import { extname, join } from 'path'
import { mkdirSync } from 'fs'
import { Readable } from 'stream'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { createMenu } from './menu'
import { registerIpcHandlers } from './ipc-handlers'
import { initAutoUpdater, installingUpdate } from './auto-updater'
import { restartBlocker, restartStops, runningWork, type RunningWork } from './restart-checks'
import { logger, getLogFilePath, errorSummary } from './logger'
import { pruneUsageLog } from './gemini-limits'
import { authorizeMedia, isAudioPath, isLongformAuthorized, isTrustedExternalUrl, openAuthorizedAudio, openAuthorizedMedia } from './security'
import { loadSettings } from './settings-store'
import { cleanStaleWorkspaces, stopAllJobsForQuit } from './pipeline-runner'
import { cancelQueuedJobsForQuit } from './job-manager'
import { cancelZernioConnect } from './zernio/service'
import { cancelWhisperSetup, stopLocalTranscriptions } from './whisper-setup'
import { isAutomationMedia, startAutomationScheduler } from './automations'
import { sweepDeletedClips, sweepDeletingRuns } from './library-management'
import { registerAssistant, type AssistantRuntime } from './assistant/ipc'
import { callOffQuitAfterAgy, guardQuit, quittingAfterAgy, startLongformRunner, stopLongformForQuit } from './longform/runner'
import { reapLeftoverCliRuns } from './cli-reaper'
import { setCliLedgerPath } from './assistant/cli-ledger'
import { stopAllCliRuns } from './assistant/cli-process'
import { closeReview } from './longform/review-preview'
import { agyRunActive, holdAgyGateForQuit } from './longform/agy-gate'
import { guardWorkQuit, keepQuitAnswer, workHoldsQuit } from './quit-work'
import { offerReloadAfterCrash } from './window-recovery'

// Catch crashes anywhere in the main process so we get a log line instead
// of a silent exit. Without these, an unhandled rejection in an IPC handler
// would disappear into the void in a packaged build.
process.on('uncaughtException', (err) => {
  logger.error('main.uncaughtException', errorSummary(err))
})
process.on('unhandledRejection', (reason) => {
  logger.error('main.unhandledRejection', errorSummary(reason))
})

let mainWindow: BrowserWindow | null = null
let assistant: AssistantRuntime | null = null
/** Stops the automation scheduler; set once the app is ready. */
let stopAutomations: (() => void) | null = null

/**
 * Scheduled posting and a sign-in waiting for its browser redirect (which holds a loopback port) stop
 * only once the quit is certain. Not on any before-quit: the unsaved-edits prompt can still cancel the
 * quit, and nothing would start them again (BUG-051).
 */
function stopForCertainQuit(): void {
  stopAutomations?.()
  cancelZernioConnect()
}

// Development-only: isolated settings (and single-instance lock) for
// end-to-end tests, so a test run never touches the developer's real app.
if (!app.isPackaged && process.env.BRIDGECLIP_USER_DATA_DIR) {
  const isolated = process.env.BRIDGECLIP_USER_DATA_DIR
  app.setPath('userData', isolated)
  // Settings migrate (and then delete) pre-rename files found under appData
  // and home, and logs default to the real app's file: point all of those
  // inside the isolated folder too.
  for (const name of ['appData', 'home'] as const) {
    const dir = join(isolated, `isolated-${name}`)
    mkdirSync(dir, { recursive: true })
    app.setPath(name, dir)
  }
  app.setAppLogsPath(join(isolated, 'logs'))
}

// Development-only: scripted end-to-end runs keep the window hidden and out
// of the Dock, so a test run never takes over the developer's screen.
const hiddenForTests = !app.isPackaged && process.env.BRIDGECLIP_E2E === '1'
if (hiddenForTests) {
  // Nor may it open the developer's real browser from any link.
  shell.openExternal = async (url: string): Promise<void> => {
    let host = 'invalid'
    try { host = new URL(url).hostname } catch { /* logged as invalid */ }
    logger.info('e2e.openExternal.blocked', { host })
  }
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) { reopenWindow(); return }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

// Packaged builds take their icon from the .app / .exe. Dev runs the stock
// Electron binary, so without this the dock and taskbar show the Electron atom.
const devIcon = join(__dirname, '../../build/icon.png')

function refreshDevDockIcon(): void {
  if (is.dev && !hiddenForTests) app.dock?.setIcon(devIcon)
}

/** The start-up is done, and the quit isn't certain yet: only then may a window be opened again. */
let windowMayReopen = false

/**
 * BridgeClip was started again, or its Dock icon clicked, while it runs without a window: it waits for an
 * agy run to end and then quits, or it asks about quitting (BUG-237). Opening it means it is wanted, so a
 * quit that waits for the run is called off.
 */
function reopenWindow(): void {
  if (!windowMayReopen || mainWindow) return
  closeIntent = null
  callOffQuitAfterAgy()
  createWindow()
}

// What a close blocked by unsaved editor changes should resume after saving.
let closeIntent: 'quit' | 'close' | null = null
// Long-form holds a quit while an agy run is going (the person chooses to wait for it or end it), and other running work
// holds it until the person says it may be stopped (BUG-006, BUG-236; never in scripted test runs). The
// quit handlers below do nothing until that quit really goes ahead.
const workGoingOn = (): RunningWork[] => runningWork(assistant?.replying() ?? 0)
  // Who chose "Quit when this agy run finishes" was told there that other Long-form steps stop.
  .filter((work) => work.kind !== 'longform' || !quittingAfterAgy())
const quitHeld = (): boolean => agyRunActive() || (!hiddenForTests && !installingUpdate() && workHoldsQuit(workGoingOn()))
app.on('before-quit', () => {
  if (quitHeld()) return
  closeIntent = 'quit'
  holdAgyGateForQuit()
})

function unsavedEditsChoice(window: BrowserWindow, kinds: readonly UnsavedKind[]): 'save' | 'discard' | 'cancel' {
  if (hiddenForTests) {
    // A native dialog would hang scripted runs; tests pick the answer.
    const choice = process.env.BRIDGECLIP_E2E_UNLOAD_CHOICE
    return choice === 'save' || choice === 'cancel' ? choice : 'discard'
  }
  const response = dialog.showMessageBoxSync(window, {
    type: 'warning', buttons: ['Save', 'Discard', 'Cancel'], defaultId: 0, cancelId: 2, noLink: true,
    ...unsavedCloseMessage(kinds)
  })
  return (['save', 'discard', 'cancel'] as const)[response] ?? 'cancel'
}

function createWindow(): void {
  // The UI is dark-only; keep the vibrancy material and native menus dark too.
  nativeTheme.themeSource = 'dark'
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    // Small enough for split screen and 13" laptops; below 1024px wide the
    // renderer collapses the sidebar to an icon rail.
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'BridgeClip',
    icon: is.dev ? devIcon : undefined,
    // macOS-only window chrome: 'hiddenInset' and trafficLightPosition are
    // ignored on other platforms, so only pass them on darwin.
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          // Vertically centred in the renderer's 40px title-bar strip, inside the
          // sidebar (72px icon rail or 200px full width).
          trafficLightPosition: { x: 16, y: 12 }
        }
      : {}),
    // macOS: a native vibrancy material under the renderer's translucent
    // backdrop (html.vibrant in globals.css). Elsewhere, a solid base.
    ...(process.platform === 'darwin'
      ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const, backgroundColor: '#00000000' }
      : { backgroundColor: '#07080c' }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    if (!hiddenForTests) {
      mainWindow?.show()
      refreshDevDockIcon()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // The renderer blocks unload while clip edits, script changes or typed Settings text are unsaved. Without this
  // handler Electron silently cancels the close (and a quit), so ask what to do.
  const window = mainWindow
  window.on('close', () => { if (closeIntent !== 'quit') closeIntent = 'close' })
  // A scripted run can't answer a native dialog, so there the window is simply loaded again.
  offerReloadAfterCrash(window, () => !windowMayReopen || closeIntent === 'quit', hiddenForTests ? async () => 'reload' : undefined)
  // A reload starts the renderer over, with nothing unsaved reported yet.
  window.webContents.on('did-start-loading', clearUnsavedWork)
  window.webContents.on('will-prevent-unload', (event) => {
    const intent = closeIntent ?? 'reload'
    closeIntent = null
    const kinds = unsavedWork()
    const choice = unsavedEditsChoice(window, kinds)
    // The logger keeps plain strings only, so the kinds are joined.
    logger.info('editor.unsavedClose', { intent, choice, unsaved: kinds.join('+') || 'unreported' })
    if (choice === 'discard') { event.preventDefault(); return }
    if (choice === 'save') {
      // The question about running work was answered before this one, perhaps a while ago.
      const sameAnswer = intent === 'quit' ? keepQuitAnswer() : null
      awaitEditorSaveBeforeClose(() => {
        if (window.isDestroyed()) return
        sameAnswer?.()
        if (intent === 'quit') app.quit()
        else if (intent === 'close') window.close()
        else window.webContents.reload()
      })
      window.webContents.send('editor:saveBeforeClose')
    }
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isTrustedExternalUrl(details.url)) void shell.openExternal(details.url).catch(() => {})
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault())
  mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  mainWindow.webContents.session.setPermissionCheckHandler(() => false)

  createMenu(mainWindow)

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

protocol.registerSchemesAsPrivileged([
  // Chromium needs standard URL semantics to resume and seek media range requests.
  { scheme: 'local-file', privileges: { standard: true, stream: true, supportFetchAPI: true } }
])

app.whenReady().then(() => {
  // A second launch only hands over to the copy already running (see the lock above). If Electron
  // still emits ready after that quit, this start-up would sweep the running copy's job work
  // folders and voice-lab draft and rewrite its Long-form state (BUG-001).
  if (!gotTheLock) { app.quit(); return }
  cleanStaleWorkspaces()
  electronApp.setAppUserModelId('com.bridgemind.bridgeclip')
  if (hiddenForTests) app.dock?.hide()

  // Boot-time diagnostic dump. This is the first thing in the log file and
  // gives any future failure a full environment snapshot to reference.
  logger.info('app.boot', {
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userData: app.getPath('userData'),
    logs: app.getPath('logs'),
    logFile: getLogFilePath(),
    execPath: process.execPath
  })

  protocol.handle('local-file', async (request) => {
    let media: Awaited<ReturnType<typeof openAuthorizedMedia>> | undefined
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
      const url = new URL(request.url)
      // Long-form pictures may carry ?v=<number> so a changed file shows again; nothing else may have a query.
      const versioned = /^\?v=\d{1,16}$/.test(url.search)
      if (url.host !== 'media' || url.username || url.password || (url.search && !versioned) || url.hash) {
        return new Response('Media unavailable', { status: 403 })
      }
      const filePath = decodeURIComponent(url.pathname.slice(1))
      if (versioned && !isLongformAuthorized(filePath)) return new Response('Media unavailable', { status: 403 })
      if (isAutomationMedia(filePath)) authorizeMedia(filePath)
      // Long-form audio and images have their own check; Clips' video and images are served exactly as before.
      media = isAudioPath(filePath) || isLongformAuthorized(filePath)
        ? await openAuthorizedAudio(filePath)
        : await openAuthorizedMedia(filePath, loadSettings().outputDirectory)
      const mimeType: Record<string, string> = {
        '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
        '.avi': 'video/x-msvideo', '.mov': 'video/quicktime', '.flv': 'video/x-flv',
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
        '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac'
      }
      const headers = new Headers({
        'Content-Type': mimeType[extname(media.canonical).toLowerCase()] ?? 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      })
      let start = 0
      let end = media.size - 1
      let status = 200
      const range = request.headers.get('range')
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range)
        if (!match || (!match[1] && !match[2])) {
          await media.handle.close()
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${media.size}` } })
        }
        if (match[1]) {
          start = Number(match[1])
          end = match[2] ? Number(match[2]) : end
        } else {
          start = Math.max(0, media.size - Number(match[2]))
        }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= media.size) {
          await media.handle.close()
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${media.size}` } })
        }
        end = Math.min(end, media.size - 1)
        headers.set('Content-Range', `bytes ${start}-${end}/${media.size}`)
        status = 206
      }
      headers.set('Content-Length', String(Math.max(0, end - start + 1)))
      if (request.method === 'HEAD' || media.size === 0) {
        await media.handle.close()
        return new Response(null, { status, headers })
      }
      const stream = media.handle.createReadStream({ start, end, autoClose: true })
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers })
    } catch {
      await media?.handle.close().catch(() => {})
      return new Response('Media unavailable', { status: 403 })
    }
  })

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // Every CLI process started from here on is recorded, so a crash's leftovers can be found (BUG-091).
  // The record is extra safety: it never stops start-up.
  try {
    setCliLedgerPath(join(app.getPath('userData'), 'cli-runs.json'))
  } catch (error) {
    logger.warn('cli.ledger.unavailable', errorSummary(error))
  }
  // Before any job: the Gemini usage file keeps only the last three days, so each request reads little.
  pruneUsageLog()
  registerIpcHandlers(() => mainWindow)
  assistant = registerAssistant(() => mainWindow)
  stopAutomations = startAutomationScheduler()
  void sweepDeletingRuns()
  void sweepDeletedClips()
  createWindow()
  windowMayReopen = true
  // Restart to update is refused during an agy run and names other work it would stop (BUG-050).
  initAutoUpdater(() => mainWindow, { blocker: restartBlocker, stops: () => restartStops(assistant?.replying() ?? 0) })
  // The quit guards come before Long-form starts, so a start-up failure can't leave quitting unguarded (BUG-088).
  // With an agy run going, quitting asks first: wait for it, end it, or stay open (BUG-026).
  // Staying open also forgets the close that asked: a later reload must not close the window (BUG-237).
  app.on('before-quit', (event) => guardQuit(event, () => { closeIntent = null; if (!mainWindow) createWindow() }))
  // Clip jobs, exports, uploads and the like are stopped by a quit, so it asks first. An agy run asks on its own
  // first; its quit, once the run ends, comes back here.
  app.on('before-quit', (event) => {
    if (!agyRunActive() && !hiddenForTests && !installingUpdate()) guardWorkQuit(event, workGoingOn(), mainWindow, () => { closeIntent = null; callOffQuitAfterAgy(); if (!mainWindow) createWindow() })
  })
  // CLI processes a crash left running are ended first (BUG-091). Then Long-form recovers what a quit cut
  // short, re-arms waits for limits and starts queued phases. It tries again by itself if it can't;
  // nothing it throws may stop the rest of start-up.
  try {
    startLongformRunner(() => mainWindow, reapLeftoverCliRuns().catch((error: unknown) => logger.warn('cli.reap.failed', errorSummary(error))))
  } catch (error) {
    logger.error('longform.runner.start_failed', errorSummary(error))
  }

  app.on('activate', () => {
    // Local runs share Electron's bundle identity. Restore our artwork when
    // returning to the app as well as after the initial window appears.
    refreshDevDockIcon()
    if (BrowserWindow.getAllWindows().length === 0) reopenWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Stop work only once the quit is certain: an unsaved-edits prompt can still cancel it.
app.on('will-quit', () => {
  windowMayReopen = false
  stopForCertainQuit()
  void assistant?.shutdown()
  stopEditorsForQuit()
  cancelQueuedJobsForQuit()
  stopAllJobsForQuit()
  // A model download, GPU library install or Whisper run for captions would otherwise outlive the app.
  cancelWhisperSetup()
  stopLocalTranscriptions()
  // Long-form's Claude and voice tasks stop; they show Interrupted on the next start.
  stopLongformForQuit()
  // Whatever is still running of those, and of the assistant's runs above, must be gone before BridgeClip is.
  stopAllCliRuns()
})
// Restart to update: the installer closes BridgeClip about a second after it starts, often before
// will-quit, and no prompt can keep it open, so this quit is already certain (BUG-051).
// Review's player would outlive it. Closed, not stopped for good: after an install that failed, a later quit comes
// here too and can still be cancelled.
app.on('before-quit', () => {
  if (!installingUpdate()) return
  stopForCertainQuit()
  void closeReview()
})
