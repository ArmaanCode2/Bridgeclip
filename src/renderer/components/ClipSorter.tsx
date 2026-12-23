import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ArrowUp, Check, Trash2, TrendingUp, Volume2, VolumeX, X } from 'lucide-react'
import { cn, formatTimecode, localFileUrl } from '../lib/utils'
import { isTopDialog } from '../lib/navigation'
import { clipFilePath } from '../lib/thumbnails'
import { actionFor, clipKey, firstOpen, pickedBy, saveChoices, savedChoices, type Choice, type Choices, type SortAction } from '../lib/clip-sorting'
import type { ClipArtifact } from '../store/use-job-store'
import { Badge } from './ui/Badge'
import { Button } from './ui/Button'
import { Dialog } from './ui/Dialog'
import { ProgressBar } from './ui/ProgressBar'

interface ClipSorterProps {
  /** In the order they are shown in the list. */
  clips: ClipArtifact[]
  /** The run's folder: the choices are remembered for it. */
  run: string
  vertical: boolean
  onClose: () => void
  /** Selects the kept clips in the list, where Post, Export and Add to automation are. */
  onKeep: (indices: number[]) => void
  /** Asks to delete the skipped ones. */
  onDeleteSkipped?: (indices: number[]) => void
}

const titleOf = (clip: ClipArtifact): string => clip.summary || `Clip ${clip.clip_index + 1}`

function Key({ children, label }: { children: React.ReactNode; label: string }): React.JSX.Element {
  return <kbd aria-label={label} className="inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-black/30 px-1 font-mono text-2xs text-ink-muted shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)]">{children}</kbd>
}

