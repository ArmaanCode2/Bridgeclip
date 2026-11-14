import { useId, useRef } from 'react'
import { FolderOpen, X } from 'lucide-react'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { VideoPlayer, useDialogKeys } from './final-shared'

/** A finished video in a dialog. Escape and the backdrop close it; focus returns to the card it came from. */
export function PlayerDialog({ title, file, onShowInFolder, onClose }: {
  title: string
  file: string
  onShowInFolder: () => void
  onClose: () => void
}): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  useDialogKeys(panelRef, closeRef, onClose)
  return (
    <Dialog ref={panelRef} aria-labelledby={titleId} onBackdropMouseDown={onClose} panelClassName="max-w-[1200px]">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <h2 id={titleId} className="min-w-0 truncate text-sm font-semibold text-ink">{title}</h2>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="ghost" icon={<FolderOpen className="h-3.5 w-3.5" />} onClick={onShowInFolder}>Show in folder</Button>
          <Button ref={closeRef} size="sm" variant="ghost" iconOnly aria-label="Close" icon={<X className="h-3.5 w-3.5" />} onClick={onClose} />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
        <VideoPlayer file={file} label={title} autoPlay />
      </div>
    </Dialog>
  )
}
