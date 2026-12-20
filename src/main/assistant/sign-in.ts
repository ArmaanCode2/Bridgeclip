import { homedir } from 'os'
import { StringDecoder } from 'string_decoder'
import { shell } from 'electron'
import type { AssistantCliProviderId, AssistantSignInState } from '../../shared/assistant'
import { cliEnvironment, resolveCli, spawnCli, type CliRun } from './cli-process'

// Sign-in runs the provider's own command, which opens the browser and stores
// the credentials where that CLI always keeps them. BridgeClip only relays the
// sign-in link and, for Claude, the code the browser may show.

const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000
const OUTPUT_LIMIT = 32 * 1024

const SIGN_IN_HOSTS: Record<AssistantCliProviderId, readonly string[]> = {
  claude: ['claude.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com'],
  codex: ['auth.openai.com', 'chatgpt.com']
}

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g')

function findSignInUrl(provider: AssistantCliProviderId, output: string): { url: string; complete: boolean } | null {
  const clean = output.replace(ANSI_ESCAPE, '')
  for (const match of clean.matchAll(/https:\/\/[^\s"'<>]+(?=([\s"'<>]|$))/g)) {
    try {
      const url = new URL(match[0])
      if (url.protocol === 'https:' && !url.username && !url.password && SIGN_IN_HOSTS[provider].includes(url.hostname)) {
        return { url: url.toString(), complete: Boolean(match[1]) }
      }
    } catch { /* not a URL */ }
  }
  return null
}

/** The first https link on an allowed sign-in host, so a stray URL in CLI output is never opened. */
export function signInUrl(provider: AssistantCliProviderId, output: string): string | null {
  return findSignInUrl(provider, output)?.url ?? null
}

interface ActiveSignIn {
  run: CliRun | null
  state: AssistantSignInState
  timer: NodeJS.Timeout | null
  cancelled: boolean
  capturedUrl: string | null
  capturedUrlComplete: boolean
  acceptsCode: boolean
}

export class SignInManager {
  private readonly active = new Map<AssistantCliProviderId, ActiveSignIn>()
  private readonly states = new Map<AssistantCliProviderId, AssistantSignInState>()

  constructor(private readonly emit: (state: AssistantSignInState) => void, private readonly onSignedIn: (provider: AssistantCliProviderId) => void) {}

  state(provider: AssistantCliProviderId): AssistantSignInState {
    return this.states.get(provider) ?? { provider, status: 'idle', url: null, acceptsCode: false, message: null }
  }

  private update(provider: AssistantCliProviderId, patch: Partial<AssistantSignInState>): void {
    const next = { ...this.state(provider), ...patch, provider }
    this.states.set(provider, next)
    const active = this.active.get(provider)
    if (active) active.state = next
    this.emit(next)
  }

  async start(provider: AssistantCliProviderId): Promise<AssistantSignInState> {
    if (this.active.has(provider)) return this.state(provider)
    const entry: ActiveSignIn = { run: null, state: this.state(provider), timer: null, cancelled: false, capturedUrl: null, capturedUrlComplete: false, acceptsCode: false }
    this.active.set(provider, entry)
    this.update(provider, { status: 'waiting', url: null, acceptsCode: false, message: 'Starting sign-in…' })
    let cli
    try {
      cli = await resolveCli(provider)
    } catch (error) {
      if (this.active.get(provider) === entry) {
        this.active.delete(provider)
        this.update(provider, { status: 'failed', url: null, acceptsCode: false, message: error instanceof Error ? error.message : 'Sign-in couldn’t start.' })
      }
      return this.state(provider)
    }
    if (entry.cancelled || this.active.get(provider) !== entry) return this.state(provider)
    if (!cli) {
      this.active.delete(provider)
      this.update(provider, { status: 'failed', url: null, acceptsCode: false, message: `${provider === 'claude' ? 'Claude Code' : 'Codex'} isn’t installed.` })
      return this.state(provider)
    }
    const args = provider === 'claude' ? ['auth', 'login', '--claudeai'] : ['login']
    let run: CliRun
    try {
      run = spawnCli(cli, args, { cwd: homedir(), env: cliEnvironment(cli.pathValue) })
    } catch (error) {
      if (this.active.get(provider) === entry) {
        this.active.delete(provider)
        this.update(provider, { status: 'failed', url: null, acceptsCode: false, message: error instanceof Error ? error.message : 'Sign-in couldn’t start.' })
      }
      return this.state(provider)
    }
    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    let outBuf = ''
    let errBuf = ''
    const timer = setTimeout(() => {
      if (this.active.get(provider) !== entry) return
      this.update(provider, { status: 'failed', message: 'Sign-in timed out. Try again.' })
      run.stop()
    }, SIGN_IN_TIMEOUT_MS)
    entry.run = run
    entry.timer = timer
    this.update(provider, { status: 'waiting', url: null, acceptsCode: false, message: 'Finish signing in in your browser.' })
    const scanStream = (text: string, allowIncomplete: boolean): void => {
      if (!entry.capturedUrlComplete) {
        const found = findSignInUrl(provider, text)
        if (found && (found.complete || allowIncomplete)) {
          entry.capturedUrl = found.url
          entry.capturedUrlComplete = found.complete
        }
      }
      if (provider === 'claude' && /paste code/i.test(text)) entry.acceptsCode = true
      const current = this.state(provider)
      if (current.status === 'waiting' && (entry.capturedUrl !== current.url || entry.acceptsCode !== current.acceptsCode)) {
        this.update(provider, { url: entry.capturedUrl, acceptsCode: entry.acceptsCode })
      }
    }
    const watch = (stream: NodeJS.ReadableStream | null, decoder: StringDecoder, isOut: boolean): void => {
      stream?.on('data', (chunk: Buffer) => {
        if (this.active.get(provider) !== entry) return
        const next = ((isOut ? outBuf : errBuf) + decoder.write(chunk)).slice(-OUTPUT_LIMIT)
        if (isOut) outBuf = next
        else errBuf = next
        scanStream(next, false)
      })
      stream?.on('end', () => {
        if (this.active.get(provider) !== entry) return
        const next = ((isOut ? outBuf : errBuf) + decoder.end()).slice(-OUTPUT_LIMIT)
        if (isOut) outBuf = next
        else errBuf = next
        scanStream(next, true)
      })
    }
    watch(run.child.stdout, outDecoder, true)
    watch(run.child.stderr, errDecoder, false)
    run.child.stdin?.on('error', () => {})
    void run.exited.then(({ code }) => {
      clearTimeout(timer)
      if (this.active.get(provider) !== entry) return
      this.active.delete(provider)
      if (this.state(provider).status !== 'waiting') return
      if (code === 0) {
        this.update(provider, { status: 'succeeded', acceptsCode: false, message: 'Signed in.' })
        this.onSignedIn(provider)
      } else {
        const tail = `${outBuf}\n${errBuf}`.replace(/https:\/\/\S+/g, '').trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)
        this.update(provider, { status: 'failed', acceptsCode: false, message: tail ? `Sign-in didn’t finish: ${tail}` : 'Sign-in didn’t finish. Try again.' })
      }
    })
    return this.state(provider)
  }

  submitCode(provider: AssistantCliProviderId, code: unknown): void {
    const active = this.active.get(provider)
    if (!active?.run || provider !== 'claude') throw new Error('No sign-in is waiting for a code.')
    if (typeof code !== 'string' || !/^[A-Za-z0-9#_\-.~]{8,1024}$/.test(code.trim())) throw new Error('Paste the code exactly as the browser shows it.')
    active.run.child.stdin?.write(`${code.trim()}\n`)
    this.update(provider, { message: 'Checking the code…' })
  }

  cancel(provider: AssistantCliProviderId): void {
    const active = this.active.get(provider)
    if (!active) return
    active.cancelled = true
    this.active.delete(provider)
    if (active.timer) clearTimeout(active.timer)
    this.update(provider, { status: 'idle', url: null, acceptsCode: false, message: null })
    active.run?.stop()
  }

  async openUrl(provider: AssistantCliProviderId): Promise<boolean> {
    const url = this.state(provider).url
    if (!url || signInUrl(provider, url) !== url) return false
    await shell.openExternal(url)
    return true
  }

  stopAll(): void {
    for (const provider of [...this.active.keys()]) this.cancel(provider)
  }
}