/** One clip at a time, playing with sound: keep it or skip it with the arrow keys. Nothing is deleted or sent from here. */
export function ClipSorter({ clips, run, vertical, onClose, onKeep, onDeleteSkipped }: ClipSorterProps): React.JSX.Element {
  // The list as it was when sorting began: a refresh behind the dialog must not move the clip being watched.
  const [items] = useState(clips)
  const [choices, setChoices] = useState<Choices>(() => savedChoices(run))
  const [index, setIndex] = useState(() => firstOpen(items, choices))
  const [muted, setMuted] = useState(false)
  const [paused, setPaused] = useState(false)
  const [failed, setFailed] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const clip = items[index]
  const next = items[index + 1]
  const kept = pickedBy(items, choices, 'keep')
  const skipped = pickedBy(items, choices, 'skip')

  const go = useCallback((to: number): void => {
    setIndex(Math.max(0, Math.min(items.length, to)))
    setPaused(false)
    setFailed(false)
    // Off the button that was clicked, so Space plays or pauses the next clip instead of pressing it again.
    panel.current?.focus()
  }, [items.length])

  const choose = useCallback((choice: Choice): void => {
    if (!clip) return
    const made = { ...choices, [clipKey(clip)]: choice }
    setChoices(made)
    saveChoices(run, made)
    go(index + 1)
  }, [choices, clip, go, index, run])

  const startAgain = (): void => {
    // Only this list's clips: choices about others in the run stay.
    const left = { ...choices }
    for (const item of items) delete left[clipKey(item)]
    setChoices(left)
    saveChoices(run, left)
    go(0)
  }

  const togglePlay = useCallback((): void => {
    const player = video.current
    if (!player) return
    if (player.paused) {
      player.play().catch((err: unknown) => {
        // The next clip, or a pause, came before this one had started: nothing is wrong with the file.
        if (!(err instanceof DOMException && err.name === 'AbortError')) setFailed(true)
      })
    }
    else player.pause()
  }, [])

  const act = useCallback((action: SortAction): void => {
    if (action === 'close') onClose()
    else if (action === 'back') go(index - 1)
    else if (action === 'play') togglePlay()
    else choose(action)
  }, [choose, go, index, onClose, togglePlay])

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panel.current?.focus()
    return () => previous?.focus()
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // A notice opened over this one, such as the Gemini limit: every key is for it, Tab and Escape too (BUG-322).
      if (!isTopDialog(panel.current)) return
      const action = actionFor(event)
      if (!action) {
        if (event.key !== 'Tab') return
        // Tab stays inside the dialog.
        const stops = [...(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])]
        if (!stops.length) return
        const at = stops.indexOf(document.activeElement as HTMLElement)
        if (event.shiftKey ? at <= 0 : at === stops.length - 1) {
          event.preventDefault()
          stops[event.shiftKey ? stops.length - 1 : 0].focus()
        }
        return
      }
      // Space presses the button that has the focus, as everywhere.
      if (action === 'play' && document.activeElement instanceof HTMLButtonElement) return
      event.preventDefault()
      event.stopPropagation()
      // A key held down decides one clip, not the whole list.
      if (event.repeat) return
      act(action)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [act])

  const before = clip ? choices[clipKey(clip)] : undefined

  return (
    <Dialog ref={panel} aria-label="Keep or skip clips" onBackdropMouseDown={onClose} panelClassName={vertical ? 'max-w-3xl' : 'max-w-4xl'}>
      <div className="flex items-center gap-3 px-4 pb-2 pt-3">
        <h2 className="text-base font-semibold text-ink">Keep or skip</h2>
        <span className="font-mono text-xs tabular text-ink-muted" aria-live="polite">{Math.min(index + 1, items.length)} of {items.length}</span>
        <span className="text-xs text-ink-subtle">{kept.length} kept, {skipped.length} skipped</span>
        <div className="ml-auto flex items-center gap-1">
          <Button size="sm" variant="ghost" iconOnly aria-label={muted ? 'Turn the sound on' : 'Turn the sound off'} icon={muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />} onClick={() => { setMuted((value) => !value); panel.current?.focus() }} />
          <Button size="sm" variant="ghost" iconOnly aria-label="Close" icon={<X className="h-3.5 w-3.5" />} onClick={onClose} />
        </div>
      </div>
      <div className="px-4"><ProgressBar value={items.length ? (Math.min(index, items.length) / items.length) * 100 : 0} /></div>

      {clip ? (
        <div className={cn('flex min-h-0 gap-4 p-4', vertical ? 'flex-row items-stretch' : 'flex-col')}>
          <div className={cn('relative shrink-0 overflow-hidden rounded-xl bg-black', vertical ? 'aspect-[9/16] h-[min(70vh,640px)]' : 'aspect-video max-h-[55vh] w-full')}>
            {failed ? (
              <p role="alert" className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-ink-muted">This clip can’t be played. Its file may be missing.</p>
            ) : (
              <video ref={video} key={clip.s3_url} src={localFileUrl(clipFilePath(clip.s3_url))} autoPlay loop playsInline muted={muted} onClick={togglePlay}
                onPlay={() => setPaused(false)} onPause={() => setPaused(true)} onError={() => setFailed(true)} aria-label={titleOf(clip)} className="absolute inset-0 h-full w-full object-contain" />
            )}
            {paused && !failed && <span className="glass-chip pointer-events-none absolute bottom-2 left-2 rounded-full px-2 py-0.5 text-2xs text-white">Paused</span>}
          </div>
          {/* The next clip is read ahead, so it starts at once. */}
          {next && <video key={next.s3_url} src={localFileUrl(clipFilePath(next.s3_url))} preload="auto" muted className="hidden" aria-hidden />}

          <div className="flex min-w-0 flex-1 flex-col">
            <h3 className="text-lg font-medium leading-snug text-ink" data-selectable>{titleOf(clip)}</h3>
            <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
              <span className="inline-flex items-center gap-1 font-mono tabular" title="Virality score"><TrendingUp className="h-3 w-3 text-brand-gold" />{(clip.virality_score * 10).toFixed(1)}</span>
              <span className="font-mono tabular">{formatTimecode(clip.duration_ms)}</span>
              <span className="font-mono tabular text-ink-subtle" title="Position in the source video">{formatTimecode(clip.start_time_ms)} – {formatTimecode(clip.end_time_ms)}</span>
            </p>
            {before && <div className="mt-3"><Badge tone={before === 'keep' ? 'success' : 'neutral'}>{before === 'keep' ? 'Kept' : 'Skipped'}</Badge></div>}
            <div className="mt-auto space-y-3 pt-6">
              <div className="flex gap-2">
                <Button size="lg" className="flex-1" icon={<ArrowLeft className="h-4 w-4" />} aria-keyshortcuts="ArrowLeft" onClick={() => choose('skip')}>Skip</Button>
                <Button size="lg" className="flex-1" variant="primary" trailingIcon={<ArrowRight className="h-4 w-4" />} aria-keyshortcuts="ArrowRight" onClick={() => choose('keep')}>Keep</Button>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-2xs text-ink-subtle">
                <Button size="sm" variant="ghost" disabled={index === 0} icon={<ArrowUp className="h-3.5 w-3.5" />} aria-keyshortcuts="ArrowUp" onClick={() => go(index - 1)}>Back one</Button>
                <span className="inline-flex items-center gap-1.5"><Key label="Space">Space</Key> plays or pauses</span>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="p-6 text-center">
          <h3 className="text-lg font-medium text-ink">All sorted: {kept.length} kept, {skipped.length} skipped</h3>
          <p className="mt-1.5 text-sm text-ink-muted">{kept.length > 0 ? 'Select the kept clips to post, export or add them to an automation.' : 'You kept none of these clips.'}</p>
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {kept.length > 0 && <Button variant="primary" icon={<Check className="h-3.5 w-3.5" />} onClick={() => onKeep(kept.map((item) => item.clip_index))}>Select {kept.length === 1 ? 'the kept clip' : `the ${kept.length} kept clips`}</Button>}
            {skipped.length > 0 && onDeleteSkipped && <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => onDeleteSkipped(skipped.map((item) => item.clip_index))}>Delete {skipped.length === 1 ? 'the skipped clip' : `the ${skipped.length} skipped clips`}…</Button>}
            <Button variant="ghost" onClick={startAgain}>Sort again</Button>
          </div>
        </div>
      )}
    </Dialog>
  )
}
