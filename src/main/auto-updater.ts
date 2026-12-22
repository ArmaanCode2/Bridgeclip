import { app, dialog, ipcMain, powerMonitor, shell, type BrowserWindow, type MessageBoxSyncOptions } from 'electron'
import { execFile } from 'child_process'
import { posix, win32 } from 'path'
import { autoUpdater } from 'electron-updater'
import { is } from '@electron-toolkit/utils'
import { REPO_URL } from '../shared/brand'
import {
  UPDATE_CHECK_DELAY_MS, UPDATE_CHECK_INTERVAL_MS, updateErrorMessage,
  type UpdateInstallAnswer, type UpdateState, type UpdatesOffReason
} from '../shared/updates'
import { assertTrustedSender } from './security'
import { logger } from './logger'
import { PlatformGitHubProvider } from './update-provider'

/** The Developer ID team that signs official macOS builds (electron-builder.yml `mac.identity`). */
const MAC_TEAM_ID = '9CBJCDR3J2'
/** The Authenticode publisher of official Windows builds (electron-builder.yml `win.signtoolOptions.publisherName`). */
const WINDOWS_PUBLISHER = 'BRIDGEMIND LLC'

/** Get-AuthenticodeSignature's statuses. All but UnknownError (no chain could be built) answer who signed the file. */
const AUTHENTICODE_STATUSES = new Set(['Valid', 'UnknownError', 'NotSigned', 'HashMismatch', 'NotTrusted', 'NotSupportedFileFormat', 'Incompatible'])
/** The first signature check after one that could not run; each later one waits twice as long, up to the check interval. */
const SIGNATURE_RETRY_MS = 5 * 60 * 1000

let getWindow: () => BrowserWindow | null = () => null
let lastCheckedAt: string | null = null
let state: UpdateState = { status: 'idle', currentVersion: app.getVersion(), lastCheckedAt }
let checkInFlight: Promise<void> | null = null
/** Settles once start() has decided whether this copy updates itself. */
let started: Promise<void> = Promise.resolve()

function publish(next: UpdateState): void {
  state = next
  const win = getWindow()
  if (win && !win.isDestroyed()) win.webContents.send('update:state', state)
}

function base(): { currentVersion: string; lastCheckedAt: string | null } {
  return { currentVersion: app.getVersion(), lastCheckedAt }
}

function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : ''
  return /^[A-Z0-9_]{1,64}$/.test(code) ? code : ''
}

function macBundlePath(): string {
  // …/BridgeClip.app/Contents/MacOS/BridgeClip. A macOS path, so resolve it
  // with POSIX rules on every host (the tests run on Windows too).
  return posix.resolve(app.getPath('exe'), '..', '..', '..')
}

/** Official builds carry BridgeMind's Developer ID; a local `npm run dist:mac` build doesn't. */
function signedByBridgeMind(): Promise<boolean> {
  return new Promise((done) => {
    execFile('/usr/bin/codesign', ['--display', '--verbose=2', macBundlePath()], { timeout: 10_000, windowsHide: true }, (error, _stdout, stderr) => {
      done(!error && new RegExp(`^TeamIdentifier=${MAC_TEAM_ID}$`, 'm').test(stderr) && /^Authority=Developer ID Application: /m.test(stderr))
    })
  })
}

/**
 * Official Windows builds are Authenticode-signed by BridgeMind; a local `npm run dist:win` build
 * isn't. Without this check a local build would download the next official release and replace
 * itself with it, losing whatever the local build changed. `unknown`: PowerShell timed out, is
 * missing or blocked, or could not check the file, which says nothing about who signed it (BUG-053).
 */
function windowsSignature(): Promise<'signed' | 'unsigned' | 'unknown'> {
  return new Promise((done) => {
    // The path goes through the environment, never into the command text.
    const command = '$s = Get-AuthenticodeSignature -LiteralPath $env:BRIDGECLIP_EXE; "$($s.Status)|$($s.SignerCertificate.Subject)"'
    // Windows PowerShell by its own path, not whichever powershell.exe comes first on PATH. A module path
    // inherited from PowerShell 7 stops it loading its Security module (electron-builder issue 7127), so
    // it goes, in whatever case Windows spells it.
    const powershell = win32.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
      { timeout: 15_000, windowsHide: true, env: { ...env, BRIDGECLIP_EXE: app.getPath('exe') } },
      (error, stdout, stderr) => {
        const [status = '', subject = ''] = `${stdout}${stderr}`.trim().split('|')
        if (error || !AUTHENTICODE_STATUSES.has(status) || status === 'UnknownError') {
          logger.warn('update.signature_unchecked', {
            code: errorCode(error),
            timedOut: Boolean(error && (error as { killed?: unknown }).killed),
            status: AUTHENTICODE_STATUSES.has(status) ? status : 'unreadable'
          })
          done('unknown')
          return
        }
        done(status === 'Valid' && subject.split(',').some((part) => part.trim() === `CN=${WINDOWS_PUBLISHER}`) ? 'signed' : 'unsigned')
      })
  })
}

