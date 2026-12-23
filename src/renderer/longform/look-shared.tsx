import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ExternalLink, Pause, Play } from 'lucide-react'
import type { LongformLink } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, localFileUrl } from '../lib/utils'
import { Button } from '../components/ui/Button'

/** Reads of a video's files are spaced at least this far apart while it changes many times a second. */
const REFRESH_MS = 1000

/** Seconds as m:ss.s, for cue times and starts: 0:07.4, 12:03.0. */
export function stamp(seconds: number): string {
  const tenths = Math.round(Math.max(0, seconds) * 10)
  const minutes = Math.floor(tenths / 600)
  const rest = (tenths % 600) / 10
  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`
}

/** A sound's length: "1.8 s" under a minute, "3:24" from a minute up. */
export function lengthLabel(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)} s`
  const total = Math.round(seconds)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** "-12.0 dB", "+3.0 dB". */
export function decibels(value: number): string {
  return `${value < 0 ? '−' : value > 0 ? '+' : ''}${Math.abs(value).toFixed(1)} dB`
}

/** The file name at the end of a path, for showing a reused file. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** An opaque, flat checkerboard (two translucent squares on a dark well, no gradients) for cut-outs. */
const CHECKER = `url("data:image/svg+xml,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16'><rect width='8' height='8' fill='white' fill-opacity='0.07'/><rect x='8' y='8' width='8' height='8' fill='white' fill-opacity='0.07'/></svg>"
)}")`

/** A transparent image shows on this, so its edges are visible. */
export function Checkerboard({ className, children }: { className?: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className={cn('overflow-hidden bg-black/40', className)} style={{ backgroundImage: CHECKER, backgroundSize: '16px 16px' }}>
      {children}
    </div>
  )
}

/** A picture from disk, lazy, with a plain note when the file will not load. */
export function MediaImage({ file, alt, className, version }: { file: string; alt: string; className?: string; version?: number }): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [file, version])
  if (failed) {
    return <div className="flex h-full min-h-[72px] w-full items-center justify-center p-2 text-center text-2xs text-ink-subtle">Could not load this image</div>
  }
  return (
    <img
      src={localFileUrl(file, version)}
      alt={alt}
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
      className={cn('block h-full w-full object-contain', className)}
    />
  )
}

/** One flat colour chip. The hex shows in Geist Mono on hover or focus. */
export function Swatch({ hex, label, size = 'sm' }: { hex: string; label: string; size?: 'sm' | 'md' }): React.JSX.Element {
  return (
    <span className="group/swatch relative inline-flex">
      <span
        tabIndex={0}
        role="img"
        aria-label={`${label} ${hex}`}
        className={cn('block rounded-full shadow-[inset_0_0_0_1px_rgb(255_255_255/0.22)]', size === 'md' ? 'h-6 w-6' : 'h-4 w-4')}
        style={{ backgroundColor: hex }}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-full bg-overlay px-2 py-0.5 font-mono text-2xs text-ink opacity-0 shadow-pop transition-opacity duration-150 group-focus-within/swatch:opacity-100 group-hover/swatch:opacity-100"
      >
        {label ? `${label} ` : ''}{hex}
      </span>
    </span>
  )
}

/** A flat colour square for a chapter's dominant colour. */
export function ColourDot({ hex, label }: { hex: string; label: string }): React.JSX.Element {
  return <span role="img" aria-label={`${label} ${hex}`} title={hex} className="inline-block h-3 w-3 shrink-0 rounded-[4px] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.22)]" style={{ backgroundColor: hex }} />
}

/**
 * Opens a Long-form link in the browser: a source, credit, library sound or Freesound page. Main looks
 * the address up from what the link names (BUG-020).
 */
export function openInBrowser(link: LongformLink): Promise<boolean> {
  return getApi().longform.openLink(link)
}

export interface SharedAudio {
  /** The key of what plays now, or null. */
  playing: string | null
  error: string | null
  clearError: () => void
  toggle: (key: string, file: string | null, label: string) => void
  /** Render this once, anywhere inside the view. */
  element: React.JSX.Element
}

/**
 * Starts `url` on a player. A new source, or a pause, before an earlier play() settles rejects that
 * earlier promise with AbortError: the newer request is the one playing, so it is not a failure (BUG-104).
 */
export function playFile(audio: Pick<HTMLAudioElement, 'src' | 'play'>, url: string, onFail: (err: unknown) => void): void {
  audio.src = url
  audio.play().catch((err: unknown) => {
    if (err instanceof DOMException && err.name === 'AbortError') return
    onFail(err)
  })
}

