import { useCallback, useEffect, useState } from 'react'
import { FolderOpen, ImageOff, Library, Play, RefreshCw, Youtube } from 'lucide-react'
import type { LibraryEntry } from '../../shared/longform-final'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, formatTimecode, localFileUrl } from '../lib/utils'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { EmptyState } from '../components/ui/EmptyState'
import { Skeleton } from '../components/ui/Skeleton'
import { PlayerDialog } from './PlayerDialog'
import { shortDate } from './format'
import { useLibraryStore } from './use-library-store'

/** Library: every finished long-form video, with its final video, folder and YouTube files. */
export function LongformLibraryPage({ onOpenYoutube }: { onOpenYoutube: (videoId: string) => void }): React.JSX.Element {
  const entries = useLibraryStore((s) => s.entries)
  const error = useLibraryStore((s) => s.error)
  const loading = useLibraryStore((s) => s.loading)
  const [playing, setPlaying] = useState<LibraryEntry | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    void useLibraryStore.getState().load()
    // A video that finishes while this page is open shows up without a refresh.
    let timer = 0
    const off = getApi().longform.onVideoChanged(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void useLibraryStore.getState().load(), 600)
    })
    return () => { off(); window.clearTimeout(timer) }
  }, [])

  const closePlayer = useCallback(() => setPlaying(null), [])

  const showInFolder = (entry: LibraryEntry): void => {
    setActionError(null)
    const call = entry.final ? getApi().shell.showItemInFolder(entry.final) : getApi().longform.openVideoFolder(entry.id)
    call.then(
      (ok) => { if (!ok) setActionError(`Could not show ${entry.title} in its folder. The file may be missing.`) },
      (err) => setActionError(`Could not show ${entry.title} in its folder: ${errorMessage(err, 'that did not work.')}`)
    )
  }

  return (
    <Page width="wide">
      <PageHeader
        eyebrow="Long-form"
        title="Library"
        description="Finished videos."
        className="items-center"
        actions={<Button variant="ghost" iconOnly aria-label="Refresh the Library" tooltip="Refresh the Library" disabled={loading} icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />} onClick={() => void useLibraryStore.getState().load()} />}
      />

      <div className="mt-4 space-y-3">
        {error && (
          <Callout tone="danger" title="Could not load the Library" action={<Button size="sm" onClick={() => void useLibraryStore.getState().load()}>Try again</Button>}>
            {error}
          </Callout>
        )}
        {actionError && <Callout tone="danger" onDismiss={() => setActionError(null)}>{actionError}</Callout>}

        {entries === null ? (
          !error && (
            <div role="status" aria-label="Loading the Library" className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
              {Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-60 rounded-2xl" />)}
            </div>
          )
        ) : entries.length === 0 ? (
          <EmptyState icon={<Library />} title="No finished videos yet" description="Finished videos show here once their Review phase makes the final video." />
        ) : (
          <ul className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }} aria-label="Finished videos">
            {entries.map((entry) => (
              <LibraryCard key={entry.id} entry={entry} onPlay={() => setPlaying(entry)} onShowInFolder={() => showInFolder(entry)} onOpenYoutube={() => onOpenYoutube(entry.id)} />
            ))}
          </ul>
        )}
      </div>

      {playing?.final && <PlayerDialog title={playing.title} file={playing.final} onShowInFolder={() => showInFolder(playing)} onClose={closePlayer} />}
    </Page>
  )
}

function LibraryCard({ entry, onPlay, onShowInFolder, onOpenYoutube }: {
  entry: LibraryEntry
  onPlay: () => void
  onShowInFolder: () => void
  onOpenYoutube: () => void
}): React.JSX.Element {
  const [thumbFailed, setThumbFailed] = useState(false)
  useEffect(() => setThumbFailed(false), [entry.thumbnail])
  const when = entry.finishedAt ?? entry.createdAt
  const finished = shortDate(when)
  const canPlay = entry.final !== null

  return (
    <li>
      <article className="glass group relative isolate flex h-full flex-col rounded-2xl p-1.5 transition-[transform,box-shadow] duration-300 ease-out hover:-translate-y-0.5 hover:shadow-[inset_0_1px_0_rgb(255_255_255/0.1),0_0_0_1px_rgb(255_255_255/0.08),0_24px_48px_-20px_rgb(0_0_0/0.75)]">
        <div className="relative aspect-video overflow-hidden rounded-xl bg-black/40 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.06)]">
          {entry.thumbnail && !thumbFailed ? (
            <img
              src={localFileUrl(entry.thumbnail)}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={() => setThumbFailed(true)}
              className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.03]"
            />
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-ink-subtle">
              <ImageOff className="h-6 w-6" aria-hidden />
              <span className="text-xs">No thumbnail</span>
            </div>
          )}

          {/* The media is the play button. */}
          <button
            type="button"
            disabled={!canPlay}
            onClick={onPlay}
            aria-label={canPlay ? `Play ${entry.title}` : `${entry.title} has no final video`}
            className="absolute inset-0 flex items-center justify-center focus-visible:[outline-offset:-3px] disabled:cursor-not-allowed"
          >
            {canPlay && (
              <span className="glass-chip flex h-11 w-11 scale-90 items-center justify-center rounded-full text-white opacity-0 transition-[opacity,transform] duration-300 ease-spring group-focus-within:opacity-100 group-hover:scale-100 group-hover:opacity-100">
                <Play className="ml-0.5 h-5 w-5" fill="currentColor" />
              </span>
            )}
          </button>

          <div className="absolute right-2 top-2 z-10 flex items-center gap-1 opacity-0 transition-opacity duration-200 group-focus-within:opacity-100 group-hover:opacity-100">
            <Button size="sm" variant="secondary" iconOnly aria-label={`Show ${entry.title} in its folder`} tooltip="Show in folder" icon={<FolderOpen className="h-3.5 w-3.5" />} onClick={onShowInFolder} />
            <Button size="sm" variant="secondary" iconOnly aria-label={`YouTube files for ${entry.title}`} tooltip={entry.youtube.enabled ? (entry.youtube.ready ? 'YouTube files' : 'YouTube files: not made yet') : 'YouTube files: off'} icon={<Youtube className="h-3.5 w-3.5" />} onClick={onOpenYoutube} />
          </div>

          {entry.seconds !== null && (
            <span className="glass-chip pointer-events-none absolute bottom-2 left-2 z-10 rounded-full px-1.5 py-px font-mono text-2xs tabular text-white/95">
              {formatTimecode(entry.seconds * 1000)}
            </span>
          )}
        </div>

        <div className="px-2 pb-2 pt-3">
          <h3 className="line-clamp-2 text-sm font-medium leading-[18px] text-ink" title={entry.title}>{entry.title}</h3>
          <p className="mt-1.5 truncate text-2xs text-ink-subtle">
            {finished && <span className="font-mono tabular">{finished}</span>}
            {finished && ' · '}
            <span className={entry.approved ? 'text-ink-muted' : undefined}>{entry.approved ? 'Approved' : 'Not approved yet'}</span>
          </p>
        </div>
      </article>
    </li>
  )
}
