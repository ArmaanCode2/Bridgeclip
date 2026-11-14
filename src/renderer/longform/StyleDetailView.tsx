import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderOpen, ImageOff, Play, Trash2 } from 'lucide-react'
import type { StyleCharacter, StyleSummary } from '../../shared/longform-look'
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
import { Skeleton } from '../components/ui/Skeleton'
import { Checkerboard, MediaImage, Swatch, useExclusiveAudio } from './look-shared'
import { shortDate } from './format'
import { useStylesStore } from './use-styles-store'

/** One channel style in full: palette, fonts, the sample, every character and the narrator's voice. */
export function StyleDetailView({ name, onNewVideo }: { name: string; onNewVideo: (styleName: string) => void }): React.JSX.Element {
  const styles = useStylesStore((s) => s.styles)
  const loadError = useStylesStore((s) => s.error)
  const style = styles?.find((entry) => entry.name === name) ?? null
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])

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
    <Page width="default">
      <PageHeader
        leading={back}
        eyebrow="Style"
        title={style.title}
        description={style.direction || undefined}
        actions={
          <>
            <Button variant="primary" disabled={busy !== null} onClick={() => onNewVideo(style.name)}>New video with this style</Button>
            <Button icon={<FolderOpen className="h-3.5 w-3.5" />} loading={busy === 'folder'} disabled={busy !== null} onClick={openFolder}>Open folder</Button>
            <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} loading={busy === 'delete'} disabled={busy !== null} onClick={askDelete}>Delete style</Button>
          </>
        }
      />

      <div ref={rootRef} className="mt-4 space-y-3">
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
            <PanelHeader title="Sample image" description="What this style looks like." />
            <div className="aspect-video overflow-hidden rounded-xl bg-black/30">
              {style.sample ? (
                <MediaImage file={style.sample} alt={`Sample image for ${style.title}`} />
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
              <PanelHeader title="Fonts" />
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

            <VoicePanel style={style} />
          </div>
        </div>

        <Panel>
          <PanelHeader title="Palette" description="Each colour, what it is for, and its shadow." />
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
              {style.characters.map((character) => <CharacterBlock key={character.id} character={character} />)}
            </div>
          )}
        </Panel>
      </div>
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </Page>
  )
}

function VoicePanel({ style }: { style: StyleSummary }): React.JSX.Element {
  const { file, text, description } = style.voice
  return (
    <Panel>
      <PanelHeader title="Voice" description="The narrator's reference clip. Every video that uses this style is read to match it." />
      {file ? (
        <div className="mt-3 flex items-center gap-2">
          <Play className="h-3.5 w-3.5 shrink-0 text-ink-subtle" aria-hidden />
          <audio controls preload="metadata" src={localFileUrl(file)} aria-label={`Voice clip for ${style.title}`} className="h-10 w-full" />
        </div>
      ) : (
        <p className="mt-3 text-xs text-ink-subtle">There is no voice clip yet.</p>
      )}
      {(text || description) && (
        <div className="mt-3 space-y-1.5 text-xs">
          {text && <p className="leading-relaxed text-ink-muted" data-selectable>&ldquo;{text}&rdquo;</p>}
          {description && <p className="leading-relaxed text-ink-subtle" data-selectable>{description}</p>}
        </div>
      )}
    </Panel>
  )
}

function CharacterBlock({ character }: { character: StyleCharacter }): React.JSX.Element {
  return (
    <section aria-label={character.name} className="glass-tile rounded-2xl p-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h3 className="text-sm font-semibold text-ink">{character.name}</h3>
        <span className="font-mono text-2xs text-ink-subtle">{character.id}</span>
        {character.role && <span className="text-xs text-ink-muted">{character.role}</span>}
      </div>
      <div className="mt-2.5 grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))' }}>
        <figure className="space-y-1">
          <Checkerboard className="aspect-square rounded-xl">
            {character.sheet ? <MediaImage file={character.sheet} alt={`Character sheet of ${character.name}`} /> : (
              <div className="flex h-full items-center justify-center p-2 text-center text-2xs text-ink-subtle">No sheet</div>
            )}
          </Checkerboard>
          <figcaption className="px-1 text-2xs text-ink-subtle">Sheet</figcaption>
        </figure>
        {character.poses.map((pose) => (
          <figure key={pose.name} className="space-y-1">
            <Checkerboard className="aspect-square rounded-xl">
              <MediaImage file={pose.file} alt={`${character.name}, ${pose.name} pose`} />
            </Checkerboard>
            <figcaption className="truncate px-1 text-2xs text-ink-subtle" title={pose.name}>{pose.name}</figcaption>
          </figure>
        ))}
      </div>
      {character.poses.length === 0 && <p className="mt-2 text-xs text-ink-subtle"><Badge>No cut-out poses</Badge></p>}
    </section>
  )
}
