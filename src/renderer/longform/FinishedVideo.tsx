import { useState } from 'react'
import { Check, ClipboardCheck, FolderOpen, Music2, Youtube } from 'lucide-react'
import type { VideoDetail } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, formatTimecode } from '../lib/utils'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Panel } from '../components/ui/Panel'
import { Skeleton } from '../components/ui/Skeleton'
import { fileSize, phaseSignature } from './content-shared'
import { Fact, VideoPlayer } from './final-shared'
import { useVideoData } from './look-shared'
import { useVideosStore, type VideoView } from './use-videos-store'

/** A finished video's page starts with the video. Its settings and steps come after it. */
export function FinishedVideo({ video }: { video: VideoDetail }): React.JSX.Element {
  const review = video.phases.find((phase) => phase.kind === 'review') ?? null
  const { data, error, reload } = useVideoData(video.id, (id) => getApi().longform.review(id), 'Could not read the final video.', { signature: phaseSignature(review) })
  const [folderError, setFolderError] = useState<string | null>(null)
  const tall = video.format === 'vertical'
  const final = data?.final ?? null
  const open = (view: VideoView): void => useVideosStore.getState().selectView(view)
  const shape = tall ? 'aspect-[9/16] h-[60vh] max-h-none w-auto max-w-full shrink-0' : undefined

  if (error) return <Callout tone="warning" title="Could not show the final video" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>
  return (
    <Panel padded={false} className="p-1.5">
      <div className={cn('flex gap-x-5', tall ? 'flex-wrap items-stretch' : 'flex-col')}>
        {!data ? <Skeleton className={cn('rounded-xl', shape ?? 'aspect-video w-full')} />
          : final?.file ? <VideoPlayer file={final.file} label="Final video" version={final.sizeBytes} className={shape} />
            : <div className={cn('flex items-center justify-center rounded-xl bg-black/30 px-4 text-center text-sm text-ink-muted', shape ?? 'aspect-video w-full')}>The final video is no longer in renders/final.mp4.</div>}
        <div className="flex min-w-56 flex-1 flex-col justify-between gap-4 px-3 pb-3 pt-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-ink">Final video</h2>
              {data?.approved && <Badge tone="success" icon={<Check className="h-3 w-3" />}>Approved</Badge>}
            </div>
            {review?.outOfDate && <p className="mt-2 text-xs text-warning">Something it was made from was redone since. Run Review again to include the change.</p>}
            <dl className={cn('mt-4 grid gap-x-6 gap-y-3', tall ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4')}>
              <Fact label="Duration" value={final?.seconds != null ? formatTimecode(final.seconds * 1000) : null} />
              <Fact label="Resolution" value={final?.resolution ?? null} />
              <Fact label="Loudness" value={final?.lufs != null ? `${final.lufs.toFixed(1)} LUFS` : null} />
              <Fact label="Size" value={final?.sizeBytes != null ? fileSize(final.sizeBytes) : null} />
            </dl>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" icon={<FolderOpen className="h-3.5 w-3.5" />} disabled={!final?.file} onClick={() => {
              if (!final?.file) return
              setFolderError(null)
              getApi().shell.showItemInFolder(final.file).then((ok) => { if (!ok) setFolderError('The final video’s file is missing.') }, (cause) => setFolderError(errorMessage(cause, 'Could not open its folder.')))
            }}>Show in folder</Button>
            {video.youtube && <Button icon={<Youtube className="h-3.5 w-3.5" />} onClick={() => open('youtube')}>YouTube files</Button>}
            <Button icon={<Music2 className="h-3.5 w-3.5" />} disabled={!final?.file} onClick={() => open('sound')}>Change music</Button>
            <Button icon={<ClipboardCheck className="h-3.5 w-3.5" />} onClick={() => open('review')}>Review</Button>
          </div>
          {folderError && <p role="alert" className="text-xs text-danger">{folderError}</p>}
        </div>
      </div>
    </Panel>
  )
}
