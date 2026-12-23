import { execFile } from 'child_process'
import { readFileSync, rmSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { StringDecoder } from 'string_decoder'
import { shell } from 'electron'
import { cliEnvironment, resolveCli, runCliCommand, spawnCli, type CliRun } from '../assistant/cli-process'
import { logger } from '../logger'
import { accountLabel, longformDataFolder } from './settings'
import { agyRunActive } from './agy-gate'
import type { AgyAccountAction, AgyModel, AgyStatus } from '../../shared/longform'

/**
 * The Antigravity CLI (`agy`) for Long-form. Two quiet commands read its state: `--version`, and
 * `models` with its log sent to a file of our own, where agy writes the Google account it signed in
 * with. Log out and Sign in run only when the user clicks them; nothing here signs in, out or
 * switches by itself. Only one agy command runs at a time.
 */

const VERSION_TIMEOUT_MS = 15_000
const CHECK_TIMEOUT_MS = 45_000
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000
const OUTPUT_LIMIT = 32 * 1024
/** Where agy keeps its one sign-in on Windows (checked with `cmdkey /list`, agy 1.5.6). */
const CREDENTIAL_TARGET = 'gemini:antigravity'
/** Shown wherever the agy status is, also in Clips settings, so they say where Sign in is. */
const LOGOUT_DONE = 'Signed out of agy. Use Sign in in Long-form Settings to choose a Google account.'
const LOGOUT_NOT_FOUND = 'No saved agy sign-in was found on this computer, so nothing was removed. agy may already be signed out. Use Sign in in Long-form Settings to choose a Google account. If Check again still shows an account, run /logout inside agy in a terminal.'

let queue: Promise<unknown> = Promise.resolve()
/** Runs agy commands one after another, never two at once. */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work)
  queue = next.catch(() => {})
  return next
}

/** `agy models` prints one "id<TAB>label" line per model after a "Fetching…" line. */
export function parseAgyModels(stdout: string): AgyModel[] {
  const models: AgyModel[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._:-]{0,79})\t(\S.{0,119})$/)
    if (match && !models.some((model) => model.id === match[1])) models.push({ id: match[1], label: match[2].trim() })
  }
  return models
}

