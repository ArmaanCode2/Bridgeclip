import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Check, ChevronDown, Copy, ImageOff, Maximize2, X } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { keyIsFor } from '../lib/navigation'
import { useNewest } from '../lib/use-newest'
import type { SheetImage } from '../../shared/longform-final'
import type { VideoDetail } from '../../shared/longform-videos'
import { cn, localFileUrl } from '../lib/utils'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { MediaImage } from './look-shared'
import { useVideosStore } from './use-videos-store'

/** The open video's detail, loading it when this view opens first. */
export function useVideoDetail(videoId: string): VideoDetail | null {
  const detail = useVideosStore((s) => (s.detail?.id === videoId ? s.detail : null))
  const missing = detail === null
  useEffect(() => { if (missing) void useVideosStore.getState().loadDetail(videoId) }, [videoId, missing])
  return detail
}

const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), video[controls], [tabindex="0"]'

/**
 * Focus and keys for a dialog, like ConfirmDialog: focus moves to `initialRef`, Tab stays inside the
 * panel, Escape closes (but not while a video is full screen), and focus returns to where it was. With a notice in
 * front, the keys are the notice's.
 */
export function useDialogKeys(panelRef: RefObject<HTMLElement | null>, initialRef: RefObject<HTMLElement | null>, onClose: () => void): void {
  const closeRef = useNewest(onClose)
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    initialRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!keyIsFor(panelRef.current, event)) return
      if (event.key === 'Escape') {
        if (document.fullscreenElement) return
        event.preventDefault()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const controls = panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE)
      if (!controls?.length) return
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (!panelRef.current?.contains(document.activeElement) ||
          (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown); previousFocus?.focus() }
  }, [panelRef, initialRef, closeRef])
}

/** A video from disk with controls and a plain note when it will not play. `version` reloads it when the file changes. */
export function VideoPlayer({ file, label, autoPlay = false, version, className }: {
  file: string
  label: string
  autoPlay?: boolean
  version?: string | number | null
  className?: string
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [file, version])
  if (failed) {
    return (
      <div role="alert" className={cn('flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-xl bg-black/40 px-4 text-center text-ink-muted', className)}>
        <ImageOff className="h-5 w-5 text-ink-subtle" aria-hidden />
        <p className="text-sm">This video will not play.</p>
        <p className="text-xs text-ink-subtle">The file may be missing, still being written, or in a format the player cannot read.</p>
      </div>
    )
  }
  return (
    <video
      key={`${file}|${version ?? ''}`}
      controls
      preload="metadata"
      autoPlay={autoPlay}
      playsInline
      src={localFileUrl(file)}
      aria-label={label}
      onError={() => setFailed(true)}
      className={cn('block max-h-[72vh] w-full rounded-xl bg-black object-contain shadow-[inset_0_0_0_1px_rgb(255_255_255/0.06)]', className)}
    />
  )
}

/** The heading that opens and closes a part of a page. */
export function DisclosureButton({ open, controls, onToggle, title, meta }: {
  open: boolean
  controls: string
  onToggle: () => void
  title: ReactNode
  meta?: ReactNode
}): React.JSX.Element {
  return (
    <button type="button" aria-expanded={open} aria-controls={controls} onClick={onToggle} className="flex w-full items-center justify-between gap-3 rounded-xl text-left">
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="text-sm font-semibold text-ink">{title}</span>
        {meta && <span className="text-xs text-ink-subtle">{meta}</span>}
      </span>
      <ChevronDown className={cn('h-4 w-4 shrink-0 text-ink-muted transition-transform duration-200 ease-out', open && 'rotate-180')} aria-hidden />
    </button>
  )
}

/** A heading button that shows or hides what is under it. */
export function Disclosure({ title, meta, defaultOpen = false, children, className }: {
  title: ReactNode
  meta?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
  className?: string
}): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  const id = useId()
  return (
    <div className={className}>
      <DisclosureButton open={open} controls={id} onToggle={() => setOpen((value) => !value)} title={title} meta={meta} />
      {open && <div id={id} className="mt-3">{children}</div>}
    </div>
  )
}

