import { useEffect, useId, useRef, useState } from 'react'
import type { DeletePreview, DeleteResult } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { keyIsFor } from '../lib/navigation'
import { errorMessage } from '../lib/utils'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Dialog, DialogFooter } from '../components/ui/Dialog'
import { Skeleton } from '../components/ui/Skeleton'

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

/** What a delete did, and what the person does next: delete again, wait, or remove by hand (BUG-086). */
export function DeleteResultView({ result }: { result: DeleteResult }): React.JSX.Element {
  if (result.folderInUse) {
    return (
      <div className="mt-2 text-sm text-ink-muted" data-selectable>
        <Callout tone="warning" title="Nothing was deleted">
          <p className="text-xs">A file in the video folder is open in another program. Close it, then delete the video again.</p>
        </Callout>
      </div>
    )
  }
  return (
    <div className="mt-2 space-y-2 text-sm text-ink-muted" data-selectable>
      <p>
        {result.removedFolder ? 'The video folder was removed. ' : 'The video folder was not removed. '}
        {plural(result.claudeSessions, 'Claude session', 'Claude sessions')} and {plural(result.agyConversations, 'agy conversation', 'agy conversations')} were removed.
      </p>
      {result.cleanupLater && <p>Some of its files were still in use. BridgeClip removes them later.</p>}
      {(result.notes ?? []).map((note) => <p key={note}>{note}</p>)}
      {result.failures.length > 0 && (
        <Callout tone="warning" title={`${plural(result.failures.length, 'item', 'items')} could not be removed`}>
          <ul className="mt-1 space-y-0.5">
            {result.failures.map((path) => <li key={path} className="break-all font-mono text-xs">{path}</li>)}
          </ul>
          <p className="mt-1.5 text-xs">Close whatever is using them and remove them by hand.</p>
        </Callout>
      )}
    </div>
  )
}

/**
 * Asks before a video is deleted, with what will go: the folder, its Claude sessions and its agy
 * conversations. Anything main could not remove is listed afterwards, never hidden.
 */
export function DeleteVideoDialog({ videoId, title, onClose, onDeleted }: {
  videoId: string
  title: string
  /** Closes the dialog without a result. */
  onClose: () => void
  /** The video is gone (or partly): the dialog was closed after showing the result. */
  onDeleted: (result: DeleteResult) => void
}): React.JSX.Element {
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [preview, setPreview] = useState<DeletePreview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<DeleteResult | null>(null)

  useEffect(() => {
    let live = true
    getApi().longform.deletePreview(videoId)
      .then((value) => { if (live) setPreview(value) })
      .catch((err) => { if (live) setPreviewError(errorMessage(err, 'Could not count what this video holds.')) })
    return () => { live = false }
  }, [videoId])

  const finished = result !== null
  const close = (): void => { if (!deleting) { if (result) onDeleted(result); else onClose() } }

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    return () => previousFocus?.focus()
  }, [])

  useEffect(() => { if (finished) cancelRef.current?.focus() }, [finished])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!keyIsFor(panelRef.current, event)) return
      if (event.key === 'Escape') { event.preventDefault(); close(); return }
      if (event.key !== 'Tab') return
      const controls = panelRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), [tabindex="0"]')
      if (!controls?.length) return
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (!panelRef.current?.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  const remove = async (): Promise<void> => {
    setDeleting(true)
    setError(null)
    try {
      setResult(await getApi().longform.deleteVideo(videoId))
    } catch (err) {
      setError(errorMessage(err, 'Could not delete this video.'))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <Dialog ref={panelRef} role="alertdialog" aria-labelledby={titleId} onBackdropMouseDown={close} panelClassName="max-w-[460px]">
      <div className="px-5 pb-5 pt-5">
        <h2 id={titleId} className="text-base font-semibold text-ink">{finished ? 'Delete finished' : `Delete “${title}”?`}</h2>

        {!finished && (
          <div className="mt-1.5 text-sm text-ink-muted" data-selectable>
            {preview ? (
              <>
                <p>
                  Deletes the video folder, {plural(preview.claudeSessions, 'Claude session', 'Claude sessions')} and {plural(preview.agyConversations, 'agy conversation', 'agy conversations')}. This can&apos;t be undone.
                </p>
                <p className="glass-well mt-2 break-all rounded-lg px-2.5 py-1.5 font-mono text-xs text-ink">{preview.folder}</p>
              </>
            ) : previewError ? (
              <p className="text-danger" role="alert">{previewError}</p>
            ) : (
              <div role="status" aria-label="Counting what will be deleted" className="space-y-1.5"><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-2/3" /></div>
            )}
          </div>
        )}

        {result && <DeleteResultView result={result} />}

        {error && <Callout tone="danger" className="mt-3">{error}</Callout>}
      </div>
      <DialogFooter>
        {finished ? (
          <Button ref={cancelRef} variant="primary" onClick={close}>Close</Button>
        ) : (
          <>
            <Button ref={cancelRef} disabled={deleting} onClick={close}>Cancel</Button>
            <Button variant="danger" loading={deleting} disabled={!preview} onClick={() => void remove()}>Delete video</Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  )
}
