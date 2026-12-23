import { useEffect } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '../lib/utils'
import { StatusDot } from '../components/ui/Badge'
import { phaseName } from './format'
import { useLongformLive, useVideosStore } from './use-videos-store'

/** Sidebar card for Long-form: the phases running now and queued. It opens Activity. Nothing shows when idle. */
export function LongformRunningCard({ expanded, onOpen }: { expanded: boolean; onOpen: () => void }): React.JSX.Element | null {
  const runner = useVideosStore((s) => s.runner)
  const videos = useVideosStore((s) => s.videos)
  useLongformLive()
  useEffect(() => {
    void useVideosStore.getState().loadRunner()
    void useVideosStore.getState().loadVideos()
  }, [])

  const running = runner?.running ?? []
  const queued = runner?.queued ?? []
  if (running.length === 0 && queued.length === 0) return null

  const first = running[0]
  const firstTitle = first ? (videos?.find((video) => video.id === first.videoId)?.title ?? 'A video') : null
  const title = running.length === 0
    ? `${queued.length} queued`
    : running.length === 1 ? 'Phase running' : `${running.length} running${queued.length > 0 ? ` · ${queued.length} queued` : ''}`
  const detail = first && firstTitle ? `${runner?.pcHot ? `Slowed, PC at ${runner.pcHot} °C · ` : ''}${firstTitle} · ${phaseName(first.phaseId)}` : 'Waiting for a free slot'

  return (
    <button
      onClick={onOpen}
      aria-label={`${title}. ${detail}. Open activity`}
      title={expanded ? undefined : `${title} · ${detail}`}
      className={cn('glass-tile glass-tile-hover group w-full rounded-xl text-left animate-fade-in', expanded ? 'p-2.5' : 'p-1.5')}
    >
      <div className={cn('flex items-center gap-2 text-xs', !expanded && 'justify-center')}>
        <StatusDot tone={running.length > 0 ? 'accent' : 'idle'} pulse={running.length > 0} />
        {expanded && <span className="truncate font-medium text-ink">{title}</span>}
      </div>
      {expanded && (
        <p className="mt-1.5 flex items-center gap-1 text-2xs text-ink-subtle">
          <span className="truncate">{detail}</span>
          <ChevronRight className="ml-auto h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
        </p>
      )}
    </button>
  )
}