/** One hidden player behind many play buttons, so only one sound speaks at a time. */
export function useSharedAudio(): SharedAudio {
  const ref = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const playingRef = useRef<string | null>(null)
  const labelRef = useRef('')
  playingRef.current = playing

  useEffect(() => {
    const audio = ref.current
    return () => audio?.pause()
  }, [])

  const toggle = useCallback((key: string, file: string | null, label: string): void => {
    const audio = ref.current
    if (!audio || !file) return
    setError(null)
    if (playingRef.current === key) { audio.pause(); return }
    labelRef.current = label
    setPlaying(key)
    playFile(audio, localFileUrl(file), (err) => {
      setPlaying(null)
      setError(`Could not play ${label}: ${errorMessage(err, 'the file may be missing or not finished.')}`)
    })
  }, [])

  const element = (
    <audio
      ref={ref}
      className="hidden"
      onEnded={() => setPlaying(null)}
      onPause={() => setPlaying(null)}
      onError={() => {
        if (!playingRef.current) return
        setError(`Could not play ${labelRef.current}. The file may be missing or not finished.`)
        setPlaying(null)
      }}
    />
  )
  return { playing, error, clearError: () => setError(null), toggle, element }
}

/** Whatever starts playing inside `rootRef`, everything else there pauses. Leaving the view stops all. */
export function useExclusiveAudio(rootRef: RefObject<HTMLElement | null>, ready: boolean): void {
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onPlay = (event: Event): void => {
      for (const element of root.querySelectorAll('audio')) if (element !== event.target) element.pause()
    }
    root.addEventListener('play', onPlay, true)
    return () => {
      root.removeEventListener('play', onPlay, true)
      for (const element of root.querySelectorAll('audio')) element.pause()
    }
  }, [rootRef, ready])
}

interface VideoDataOptions {
  /** Changes whenever the phase changes state, so the files are read again. */
  signature: string
  /** Read again (at most once a second) whenever this video's files change. */
  watchFiles?: boolean
  /** Read again (at most once a second) whenever the runner's state changes. */
  watchRunner?: boolean
}

/** One of a video's views of its files: loading, the answer, the real error, and a way to read again. */
export function useVideoData<T>(
  videoId: string,
  fetcher: (videoId: string) => Promise<T>,
  failure: string,
  { signature, watchFiles = false, watchRunner = false }: VideoDataOptions
): { data: T | null; error: string | null; loading: boolean; reload: () => Promise<void> } {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)
  const lastRead = useRef(0)
  const timer = useRef(0)
  const fetchRef = useRef(fetcher)
  fetchRef.current = fetcher

  const reload = useCallback(async (): Promise<void> => {
    const mine = ++seq.current
    lastRead.current = Date.now()
    setLoading(true)
    try {
      const next = await fetchRef.current(videoId)
      if (mine === seq.current) { setData(next); setError(null) }
    } catch (err) {
      if (mine === seq.current) setError(errorMessage(err, failure))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [videoId, failure])

  useEffect(() => { void reload() }, [reload, signature])

  useEffect(() => {
    if (!watchFiles && !watchRunner) return
    const schedule = (): void => {
      if (timer.current) return
      const wait = Math.max(0, REFRESH_MS - (Date.now() - lastRead.current))
      timer.current = window.setTimeout(() => { timer.current = 0; void reload() }, wait)
    }
    const api = getApi().longform
    const offs: (() => void)[] = []
    if (watchFiles) offs.push(api.onVideoChanged(({ videoId: changed }) => { if (changed === videoId) schedule() }))
    if (watchRunner) offs.push(api.onRunner(() => schedule()))
    return () => { offs.forEach((off) => off()); window.clearTimeout(timer.current); timer.current = 0 }
  }, [videoId, watchFiles, watchRunner, reload])

  return { data, error, loading, reload }
}

export function PlayButton({ playing, file, label, onClick }: { playing: boolean; file: string | null; label: string; onClick: () => void }): React.JSX.Element {
  return (
    <Button
      size="sm"
      variant="secondary"
      iconOnly
      aria-label={`${playing ? 'Pause' : 'Play'} ${label}`}
      aria-pressed={playing}
      disabled={!file}
      tooltip={file ? undefined : 'The file is missing'}
      icon={playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
      onClick={onClick}
    />
  )
}

/** `url` decides whether there is a page to open; `link` is what main is asked to open (BUG-020). */
export function SourceLink({ url, link, label }: { url: string; link: LongformLink; label: string }): React.JSX.Element | null {
  const [failed, setFailed] = useState(false)
  if (!/^https?:\/\//i.test(url)) return url ? <span className="min-w-0 truncate text-2xs text-ink-subtle" title={url}>{url}</span> : null
  return (
    <Button
      size="sm"
      variant="ghost"
      iconOnly
      aria-label={`Open the source page of ${label} in the browser`}
      tooltip={failed ? 'Could not open the link' : 'Open the source page'}
      icon={<ExternalLink className={cn('h-3.5 w-3.5', failed && 'text-danger')} />}
      onClick={() => { setFailed(false); openInBrowser(link).then((ok) => setFailed(!ok), () => setFailed(true)) }}
    />
  )
}