async function updatesOffReason(): Promise<UpdatesOffReason | null> {
  if (process.env.BRIDGECLIP_DISABLE_AUTO_UPDATE === '1') return 'disabled'
  if (is.dev || !app.isPackaged) return 'development'
  if (process.platform === 'win32') {
    const signature = await windowsSignature()
    if (signature === 'unknown') return 'unverified'
    if (signature === 'unsigned') return 'unofficial'
  }
  if (process.platform === 'darwin') {
    if (!(await signedByBridgeMind())) return 'unofficial'
    // Squirrel.Mac replaces the app bundle in place. It can't from the
    // read-only disk image or a quarantined copy macOS runs from a random path.
    const bundle = macBundlePath()
    if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return 'move-to-applications'
  }
  return null
}

/**
 * One check at a time, and none until start() has decided that this copy
 * updates itself. With autoDownload on, a found update starts downloading
 * right away; the events below move the state along.
 */
async function check(trigger: 'scheduled' | 'user' | 'resume' | 'menu'): Promise<void> {
  await started
  if (state.status === 'off' || state.status === 'downloading' || state.status === 'ready') return
  if (checkInFlight) return checkInFlight
  logger.info('update.check', { trigger })
  publish({ ...base(), status: 'checking' })
  checkInFlight = autoUpdater.checkForUpdates()
    .then((result) => {
      // Download failures also arrive as 'error' events, which set the state.
      result?.downloadPromise?.catch(() => {})
    })
    .catch(() => { /* Reported through the 'error' event. */ })
    .finally(() => {
      checkInFlight = null
      lastCheckedAt = new Date().toISOString()
      // A check that ended without an event (nothing to report) goes back to idle.
      publish(state.status === 'checking' ? { ...base(), status: 'idle' } : { ...state, lastCheckedAt })
    })
  return checkInFlight
}

let installing = false

/**
 * Install update has started the installer, which closes BridgeClip whatever a prompt answers, so
 * quit prompts must not hold this quit: the usual quit handlers then still stop clip jobs.
 */
export function installingUpdate(): boolean {
  return installing
}

/** What Restart to update would cut short (BUG-050): the installer closes BridgeClip within seconds. */
export interface RestartChecks {
  /** Work that must not be cut short: the restart is refused while it runs. */
  blocker: () => string | null
  /** Work a restart stops, in words, for the person to confirm first. */
  stops: () => string[]
}

let restartChecks: RestartChecks = { blocker: () => null, stops: () => [] }