/** The account agy signed in with, from the last such line in its log. */
export function parseAgyEmail(log: string): string | null {
  let email: string | null = null
  for (const match of log.matchAll(/(?:applyAuthResult: email=|Authenticated successfully as )([^\s"',;<>]+@[^\s"',;<>]+)/g)) email = match[1]
  return email
}

function firstVersion(text: string): string | null {
  return text.match(/\d+\.\d+\.\d+/)?.[0] ?? null
}

function status(partial: Partial<AgyStatus>): AgyStatus {
  return { installed: false, version: null, signedIn: null, email: null, label: null, models: [], detail: null, checkedAt: new Date().toISOString(), ...partial }
}

let last: AgyStatus | null = null

/** The last full check, if one ran this session; the page shows it while a new one runs. */
export function lastAgyStatus(): AgyStatus | null {
  return last ? { ...last, label: accountLabel(last.email) } : null
}

export function checkAgy(): Promise<AgyStatus> {
  return oneAtATime(async () => {
    // Never a second agy process beside a task's run: show the last check instead, unless it found no answer.
    if (agyRunActive()) {
      const known = lastAgyStatus()
      return known && !(known.installed && known.signedIn === null) ? known : status({ installed: true, detail: 'agy is busy with a task. Check again when it finishes.' })
    }
    const cli = await resolveCli('agy')
    if (!cli) {
      last = status({ detail: 'The Antigravity CLI (agy) is not installed. Install it, run agy once in a terminal and sign in.' })
      return last
    }
    const env = cliEnvironment(cli.pathValue)
    // agy runs from Long-form's own data folder, so nothing it writes lands in the app's folder.
    const cwd = longformDataFolder()
    const versionRun = await runCliCommand(cli, ['--version'], env, VERSION_TIMEOUT_MS, cwd)
    const version = firstVersion(versionRun.stdout || versionRun.stderr)
    const log = join(cwd, 'agy-check.log')
    rmSync(log, { force: true })
    const run = await runCliCommand(cli, ['--log-file', log, 'models'], env, CHECK_TIMEOUT_MS, cwd)
    const models = parseAgyModels(run.stdout)
    let email: string | null = null
    try { email = parseAgyEmail(readFileSync(log, 'utf8')) } catch { /* no log means agy did not get far */ }
    rmSync(log, { force: true })
    const signedIn = email !== null || models.length > 0 ? true : null
    last = status({
      installed: true,
      version,
      signedIn,
      email,
      label: accountLabel(email),
      models,
      detail: signedIn ? null : 'agy did not list its models, so its sign-in could not be read. It may be signed out or offline.'
    })
    return last
  })
}

// ---- Log out and Sign in, only on a click ---------------------------------------------

let signIn: { run: CliRun | null; timer: NodeJS.Timeout | null; cancelled: boolean } | null = null
let signInUrl: string | null = null
let signInUrlComplete = false
let action: AgyAccountAction = { status: 'idle', message: null }
let emitAction: (state: AgyAccountAction) => void = () => {}

export function onAgyAccountAction(listener: (state: AgyAccountAction) => void): void {
  emitAction = listener
}

function setAction(next: AgyAccountAction): AgyAccountAction {
  action = next
  emitAction(next)
  return next
}

export function agyAccountAction(): AgyAccountAction {
  return action
}

/**
 * Signs agy out by removing its saved sign-in from Windows Credential Manager, the entry agy's own
 * `/logout` clears. agy has no sign-out command for scripts. Not yet checked with the user present.
 */
export function logOutAgy(): Promise<AgyAccountAction> {
  return oneAtATime(async () => {
    if (signIn) return setAction({ status: 'failed', message: 'Finish or cancel the sign-in first.' })
    if (agyRunActive()) return setAction({ status: 'failed', message: 'An agy run is going. Log out when it finishes.' })
    if (process.platform !== 'win32') {
      return setAction({ status: 'failed', message: 'Log out works on Windows only for now. Run /logout inside agy in a terminal.' })
    }
    const result = await new Promise<{ code: number | null; output: string }>((resolve) => {
      execFile('cmdkey', [`/delete:${CREDENTIAL_TARGET}`], { windowsHide: true, timeout: 15_000 }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (error as unknown as { code: number }).code : null) : 0
        resolve({ code, output: `${stdout ?? ''}${stderr ?? ''}` })
      })
    })
    const notFound = result.code !== 0 && /not found|1168/i.test(result.output)
    if (result.code !== 0 && !notFound) {
      logger.warn('longform.agy.logout_failed', { code: result.code })
      return setAction({ status: 'failed', message: 'agy could not be signed out. Run /logout inside agy in a terminal.' })
    }
    // Checking with `agy models` now could start a sign-in, so the status is set, not read. The outcome
    // goes into the status, which the next check replaces; the action would keep saying it afterwards.
    if (notFound) {
      // Nothing was removed. agy may be signed out already, or keep its sign-in somewhere else, so this
      // is "unknown", the shape a check gives when it can't read the sign-in, never "signed out" (BUG-119).
      last = status({ installed: true, version: last?.version ?? null, signedIn: null, detail: LOGOUT_NOT_FOUND })
      logger.info('longform.agy.logout_nothing_saved', {})
    } else {
      last = status({ installed: true, version: last?.version ?? null, signedIn: false, detail: LOGOUT_DONE })
      logger.info('longform.agy.logged_out', {})
    }
    return setAction({ status: 'idle', message: null })
  })
}

/** Runs `agy acp --login`, which opens Google's sign-in page. The user picks the account there. */
export async function signInAgy(): Promise<AgyAccountAction> {
  if (signIn) return action
  if (agyRunActive()) return setAction({ status: 'failed', message: 'An agy run is going. Sign in when it finishes.' })
  const entry: { run: CliRun | null; timer: NodeJS.Timeout | null; cancelled: boolean } = { run: null, timer: null, cancelled: false }
  signIn = entry
  signInUrl = null
  signInUrlComplete = false
  setAction({ status: 'waiting', message: 'Starting sign-in…' })
  let cli
  try {
    cli = await resolveCli('agy')
  } catch (error) {
    if (signIn === entry) {
      signIn = null
      return setAction({ status: 'failed', message: error instanceof Error ? error.message : 'Sign-in couldn’t start.' })
    }
    return action
  }
  if (entry.cancelled || signIn !== entry) return action
  if (agyRunActive()) {
    signIn = null
    return setAction({ status: 'failed', message: 'An agy run is going. Sign in when it finishes.' })
  }
  if (!cli) {
    signIn = null
    return setAction({ status: 'failed', message: 'The Antigravity CLI (agy) is not installed.' })
  }
  let run: CliRun
  try {
    run = spawnCli(cli, ['acp', '--login'], { cwd: homedir(), env: cliEnvironment(cli.pathValue) })
  } catch (error) {
    if (signIn === entry) {
      signIn = null
      return setAction({ status: 'failed', message: error instanceof Error ? error.message : 'Sign-in couldn’t start.' })
    }
    return action
  }
  let outBuf = ''
  let errBuf = ''
  const outDecoder = new StringDecoder('utf8')
  const errDecoder = new StringDecoder('utf8')
  const timer = setTimeout(() => {
    if (signIn !== entry) return
    setAction({ status: 'failed', message: 'Sign-in timed out. Try again.' })
    run.stop()
  }, SIGN_IN_TIMEOUT_MS)
  entry.run = run
  entry.timer = timer
  const ansiEscape = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g')
  const scanUrl = (raw: string, allowIncomplete: boolean): void => {
    if (signInUrlComplete) return
    const clean = raw.replace(ansiEscape, '')
    for (const match of clean.matchAll(/https:\/\/[^\s"'<>]+(?=([\s"'<>]|$))/g)) {
      if (!match[1] && !allowIncomplete) continue
      try {
        const url = new URL(match[0])
        if (url.protocol === 'https:' && !url.username && !url.password && url.hostname === 'accounts.google.com') {
          signInUrl = url.toString()
          if (match[1]) signInUrlComplete = true
          return
        }
      } catch { /* not a URL */ }
    }
  }
  const watch = (stream: NodeJS.ReadableStream | null, decoder: StringDecoder, isOut: boolean): void => {
    stream?.on('data', (chunk: Buffer) => {
      if (signIn !== entry) return
      const next = ((isOut ? outBuf : errBuf) + decoder.write(chunk)).slice(-OUTPUT_LIMIT)
      if (isOut) outBuf = next
      else errBuf = next
      scanUrl(next, false)
    })
    stream?.on('end', () => {
      if (signIn !== entry) return
      const next = ((isOut ? outBuf : errBuf) + decoder.end()).slice(-OUTPUT_LIMIT)
      if (isOut) outBuf = next
      else errBuf = next
      scanUrl(next, true)
    })
  }
  watch(run.child.stdout, outDecoder, true)
  watch(run.child.stderr, errDecoder, false)
  run.child.stdin?.on('error', () => {})
  void run.exited.then(async ({ code }) => {
    clearTimeout(timer)
    if (signIn !== entry) return
    signIn = null
    signInUrl = null
    signInUrlComplete = false
    if (action.status !== 'waiting') return
    if (code !== 0) {
      setAction({ status: 'failed', message: 'Sign-in didn’t finish. Try again.' })
      return
    }
    const checked = await checkAgy()
    if (signIn !== null || action.status !== 'waiting') return
    setAction(checked.email
      ? { status: 'succeeded', message: `Signed in as ${checked.label ?? checked.email}.` }
      : { status: 'failed', message: 'agy finished, but the signed-in account could not be read. Click Check again.' })
  })
  return setAction({ status: 'waiting', message: 'Finish signing in in your browser, and pick the Google account to use.' })
}

export function cancelAgySignIn(): void {
  const entry = signIn
  if (!entry) return
  entry.cancelled = true
  signIn = null
  signInUrl = null
  signInUrlComplete = false
  if (entry.timer) clearTimeout(entry.timer)
  entry.run?.stop()
  setAction({ status: 'idle', message: null })
}

/** Opens the Google sign-in link agy printed, if it printed one instead of opening the browser. */
export async function openAgySignInPage(): Promise<boolean> {
  if (!signIn || !signInUrl) return false
  await shell.openExternal(signInUrl)
  return true
}
