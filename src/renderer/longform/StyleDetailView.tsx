import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderOpen, ImageOff, ImagePlus, MessageSquarePlus, Mic, Play, Trash2 } from 'lucide-react'
import type { StyleCharacter, StyleSummary } from '../../shared/longform-look'
import { VOICE_LIMITS } from '../../shared/longform-voices'
import { getApi } from '../lib/ipc'
import { errorMessage, localFileUrl } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { TextInput } from '../components/ui/Field'
import { Select } from '../components/ui/Select'
import { Skeleton } from '../components/ui/Skeleton'
import { Checkerboard, MediaImage, Swatch, useExclusiveAudio } from './look-shared'
import { Style3dPanel, StyleApplyPanel, StyleBoardPanel, StyleChatPanel, StyleKitPanel, StyleVersionsPanel, type ChatDraft } from './StyleWorkspace'
import { shortDate } from './format'
import { useStylesStore } from './use-styles-store'
import { useVoicesStore } from './use-voices-store'

/** One channel style in full: palette, fonts, the sample, every character and the narrator's voice. */
export function StyleDetailView({ name, onNewVideo }: { name: string; onNewVideo: (styleName: string) => void }): React.JSX.Element {
  const styles = useStylesStore((s) => s.styles)
  const loadError = useStylesStore((s) => s.error)
  const loadedAt = useStylesStore((s) => s.loadedAt)
  const style = styles?.find((entry) => entry.name === name) ?? null
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])
  // The Style workspace (Next plan, Phase 3): a reply being written locks the board, versions and Delete.
  const [chatRunning, setChatRunning] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const styleChanged = useCallback(() => {
    setRefresh((count) => count + 1)
    void useStylesStore.getState().load()
  }, [])
  // Redo just this (Next plan, Phase 8): a starting message in the chat box, edited and sent by the person.
  const [chatDraft, setChatDraft] = useState<ChatDraft | null>(null)
  const askChat = useCallback((text: string) => setChatDraft({ text, key: Date.now() }), [])

  useEffect(() => { void useStylesStore.getState().load() }, [name])
  useExclusiveAudio(rootRef, style !== null)

  const back = <BackLink label="All styles" onClick={() => useStylesStore.getState().selectStyle(null)} />

  if (!style) {
    return (
      <Page width="default">
        <PageHeader leading={back} eyebrow="Style" title={name} />
        <div className="mt-4 space-y-3">
          {styles !== null ? (
            <Callout tone="warning" title="This style is not in your library">
              It may have been deleted, or the Style phase has not finished making it yet.
            </Callout>
          ) : loadError ? (
            <Callout tone="danger" title="Could not open this style" action={<Button size="sm" onClick={() => void useStylesStore.getState().load()}>Try again</Button>}>{loadError}</Callout>
          ) : (
            <div role="status" aria-label="Loading style" className="space-y-2">
              <Skeleton className="h-24 rounded-3xl" />
              <Skeleton className="h-64 rounded-3xl" />
            </div>
          )}
        </div>
      </Page>
    )
  }

  const openFolder = (): void => {
    setError(null)
    setBusy('folder')
    getApi().longform.openStyleFolder(style.name).then(
      (ok) => { if (!ok) setError('The style folder could not be opened. It may have been moved.') },
      (err) => setError(errorMessage(err, 'Could not open the style folder.'))
    ).finally(() => setBusy(null))
  }

  const pickSamplePicture = (): void => {
    setBusy('picture')
    setError(null)
    getApi().longform.setSamplePicture(style.name).then(
      (list) => { if (list) { useStylesStore.getState().applyStyles(list); styleChanged() } },
      (err) => setError(errorMessage(err, 'Could not use that picture.'))
    ).finally(() => setBusy(null))
  }

  const askDelete = (): void => {
    setConfirm({
      title: `Delete ${style.title}?`,
      body: 'This removes the style from your library. Videos made with it keep their own copies, so they are not affected.',
      confirmLabel: 'Delete style',
      onConfirm: () => {
        setBusy('delete')
        setError(null)
        getApi().longform.deleteStyle(style.name).then(
          (list) => {
            const store = useStylesStore.getState()
            store.applyStyles(list)
            store.selectStyle(null)
          },
          (err) => { setError(errorMessage(err, 'Could not delete this style.')); setBusy(null) }
        )
      }
    })
  }

  return (
    <Page width="wide">
      <PageHeader
        leading={back}
        eyebrow="Style"
        title={style.title}
        description={style.direction || undefined}
        actions={
          <>
            <Button variant="primary" disabled={busy !== null || chatRunning} onClick={() => onNewVideo(style.name)}>New video with this style</Button>
            <Button icon={<FolderOpen className="h-3.5 w-3.5" />} loading={busy === 'folder'} disabled={busy !== null} onClick={openFolder}>Open folder</Button>
            <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} loading={busy === 'delete'} disabled={busy !== null || chatRunning}
              tooltip={chatRunning ? 'Wait for the chat’s reply to finish' : undefined} onClick={askDelete}>
              Delete style
            </Button>
          </>
        }
      />

      <div className="mt-4 grid gap-3 xl:grid-cols-[minmax(0,1.5fr)_minmax(360px,1fr)]">
      <div ref={rootRef} className="min-w-0 space-y-3">
        {error && <Callout tone="danger" onDismiss={() => setError(null)}>{error}</Callout>}
        {!style.complete && (
          <Callout tone="warning" title="This style is not complete">
            {style.problems.length > 0 ? (
              <ul className="list-disc space-y-0.5 pl-4">{style.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
            ) : 'Some of the files a style needs are missing.'}
          </Callout>
        )}

        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-subtle">
          <span>Used by <span className="font-mono tabular text-ink-muted">{style.usedBy}</span> {style.usedBy === 1 ? 'video' : 'videos'}</span>
          <span className="font-mono tabular">{style.name}</span>
          {style.createdAt && <span>Made {shortDate(style.createdAt)}</span>}
        </p>

        <div className="grid gap-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          <Panel className="space-y-3">
            <PanelHeader title="Sample image" description="What this style looks like." action={
              <div className="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" icon={<ImagePlus className="h-3.5 w-3.5" />} loading={busy === 'picture'} disabled={busy !== null || chatRunning} tooltip="A 16:9 picture of yours becomes the sample, with no AI cost" onClick={pickSamplePicture}>Use my picture</Button>
                <RedoButton what="the sample" disabled={chatRunning} onClick={() => askChat('Redo the style sample (refs/style-sample.png): ')} />
              </div>
            } />
            <div className="aspect-video overflow-hidden rounded-xl bg-black/30">
              {style.sample ? (
                <MediaImage file={style.sample} version={loadedAt} alt={`Sample image for ${style.title}`} />
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-1 text-ink-subtle">
                  <ImageOff className="h-5 w-5" aria-hidden />
                  <span className="text-xs">No sample image</span>
                </div>
              )}
            </div>
          </Panel>

          <div className="space-y-3">
            <Panel>
              <PanelHeader title="Fonts" action={<RedoButton what="the fonts" disabled={chatRunning} onClick={() => askChat('Change the fonts: ')} />} />
              {style.fonts.length === 0 ? (
                <p className="mt-3 text-xs text-ink-subtle">No fonts are listed.</p>
              ) : (
                <ul className="mt-3 space-y-1.5" aria-label="Fonts">
                  {style.fonts.map((font) => (
                    <li key={`${font.role}-${font.family}`} className="glass-tile flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded-xl px-3 py-2">
                      <span className="text-sm text-ink">{font.family}</span>
                      <span className="flex items-baseline gap-2 text-xs text-ink-subtle">
                        {font.role}
                        {font.weights.length > 0 && <span className="font-mono tabular">{font.weights.join(', ')}</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            <VoicePanel style={style} locked={chatRunning} />
          </div>
        </div>

        <Panel>
          <PanelHeader title="Palette" description="Each colour, what it is for, and its shadow." action={<RedoButton what="the palette" disabled={chatRunning} onClick={() => askChat('Change the palette: ')} />} />
          {style.palette.length === 0 ? (
            <p className="mt-3 text-xs text-ink-subtle">No palette is listed.</p>
          ) : (
            <ul className="mt-3 space-y-1.5" aria-label="Palette">
              {style.palette.map((colour) => (
                <li key={colour.key} className="glass-tile flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl px-3 py-2">
                  <Swatch hex={colour.hex} label={colour.key} size="md" />
                  <span className="w-28 min-w-0 shrink-0">
                    <span className="block truncate text-sm text-ink">{colour.key}</span>
                    <span className="block truncate text-2xs text-ink-subtle">{colour.role}</span>
                  </span>
                  <span className="w-20 shrink-0 font-mono text-xs tabular text-ink-muted">{colour.hex}</span>
                  <span className="flex w-28 shrink-0 items-center gap-2">
                    {colour.shadow ? (
                      <>
                        <Swatch hex={colour.shadow} label={`${colour.key} shadow`} />
                        <span className="font-mono text-xs tabular text-ink-muted">{colour.shadow}</span>
                      </>
                    ) : <span className="text-xs text-ink-faint" aria-label="No shadow">-</span>}
                  </span>
                  <span className="min-w-[160px] flex-1 text-xs leading-relaxed text-ink-muted" data-selectable>{colour.use}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel>
          <PanelHeader title="Characters" description="The sheet and every cut-out pose, on a checkerboard so the edges show." />
          {style.characters.length === 0 ? (
            <p className="mt-3 text-xs text-ink-subtle">This style has no characters.</p>
          ) : (
            <div className="mt-3 space-y-4">
              {style.characters.map((character) => <CharacterBlock key={character.id} character={character} version={loadedAt} chatRunning={chatRunning} onRedo={() => askChat(`Redo the character ${character.name} (${character.id}): `)} />)}
            </div>
          )}
        </Panel>

        <StyleBoardPanel name={style.name} locked={chatRunning} refresh={refresh} onChanged={styleChanged} />
        <StyleKitPanel name={style.name} locked={chatRunning} refresh={refresh} onChanged={styleChanged} />
        <Style3dPanel style={style} version={loadedAt} locked={chatRunning} onChanged={styleChanged} />
        <StyleVersionsPanel name={style.name} locked={chatRunning} refresh={refresh} onChanged={styleChanged} />
        <StyleApplyPanel name={style.name} locked={chatRunning} />
      </div>
      <div className="min-w-0 xl:sticky xl:top-2 xl:self-start">
        <StyleChatPanel name={style.name} onChanged={styleChanged} onRunning={setChatRunning} draft={chatDraft} />
      </div>
      </div>
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </Page>
  )
}

/** `locked` while the chat is writing a reply: the voice is part of the style it is changing. */
function VoicePanel({ style, locked }: { style: StyleSummary; locked: boolean }): React.JSX.Element {
  const { file, text, description, preset, advice } = style.voice
  const voices = useVoicesStore((s) => s.voices)
  const [open, setOpen] = useState<'use' | 'save' | null>(null)
  const [choice, setChoice] = useState('')
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])

  useEffect(() => { if (open === 'use' && voices === null) void useVoicesStore.getState().load() }, [open, voices])

  const usable = (voices ?? []).filter((voice) => voice.file && voice.text)
  const chosen = usable.find((voice) => voice.name === choice) ?? null

  const askUse = (): void => {
    if (!chosen) return
    setConfirm({
      title: `Give ${style.title} the voice “${chosen.title}”?`,
      body: 'Its clip and words replace this style’s voice. Videos already made with this style keep their own voice.',
      confirmLabel: 'Use this voice',
      onConfirm: () => {
        setBusy(true)
        setError(null)
        getApi().longform.setStyleVoice(style.name, chosen.name).then(
          (list) => { useStylesStore.getState().applyStyles(list); setOpen(null) },
          (err) => setError(errorMessage(err, 'Could not change the voice.'))
        ).finally(() => setBusy(false))
      }
    })
  }

  const saveToVoices = (): void => {
    setBusy(true)
    setError(null)
    getApi().longform.saveStyleVoice(style.name, title).then(
      (list) => { useVoicesStore.getState().applyVoices(list); setSaved(title.trim()); setOpen(null); setTitle('') },
      (err) => setError(errorMessage(err, 'Could not save the voice.'))
    ).finally(() => setBusy(false))
  }

  return (
    <Panel>
      <PanelHeader title="Voice" description="The narrator's reference clip. Every video that uses this style is read to match it." />
      {file ? (
        <div className="mt-3 flex items-center gap-2">
          <Play className="h-3.5 w-3.5 shrink-0 text-ink-subtle" aria-hidden />
          <audio key={`${file}:${style.voice.version ?? ''}`} controls preload="metadata" src={localFileUrl(file)} aria-label={`Voice clip for ${style.title}`} className="h-10 w-full" />
        </div>
      ) : (
        <p className="mt-3 text-xs text-ink-subtle">There is no voice clip yet. The first Voice phase with this style designs one, or give it a saved voice.</p>
      )}
      {advice && <Callout tone="warning" className="mt-3">{advice}</Callout>}
      {(text || description || preset) && (
        <div className="mt-3 space-y-1.5 text-xs">
          {preset && <p className="text-ink-subtle">From the saved voice <span className="text-ink-muted">{preset.title}</span></p>}
          {text && <p className="leading-relaxed text-ink-muted" data-selectable>&ldquo;{text}&rdquo;</p>}
          {description && <p className="leading-relaxed text-ink-subtle" data-selectable>{description}</p>}
        </div>
      )}

      {error && <Callout tone="danger" className="mt-3" onDismiss={() => setError(null)}>{error}</Callout>}
      {saved && <Callout tone="success" className="mt-3" onDismiss={() => setSaved(null)}>Saved to Voices as {saved}.</Callout>}

      {open === 'use' ? (
        <div className="mt-3 space-y-2">
          {voices !== null && usable.length === 0 ? (
            <p className="text-xs text-ink-subtle">There are no saved voices yet. Make one on Styles → Voices.</p>
          ) : (
            <Select
              aria-label="Saved voice"
              value={choice}
              options={usable.map((voice) => ({ value: voice.name, label: voice.title, detail: voice.kind === 'designed' ? 'Designed' : 'Copied from a file' }))}
              placeholder={voices === null ? 'Loading voices…' : 'Choose a saved voice'}
              disabled={busy || voices === null}
              onChange={setChoice}
            />
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" loading={busy} disabled={!chosen || locked} onClick={askUse}>Use this voice</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(null)}>Cancel</Button>
          </div>
        </div>
      ) : open === 'save' ? (
        <form className="mt-3 space-y-2" onSubmit={(event) => { event.preventDefault(); if (title.trim()) saveToVoices() }}>
          <TextInput aria-label="Name for the saved voice" value={title} maxLength={VOICE_LIMITS.title} placeholder={`${style.title} narrator`} autoFocus disabled={busy} onChange={(event) => setTitle(event.target.value)} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!title.trim()}>Save to Voices</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(null)}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" icon={<Mic className="h-3.5 w-3.5" />} disabled={locked} tooltip={locked ? 'Wait for the chat’s reply to finish' : undefined} onClick={() => { setError(null); setSaved(null); setOpen('use') }}>Use a saved voice</Button>
          {file && text && <Button size="sm" variant="ghost" onClick={() => { setError(null); setSaved(null); setOpen('save') }}>Save to Voices</Button>}
        </div>
      )}
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </Panel>
  )
}

/** Redo just this: puts a starting message in the chat box; nothing is sent until the person sends it. */
function RedoButton({ what, disabled, onClick }: { what: string; disabled: boolean; onClick: () => void }): React.JSX.Element {
  return (
    <Button size="sm" variant="ghost" icon={<MessageSquarePlus className="h-3.5 w-3.5" />} aria-label={`Redo ${what} with the chat`} disabled={disabled}
      tooltip={disabled ? 'Wait for the chat’s reply to finish' : `Starts a chat message about ${what}`} onClick={onClick}>
      Redo
    </Button>
  )
}

function CharacterBlock({ character, version, chatRunning, onRedo }: { character: StyleCharacter; version: number; chatRunning: boolean; onRedo: () => void }): React.JSX.Element {
  return (
    <section aria-label={character.name} className="glass-tile rounded-2xl p-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h3 className="text-sm font-semibold text-ink">{character.name}</h3>
        <span className="font-mono text-2xs text-ink-subtle">{character.id}</span>
        {character.role && <span className="text-xs text-ink-muted">{character.role}</span>}
        <span className="ml-auto"><RedoButton what={character.name} disabled={chatRunning} onClick={onRedo} /></span>
      </div>
      <div className="mt-2.5 grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))' }}>
        <figure className="space-y-1">
          <Checkerboard className="aspect-square rounded-xl">
            {character.sheet ? <MediaImage file={character.sheet} version={version} alt={`Character sheet of ${character.name}`} /> : (
              <div className="flex h-full items-center justify-center p-2 text-center text-2xs text-ink-subtle">No sheet</div>
            )}
          </Checkerboard>
          <figcaption className="px-1 text-2xs text-ink-subtle">Sheet</figcaption>
        </figure>
        {character.poses.map((pose) => (
          <figure key={pose.name} className="space-y-1">
            <Checkerboard className="aspect-square rounded-xl">
              <MediaImage file={pose.file} version={version} alt={`${character.name}, ${pose.name} pose`} />
            </Checkerboard>
            <figcaption className="truncate px-1 text-2xs text-ink-subtle" title={pose.name}>{pose.name}</figcaption>
          </figure>
        ))}
      </div>
      {character.poses.length === 0 && <p className="mt-2 text-xs text-ink-subtle"><Badge>No cut-out poses</Badge></p>}
    </section>
  )
}
