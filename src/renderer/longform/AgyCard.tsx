import { useCallback, useState } from 'react'
import { ExternalLink, LogIn, LogOut, RefreshCw, Sparkles } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { IconTile } from '../components/ui/IconTile'
import { Skeleton } from '../components/ui/Skeleton'
import { TextInput } from '../components/ui/Field'
import { useLongformStore } from './use-longform-store'

const MAX_LABEL = 40

/**
 * The Google account agy uses. It shows who is signed in and records a name for them. Changing
 * accounts is Log out, then Sign in and pick the account in the browser; BridgeClip never switches by itself.
 */
export function AgyCard(): React.JSX.Element {
  const agy = useLongformStore((s) => s.agy)
  const checking = useLongformStore((s) => s.checkingAgy)
  const checkError = useLongformStore((s) => s.agyError)
  const action = useLongformStore((s) => s.agyAction)
  const busy = useLongformStore((s) => s.agyBusy)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])

  const waiting = action.status === 'waiting'
  /** Every account button waits for the running action, and for a check that is still reading agy. */
  const locked = waiting || busy !== null || checking
  const signedIn = agy?.signedIn === true
  const who = agy?.label ?? agy?.email ?? 'this account'

  const run = async (kind: 'logout' | 'signin'): Promise<void> => {
    setActionError(null)
    setActionError(await useLongformStore.getState().runAgyAction(kind))
  }

  const askLogOut = (): void => setConfirm({
    title: 'Log agy out?',
    body: `This signs agy out of ${who}. Click Sign in afterwards to choose a Google account.`,
    confirmLabel: 'Log out',
    onConfirm: () => void run('logout')
  })

  const cancelSignIn = async (): Promise<void> => {
    try {
      await getApi().longform.agyCancelSignIn()
    } catch (err) {
      setActionError(errorMessage(err, 'Could not cancel the sign-in.'))
    }
    await useLongformStore.getState().refreshAgyAction()
  }

  const openSignInPage = async (): Promise<void> => {
    try {
      if (!(await getApi().longform.agyOpenSignInPage())) setActionError('Could not open the sign-in page.')
    } catch (err) {
      setActionError(errorMessage(err, 'Could not open the sign-in page.'))
    }
  }

  let summary: string
  if (!agy) summary = checking ? 'Checking agy. This can take up to a minute.' : checkError ?? 'agy has not been checked yet.'
  else if (!agy.installed) summary = 'agy is not installed on this computer.'
  else if (signedIn) summary = `Signed in as ${agy.label ?? agy.email ?? 'an unknown account'}${agy.label && agy.email ? ` (${agy.email})` : ''}`
  else summary = agy.signedIn === false ? 'Not signed in' : 'BridgeClip doesn’t know whether agy is signed in.'

  return (
    <div className="glass-tile rounded-2xl px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <IconTile><Sparkles /></IconTile>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">Google account (agy)</span>
            {agy && (agy.installed
              ? <Badge tone={agy.signedIn === true ? 'success' : agy.signedIn === false ? 'warning' : 'neutral'}>{agy.signedIn === true ? 'Signed in' : agy.signedIn === false ? 'Not signed in' : 'Sign-in unknown'}</Badge>
              : <Badge tone="danger">Not installed</Badge>)}
            {agy?.installed && agy.version && <span className="font-mono text-2xs tabular text-ink-subtle">v{agy.version}</span>}
          </div>
          <p className="mt-0.5 text-xs text-ink-muted" data-selectable role={!agy && checking ? 'status' : undefined}>{summary}</p>
          {!agy && checking && <Skeleton className="mt-1.5 h-3 w-48" />}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className={cn('h-3.5 w-3.5', checking && 'animate-spin')} />}
            disabled={waiting || busy !== null || checking}
            onClick={() => void useLongformStore.getState().loadAgy(true)}
          >
            Check again
          </Button>
          {signedIn && (
            <Button size="sm" variant="danger" icon={<LogOut className="h-3.5 w-3.5" />} loading={busy === 'logout'} disabled={locked} onClick={askLogOut}>
              Log out
            </Button>
          )}
          {agy?.installed && !signedIn && (
            <Button size="sm" variant="primary" icon={<LogIn className="h-3.5 w-3.5" />} loading={busy === 'signin'} disabled={locked} onClick={() => void run('signin')}>
              Sign in
            </Button>
          )}
        </div>
      </div>

      {checkError && agy && <p role="alert" className="mt-2 text-2xs text-danger">{checkError}</p>}
      {agy?.detail && <p className="mt-2 text-2xs text-warning" data-selectable>{agy.detail}</p>}
      {agy && !agy.installed && <p className="mt-2 text-xs text-ink-muted">Install the Antigravity CLI (agy), then choose Check again.</p>}

      {agy && signedIn && !agy.label && agy.email && <NameAccount email={agy.email} disabled={locked} />}

      {waiting && (
        <div className="mt-2.5 space-y-2">
          <p className="text-xs text-ink-muted" role="status">{action.message ?? 'Finish signing in in your browser.'}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon={<ExternalLink className="h-3.5 w-3.5" />} onClick={() => void openSignInPage()}>Open sign-in page</Button>
            <Button size="sm" variant="ghost" onClick={() => void cancelSignIn()}>Cancel</Button>
          </div>
        </div>
      )}

      {action.status === 'failed' && action.message && <p role="alert" className="mt-2 text-2xs text-danger" data-selectable>{action.message}</p>}
      {action.status === 'succeeded' && action.message && <p className="mt-2 text-2xs text-success" data-selectable>{action.message}</p>}
      {actionError && <p role="alert" className="mt-2 text-2xs text-danger" data-selectable>{actionError}</p>}

      <p className="mt-2 text-2xs text-warning">
        Log out and Sign in are new. If agy still shows the old account, run /logout inside agy in a terminal.
      </p>

      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </div>
  )
}

/** First time BridgeClip sees this account: ask for a short name so logs show it instead of an email. */
function NameAccount({ email, disabled }: { email: string; disabled: boolean }): React.JSX.Element {
  const [label, setLabel] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async (): Promise<void> => {
    const trimmed = label.trim()
    if (!trimmed) { setError('Type a name first, for example Account A.'); return }
    setSaving(true)
    const failure = await useLongformStore.getState().commit(() => getApi().longform.saveAccountLabel(email, trimmed))
    setSaving(false)
    setError(failure)
    if (!failure) useLongformStore.setState((state) => ({ agy: state.agy ? { ...state.agy, label: trimmed } : state.agy }))
  }

  return (
    <form className="mt-2.5 space-y-1" onSubmit={(event) => { event.preventDefault(); void save() }}>
      <div className="flex items-center gap-2">
        <TextInput
          inputSize="sm"
          aria-label="Name this account"
          placeholder="Name this account, for example Account A"
          maxLength={MAX_LABEL}
          value={label}
          onChange={(event) => { setLabel(event.target.value); setError(null) }}
          className="max-w-[280px] flex-1"
        />
        <Button size="sm" type="submit" loading={saving} disabled={disabled || !label.trim()}>Save name</Button>
      </div>
      {error ? <p role="alert" className="text-2xs text-danger">{error}</p> : <p className="text-2xs text-ink-subtle">Logs and projects show this name instead of {email}.</p>}
    </form>
  )
}
