import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, FolderOpen, Mic, Pencil, Trash2, X } from 'lucide-react'
import type { SavedVoice } from '../../shared/longform-voices'
import { VOICE_LIMITS } from '../../shared/longform-voices'
import { getApi } from '../lib/ipc'
import { errorMessage, localFileUrl } from '../lib/utils'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { EmptyState } from '../components/ui/EmptyState'
import { TextInput } from '../components/ui/Field'
import { Skeleton } from '../components/ui/Skeleton'
import { lengthLabel, useExclusiveAudio } from './look-shared'
import { shortDate } from './format'
import { VoiceLab } from './VoiceLab'
import { useVoicesStore } from './use-voices-store'

/** Styles → Voices: saved narrator voices, and the lab that designs one or copies one from a file. */
export function VoicesTab({ onOpenSettings }: { onOpenSettings: () => void }): React.JSX.Element {
  const voices = useVoicesStore((s) => s.voices)
  const loadError = useVoicesStore((s) => s.error)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])

  useEffect(() => {
    void useVoicesStore.getState().load()
    return useVoicesStore.getState().watchLab()
  }, [])
  useExclusiveAudio(rootRef, voices !== null)

  const askDelete = (voice: SavedVoice): void => {
    setConfirm({
      title: `Delete ${voice.title}?`,
      body: 'It leaves your saved voices. Styles and videos that use it keep their own copy, so they are not affected.',
      confirmLabel: 'Delete voice',
      onConfirm: () => {
        setError(null)
        getApi().longform.deleteVoice(voice.name).then(
          (list) => useVoicesStore.getState().applyVoices(list),
          (err) => setError(errorMessage(err, `Could not delete ${voice.title}.`))
        )
      }
    })
  }

  const openFolder = (): void => {
    setError(null)
    getApi().longform.openVoicesFolder().then(
      (ok) => { if (!ok) setError('Could not open the voices folder.') },
      (err) => setError(errorMessage(err, 'Could not open the voices folder.'))
    )
  }

  return (
    <div ref={rootRef} className="space-y-3">
      <VoiceLab onOpenSettings={onOpenSettings} />

      <Panel>
        <PanelHeader
          title="Saved voices"
          description="Give one to a style on its page, or pick one for a single video on New video."
          action={<Button size="sm" icon={<FolderOpen className="h-3.5 w-3.5" />} onClick={openFolder}>Open folder</Button>}
        />
        <div className="mt-3 space-y-2">
          {error && <Callout tone="danger" onDismiss={() => setError(null)}>{error}</Callout>}
          {loadError && (
            <Callout tone="danger" title="Could not load your voices" action={<Button size="sm" onClick={() => void useVoicesStore.getState().load()}>Try again</Button>}>
              {loadError}
            </Callout>
          )}
          {voices === null ? (
            !loadError && (
              <div role="status" aria-label="Loading voices" className="space-y-2">
                <Skeleton className="h-24 rounded-2xl" />
                <Skeleton className="h-24 rounded-2xl" />
              </div>
            )
          ) : voices.length === 0 ? (
            <EmptyState icon={<Mic />} title="No saved voices yet" description="Design one from a description, or copy one from a recording, above." />
          ) : (
            <ul aria-label="Saved voices" className="space-y-2">
              {voices.map((voice) => <VoiceRow key={voice.name} voice={voice} onDelete={() => askDelete(voice)} onError={setError} />)}
            </ul>
          )}
        </div>
      </Panel>
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </div>
  )
}

function VoiceRow({ voice, onDelete, onError }: { voice: SavedVoice; onDelete: () => void; onError: (message: string) => void }): React.JSX.Element {
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(voice.title)
  const [saving, setSaving] = useState(false)

  const rename = (): void => {
    const next = title.trim()
    if (!next || next === voice.title) { setRenaming(false); setTitle(voice.title); return }
    setSaving(true)
    getApi().longform.renameVoice(voice.name, next).then(
      (list) => { useVoicesStore.getState().applyVoices(list); setRenaming(false) },
      (err) => onError(errorMessage(err, `Could not rename ${voice.title}.`))
    ).finally(() => setSaving(false))
  }

  return (
    <li className="glass-tile space-y-2.5 rounded-2xl p-3" aria-label={voice.title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {renaming ? (
          <form className="flex min-w-0 flex-1 items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); rename() }}>
            <TextInput
              aria-label={`New name for ${voice.title}`}
              value={title}
              maxLength={VOICE_LIMITS.title}
              autoFocus
              inputSize="sm"
              className="min-w-0 max-w-xs flex-1"
              onChange={(event) => setTitle(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') { setRenaming(false); setTitle(voice.title) } }}
            />
            <Button type="submit" size="sm" iconOnly aria-label="Save name" tooltip="Save name" loading={saving} icon={<Check className="h-3.5 w-3.5" />} />
            <Button size="sm" variant="ghost" iconOnly aria-label="Cancel rename" tooltip="Cancel" icon={<X className="h-3.5 w-3.5" />} onClick={() => { setRenaming(false); setTitle(voice.title) }} />
          </form>
        ) : (
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-semibold text-ink">{voice.title}</span>
            <Badge tone={voice.kind === 'designed' ? 'accent' : 'neutral'}>{voice.kind === 'designed' ? 'Designed' : 'Copied from a file'}</Badge>
          </span>
        )}
        {!renaming && (
          <span className="flex items-center gap-1">
            <Button size="sm" variant="ghost" iconOnly aria-label={`Rename ${voice.title}`} tooltip="Rename" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setRenaming(true)} />
            <Button size="sm" variant="ghost" iconOnly aria-label={`Delete ${voice.title}`} tooltip="Delete" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={onDelete} />
          </span>
        )}
      </div>

      <div className="grid gap-2 md:grid-cols-2">
        <div className="space-y-1">
          <p className="text-2xs text-ink-subtle">Reference clip{voice.seconds !== null && <> · <span className="font-mono tabular">{lengthLabel(voice.seconds)}</span></>}</p>
          {voice.file
            ? <audio controls preload="metadata" src={localFileUrl(voice.file)} aria-label={`Clip of ${voice.title}`} className="h-9 w-full" />
            : <p className="text-xs text-warning">The clip (ref.wav) is missing.</p>}
        </div>
        {voice.preview && (
          <div className="space-y-1">
            <p className="text-2xs text-ink-subtle">Test sentence, read by the Base model</p>
            <audio controls preload="metadata" src={localFileUrl(voice.preview)} aria-label={`Test sentence in ${voice.title}`} className="h-9 w-full" />
          </div>
        )}
      </div>

      {voice.advice && <Callout tone="warning">{voice.advice}</Callout>}

      <div className="space-y-1 text-xs">
        {voice.text ? <p className="leading-relaxed text-ink-muted" data-selectable>&ldquo;{voice.text}&rdquo;</p> : <p className="text-warning">The words (ref.txt) are missing, so this voice can’t be used.</p>}
        {voice.description && <p className="leading-relaxed text-ink-subtle" data-selectable>{voice.description}</p>}
        <p className="flex flex-wrap gap-x-3 text-ink-faint">
          {voice.sourceName && <span>From {voice.sourceName}</span>}
          {voice.createdAt && <span>Saved {shortDate(voice.createdAt)}</span>}
          <span className="font-mono">{voice.name}</span>
        </p>
      </div>
    </li>
  )
}
