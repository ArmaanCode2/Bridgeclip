import { useId, useState } from 'react'
import { ArrowUpRight, Check, Music2 } from 'lucide-react'
import { FREESOUND_KEY_URL } from '../../shared/brand'
import { getApi } from '../lib/ipc'
import { openOrTell } from '../lib/open-or-tell'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { IconTile } from '../components/ui/IconTile'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Field, TextInput } from '../components/ui/Field'
import { Callout } from '../components/ui/Callout'
import { useLongformStore } from './use-longform-store'


/**
 * The Freesound key. It lives only in this box while being typed: it is never shown again, never
 * put in the store after saving, and main stores it encrypted.
 */
export function FreesoundSection(): React.JSX.Element {
  const saved = useLongformStore((s) => s.settings?.freesoundKeySaved ?? false)
  const unreadable = useLongformStore((s) => s.settings?.freesoundKeyUnreadable ?? false)
  const [replacing, setReplacing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputId = useId()
  const editing = !saved || replacing

  const save = async (): Promise<void> => {
    const key = draft.trim()
    if (!key) return
    setSaving(true)
    setError(null)
    setDraft('')
    const failure = await useLongformStore.getState().commit(() => getApi().longform.setFreesoundKey(key))
    setSaving(false)
    setError(failure)
    if (failure) setDraft(key)
    else setReplacing(false)
  }

  const remove = async (): Promise<void> => {
    setRemoving(true)
    setError(null)
    const failure = await useLongformStore.getState().commit(() => getApi().longform.clearFreesoundKey())
    setRemoving(false)
    setError(failure)
    setReplacing(false)
  }

  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><Music2 /></IconTile>}
        title="Freesound"
        description="The Sound task searches Freesound for effects."
      />
      <div className="mt-3 space-y-3">
        {unreadable && (
          <Callout tone="warning">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>Your saved Freesound key couldn’t be unlocked on this computer. Unlock your keychain, paste a new key below, or remove the saved key.</span>
              <Button size="sm" variant="danger" loading={removing} disabled={saving} onClick={() => void remove()}>Remove saved key</Button>
            </div>
          </Callout>
        )}
        {editing ? (
          <form onSubmit={(event) => { event.preventDefault(); void save() }}>
            <Field
              label="Freesound API key"
              htmlFor={inputId}
              aside={
                <button
                  type="button"
                  onClick={() => openOrTell(() => getApi().shell.openPath(FREESOUND_KEY_URL), setError, 'Could not open the page in your browser.')}
                  className="inline-flex items-center gap-0.5 rounded-full px-2 py-1 text-xs text-ink-muted transition-colors hover:bg-accent/10 hover:text-accent"
                >
                  Get a key
                  <ArrowUpRight className="h-3 w-3" aria-hidden />
                </button>
              }
            >
              <div className="flex items-center gap-2">
                <TextInput
                  id={inputId}
                  type="password"
                  mono
                  inputSize="sm"
                  autoComplete="off"
                  placeholder="Paste your key"
                  value={draft}
                  disabled={saving || removing}
                  onChange={(event) => { setDraft(event.target.value); setError(null) }}
                  className="flex-1"
                />
                <Button size="sm" type="submit" variant="primary" loading={saving} disabled={!draft.trim() || removing}>Save</Button>
                {saved && <Button size="sm" variant="ghost" disabled={saving || removing} onClick={() => { setReplacing(false); setDraft(''); setError(null) }}>Cancel</Button>}
              </div>
            </Field>
          </form>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge tone="success" icon={<Check className="h-3 w-3" strokeWidth={3} />}>Key saved</Badge>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={removing} onClick={() => setReplacing(true)}>Replace</Button>
              <Button size="sm" variant="danger" loading={removing} onClick={() => void remove()}>Remove</Button>
            </div>
          </div>
        )}
        {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}
      </div>
      <p className="mt-3 text-2xs text-ink-subtle">Only CC0 sounds are used. The key stays in BridgeClip and is only sent to freesound.org.</p>
    </Panel>
  )
}