/** Copies text to the clipboard and says "Copied" for a moment. */
export function CopyButton({ text, label }: { text: string; label: string }): React.JSX.Element {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = (): void => {
    window.clearTimeout(timer.current)
    // Through the main process: the window's permission policy refuses the browser's clipboard API (BUG-055).
    getApi().clipboard.writeText(text).then(
      (copied) => setState(copied ? 'copied' : 'failed'),
      () => setState('failed')
    ).finally(() => { timer.current = window.setTimeout(() => setState('idle'), 2000) })
  }
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Copy ${label}`}
        icon={state === 'copied' ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
        onClick={copy}
      >
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy' : 'Copy'}
      </Button>
      <span role="status" className="sr-only">{state === 'copied' ? `${label} copied` : state === 'failed' ? `Could not copy ${label}` : ''}</span>
    </>
  )
}

/** One labelled number or word, in Geist Mono. */
export function Fact({ label, value }: { label: string; value: ReactNode }): React.JSX.Element {
  return (
    <div>
      <dt className="text-2xs uppercase tracking-wide text-ink-subtle">{label}</dt>
      <dd className="mt-0.5 break-words font-mono text-sm tabular text-ink">{value ?? '-'}</dd>
    </div>
  )
}

/** Contact sheets or thumbnails as a lazy grid; each opens full size. */
export function SheetGrid({ sheets, label }: { sheets: SheetImage[]; label: string }): React.JSX.Element {
  const [open, setOpen] = useState<{ name: string; file: string; version?: number } | null>(null)
  const close = useCallback(() => setOpen(null), [])
  return (
    <>
      <ul className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))' }} aria-label={label}>
        {sheets.map((sheet) => (
          <li key={sheet.name} className="glass rounded-2xl p-1.5">
            {sheet.file ? (
              <button
                type="button"
                aria-label={`Open ${sheet.name} full size`}
                onClick={() => setOpen({ name: sheet.name, file: sheet.file as string, version: sheet.version ?? undefined })}
                className="group relative block aspect-video w-full overflow-hidden rounded-xl bg-black/40 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.06)]"
              >
                <MediaImage file={sheet.file} version={sheet.version ?? undefined} alt={sheet.name} />
                <span className="glass-chip absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full text-white opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden>
                  <Maximize2 className="h-3 w-3" />
                </span>
              </button>
            ) : (
              <div className="flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-xl bg-black/30 text-ink-subtle">
                <ImageOff className="h-4 w-4" aria-hidden />
                <span className="text-2xs">The file is missing</span>
              </div>
            )}
            <p className="truncate px-1.5 pb-1 pt-2 font-mono text-2xs text-ink-subtle" title={sheet.name}>{sheet.name}</p>
          </li>
        ))}
      </ul>
      {open && <ImageLightbox name={open.name} file={open.file} version={open.version} onClose={close} />}
    </>
  )
}

/** One picture at full size in a dialog. */
export function ImageLightbox({ name, file, version, onClose }: { name: string; file: string; version?: number; onClose: () => void }): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  useDialogKeys(panelRef, closeRef, onClose)
  return (
    <Dialog ref={panelRef} aria-labelledby={titleId} onBackdropMouseDown={onClose} panelClassName="max-w-[1400px]">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <h2 id={titleId} className="min-w-0 truncate font-mono text-xs text-ink-muted">{name}</h2>
        <Button ref={closeRef} size="sm" variant="ghost" iconOnly aria-label="Close" icon={<X className="h-3.5 w-3.5" />} onClick={onClose} />
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
        <img src={localFileUrl(file, version)} alt={name} decoding="async" draggable={false} className="mx-auto block max-h-[80vh] w-auto max-w-full rounded-xl object-contain" />
      </div>
    </Dialog>
  )
}