function registerIpc(): void {
  const handle: typeof ipcMain.handle = (channel, listener) => ipcMain.handle(channel, (event, ...args) => {
    assertTrustedSender(event, getWindow())
    return listener(event, ...args)
  })
  handle('update:getState', () => state)
  handle('update:check', async () => {
    await check('user')
    return state
  })
  handle('update:install', (_event, request: unknown): UpdateInstallAnswer => {
    if (state.status !== 'ready') throw new Error('No update is ready to install.')
    // quitAndInstall starts the installer before BridgeClip's quit prompts run, and the installer closes
    // the app about a second later whatever they answer. So everything is checked first (BUG-050).
    const reason = restartChecks.blocker()
    if (reason) return { started: false, reason }
    const confirmed = typeof request === 'object' && request !== null && (request as { confirmed?: unknown }).confirmed === true
    const stops = restartChecks.stops()
    if (stops.length > 0 && !confirmed) return { started: false, confirm: stops }
    logger.info('update.install', { version: state.version })
    // Reply to the renderer before the app starts quitting. The usual quit
    // handlers still run and stop any clipping jobs.
    installing = true
    setImmediate(() => autoUpdater.quitAndInstall(false, true))
    return { started: true }
  })
  handle('update:moveToApplications', () => {
    if (process.platform !== 'darwin' || state.status !== 'off' || state.reason !== 'move-to-applications') return false
    try {
      // Moves the bundle and relaunches from /Applications on success. By
      // default macOS would trash an existing copy there, which may be newer.
      return app.moveToApplicationsFolder({
        conflictHandler: (conflict) => {
          if (conflict === 'existsAndRunning') return false
          const options: MessageBoxSyncOptions = {
            type: 'question',
            buttons: ['Replace', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
            message: 'Replace the BridgeClip in your Applications folder?',
            detail: 'Applications already has a copy of BridgeClip. Replacing it moves that copy to the Trash.'
          }
          const window = getWindow()
          return (window ? dialog.showMessageBoxSync(window, options) : dialog.showMessageBoxSync(options)) === 0
        }
      })
    } catch (error) {
      logger.warn('update.move_failed', { code: errorCode(error) })
      return false
    }
  })
  handle('update:openReleaseNotes', async () => {
    const version = state.status === 'downloading' || state.status === 'ready' ? state.version : state.currentVersion
    if (!/^\d+\.\d+\.\d+$/.test(version)) return false
    await shell.openExternal(`${REPO_URL}/releases/tag/v${version}`)
    return true
  })
}

let signatureRetryMs = SIGNATURE_RETRY_MS

async function start(): Promise<void> {
  const reason = await updatesOffReason()
  if (reason) {
    // Nothing may reach electron-updater's defaults (download, then install on quit).
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    // The logger drops fields named like 'reason'.
    logger.info('update.off', { off: reason })
    publish({ ...base(), status: 'off', reason })
    if (reason === 'unverified') {
      // Checked again later; until a check finds BridgeMind's signature, updates stay off (BUG-053).
      // Only this timer calls start() again, so one check is pending at a time and set-up runs once.
      setTimeout(() => { started = start() }, signatureRetryMs)
      signatureRetryMs = Math.min(signatureRetryMs * 2, UPDATE_CHECK_INTERVAL_MS)
    }
    return
  }
  // A later signature check verified this copy: Settings no longer says updates are off.
  if (state.status === 'off') publish({ ...base(), status: 'idle' })

  autoUpdater.setFeedURL({ provider: 'custom', updateProvider: PlatformGitHubProvider })
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false

  autoUpdater.on('update-available', (info) => {
    logger.info('update.available', { version: info.version })
    publish({ ...base(), status: 'downloading', version: info.version, progress: null })
  })
  autoUpdater.on('update-not-available', () => {
    publish({ ...base(), status: 'up-to-date' })
  })
  autoUpdater.on('download-progress', (progress) => {
    if (state.status !== 'downloading') return
    publish({
      ...state,
      progress: {
        percent: progress.percent,
        transferred: progress.transferred,
        total: progress.total,
        bytesPerSecond: progress.bytesPerSecond
      }
    })
  })
  autoUpdater.on('update-downloaded', (info) => {
    logger.info('update.ready', { version: info.version })
    publish({ ...base(), status: 'ready', version: info.version })
  })
  autoUpdater.on('error', (error) => {
    // Nothing is installing then, so a later quit asks again and can be cancelled.
    installing = false
    const httpStatus = error && typeof error === 'object' && 'statusCode' in error ? Number((error as { statusCode: unknown }).statusCode) : null
    logger.warn('update.failed', { code: errorCode(error), httpStatus, during: state.status })
    // Checks don't run once an update is ready, so an error then comes from
    // installing it: on macOS, Squirrel verifies the signature only after
    // electron-updater reports the download. Leaving "ready" up would offer a
    // restart that does nothing, so report it and allow a fresh check.
    publish({ ...base(), status: 'error', message: updateErrorMessage(error) })
  })

  setTimeout(() => void check('scheduled'), UPDATE_CHECK_DELAY_MS)
  setInterval(() => void check('scheduled'), UPDATE_CHECK_INTERVAL_MS)
  // A laptop that slept through a scheduled check catches up on wake.
  powerMonitor.on('resume', () => {
    if (!lastCheckedAt || Date.now() - Date.parse(lastCheckedAt) > UPDATE_CHECK_INTERVAL_MS) void check('resume')
  })
}

/**
 * Updates from GitHub Releases: check shortly after launch and every few
 * hours, download in the background, and install when the user restarts from
 * the app or the next time they quit.
 */
export function initAutoUpdater(getMainWindow: () => BrowserWindow | null, checks?: RestartChecks): void {
  getWindow = getMainWindow
  if (checks) restartChecks = checks
  // electron-updater defaults to downloading and installing on quit. Stay
  // manual until start() has decided that this copy updates itself.
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  registerIpc()
  started = start()
}

/** Help → Check for Updates…: check now and show the result in Settings → About. */
export function checkForUpdatesFromMenu(): void {
  const win = getWindow()
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.webContents.send('update:show')
  }
  void check('menu')
}
