import { useEffect, useState } from 'react'
import { ExternalLink, LogIn, RefreshCw } from 'lucide-react'
import type { AssistantProviderStatus } from '../../shared/assistant'
import { useAssistantStore } from '../store/use-assistant-store'
import { getApi } from '../lib/ipc'
import { openOrTell } from '../lib/open-or-tell'
import { cn, errorMessage } from '../lib/utils'
import { ProviderLogo } from '../components/brand/ProviderLogo'
import { Badge, type Tone } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { TextInput } from '../components/ui/Field'
import { Skeleton } from '../components/ui/Skeleton'
import { useLongformStore } from './use-longform-store'

function statusBadge(status: AssistantProviderStatus | null): React.JSX.Element | null {
  if (!status) return null
  const [tone, label]: [Tone, string] =
    status.state === 'connected' ? ['success', 'Connected']
      : status.state === 'signed-out' ? ['warning', 'Signed out']
        : status.state === 'not-installed' ? ['danger', 'Not installed']
          : ['neutral', 'Unknown']
  return <Badge tone={tone}>{label}</Badge>
}

/**
 * Claude Code: its account and plan, and a Sign in button when it is signed out. There is deliberately
 * no log-out button: BridgeClip never signs Claude Code out.
 */
export function ClaudeCard(): React.JSX.Element {
  const status = useLongformStore((s) => s.claude)
  const checking = useLongformStore((s) => s.checkingClaude)
  const signIn = useAssistantStore((s) => s.signIn.claude)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const waiting = signIn?.status === 'waiting'
  const signInStatus = signIn?.status

  // Signing in changes what Claude Code reports, so read it again.
  useEffect(() => {
    if (signInStatus === 'succeeded') void useLongformStore.getState().loadClaude()
  }, [signInStatus])

  const start = async (): Promise<void> => {
    setStarting(true)
    setStartError(null)
    try {
      useAssistantStore.getState().applySignIn(await getApi().assistant.signIn.start('claude'))
    } catch (err) {
      setStartError(errorMessage(err, 'Could not start the Claude Code sign-in.'))
    } finally {
      setStarting(false)
    }
  }

  const submitCode = async (): Promise<void> => {
    const trimmed = code.trim()
    if (!trimmed) return
    setCode('')
    try {
      await getApi().assistant.signIn.submitCode('claude', trimmed)
    } catch (err) {
      setStartError(errorMessage(err, 'Could not send the code.'))
    }
  }

  return (
    <div className="glass-tile rounded-2xl px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ProviderLogo provider="claude" variant="tile" size="md" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">Claude Code</span>
            {statusBadge(status)}
            {status?.version && <span className="font-mono text-2xs tabular text-ink-subtle">v{status.version}</span>}
          </div>
          <div className="mt-0.5 text-xs text-ink-muted" data-selectable>
            {!status ? <Skeleton className="mt-1 h-3 w-40" />
              : status.state === 'connected'
                ? [status.account ?? 'Signed in', status.plan ? `${status.plan} plan` : null].filter(Boolean).join(' · ')
                : status.state === 'signed-out' ? 'Signed out. Sign in with your Claude plan.'
                  : status.state === 'not-installed' ? 'Claude Code is not installed on this computer.'
                    : 'BridgeClip could not tell whether Claude Code is signed in.'}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {status?.state === 'signed-out' && !waiting && (
            <Button size="sm" variant="primary" icon={<LogIn className="h-3.5 w-3.5" />} loading={starting} onClick={() => void start()}>Sign in</Button>
          )}
          <Button size="sm" variant="ghost" icon={<RefreshCw className={cn('h-3.5 w-3.5', checking && 'animate-spin')} />} disabled={checking || waiting} onClick={() => void useLongformStore.getState().loadClaude()}>
            Check again
          </Button>
        </div>
      </div>

      {status?.detail && <p className="mt-2 text-2xs text-warning" data-selectable>{status.detail}</p>}

      {waiting && signIn && (
        <div className="mt-2.5 space-y-2">
          <p className="text-xs text-ink-muted">{signIn.message ?? 'Finish signing in in your browser.'}</p>
          <div className="flex flex-wrap gap-2">
            {signIn.url && (
              <Button size="sm" icon={<ExternalLink className="h-3.5 w-3.5" />} onClick={() => openOrTell(() => getApi().assistant.signIn.openPage('claude'), setStartError, 'Could not open the page in your browser.')}>Open sign-in page</Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => void useAssistantStore.getState().cancelSignIn('claude')}>Cancel</Button>
          </div>
          {signIn.acceptsCode && (
            <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); void submitCode() }}>
              <TextInput inputSize="sm" mono aria-label="Code from the browser" placeholder="If the browser shows a code, paste it here" value={code} onChange={(event) => setCode(event.target.value)} className="flex-1" />
              <Button size="sm" type="submit" disabled={!code.trim()}>Submit code</Button>
            </form>
          )}
        </div>
      )}

      {signIn?.status === 'failed' && signIn.message && <p role="alert" className="mt-2 text-2xs text-danger">{signIn.message}</p>}
      {startError && <p role="alert" className="mt-2 text-2xs text-danger">{startError}</p>}

      <p className="mt-2 text-2xs text-ink-subtle">BridgeClip never signs Claude Code out.</p>
    </div>
  )
}
