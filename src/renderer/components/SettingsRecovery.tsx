import { useState } from 'react'
import { errorMessage } from '../lib/utils'
import { Button } from './ui/Button'
import { Callout } from './ui/Callout'

export interface SettingsFileProblem {
  path: string
  problem: string
}

/**
 * The start screen when settings can't be loaded (BUG-009): the reason, where the file is, and a
 * way out. Starting over renames the old file aside; it asks once before doing so.
 */
export function SettingsLoadError({ problem, onRetry, onShowFile, onSetAside }: {
  /** Null while main has not said, or could not say, what is wrong. */
  problem: SettingsFileProblem | null
  onRetry: () => void
  onShowFile: () => void
  onSetAside: () => Promise<void>
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const setAside = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await onSetAside()
    } catch (err) {
      setError(errorMessage(err, 'Could not rename the settings file. Close any program that has it open, then try again.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="glass no-drag max-w-md space-y-3 rounded-3xl px-5 py-5 text-center animate-pop-in">
      <p role="alert" className="text-sm text-danger">{problem?.problem ?? 'Could not load settings.'}</p>
      {problem && <p className="break-all text-xs text-ink-muted">{problem.path}</p>}
      <div className="flex flex-wrap justify-center gap-2">
        <Button onClick={onRetry}>Retry</Button>
        {problem && <Button variant="ghost" onClick={onShowFile}>Show in folder</Button>}
        {problem && !confirming && <Button variant="ghost" onClick={() => setConfirming(true)}>Start with default settings…</Button>}
      </div>
      {problem && confirming && (
        <div className="space-y-2">
          <p className="text-xs text-ink-muted">
            Your settings and saved API keys start over. The old file stays in the same folder, renamed, and your Library is not touched.
          </p>
          <div className="flex justify-center gap-2">
            <Button variant="danger" loading={busy} onClick={() => void setAside()}>Start with default settings</Button>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  )
}

/**
 * Saved keys this computer could not decrypt (BUG-009): the app works, and these need entering again,
 * or forgetting when they won't be used here. Forgetting asks once first.
 */
export function UnreadableKeysNotice({ keys, onOpenSettings, onForget }: {
  keys: readonly string[]
  onOpenSettings: () => void
  onForget: () => Promise<void>
}): React.JSX.Element | null {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (keys.length === 0) return null
  const one = keys.length === 1
  const forget = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await onForget()
      setConfirming(false)
    } catch (err) {
      setError(errorMessage(err, 'Could not forget the keys. Try again.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="px-6 pt-4">
      <Callout tone="warning" stacked action={confirming ? (
        <span className="flex gap-2">
          <Button size="sm" variant="danger" loading={busy} onClick={() => void forget()}>Forget {one ? 'key' : 'keys'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
        </span>
      ) : (
        <span className="flex gap-2">
          <Button size="sm" onClick={onOpenSettings}>Open settings</Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>Forget…</Button>
        </span>
      )}>
        {one ? 'A saved key' : 'Saved keys'} couldn’t be read on this computer: {keys.join(', ')}.
        {confirming
          ? ` Forgetting removes ${one ? 'it' : 'them'} from BridgeClip’s settings for good.`
          : ` Enter ${one ? 'it' : 'them'} again in Settings → AI & transcription, or forget ${one ? 'it' : 'them'} if you won’t use ${one ? 'it' : 'them'} here.`}
        {error && <span role="alert" className="block text-danger">{error}</span>}
      </Callout>
    </div>
  )
}
