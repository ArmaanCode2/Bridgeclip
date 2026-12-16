import { useEffect } from 'react'
import { FolderKanban, Plus, RefreshCw } from 'lucide-react'
import { lengthLabel, type VideoSummary } from '../../shared/longform-videos'
import { cn } from '../lib/utils'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { EmptyState } from '../components/ui/EmptyState'
import { ProgressBar } from '../components/ui/ProgressBar'
import { Skeleton } from '../components/ui/Skeleton'
import { PHASE_STATUS } from './PhaseRow'
import { ChapterView } from './ChapterView'
import { FinalReviewView } from './FinalReviewView'
import { ImagesView } from './ImagesView'
import { NarrationView } from './NarrationView'
import { ScriptEditorView } from './ScriptEditorView'
import { SoundView } from './SoundView'
import { SourcesView } from './SourcesView'
import { StoryboardView } from './StoryboardView'
import { VideoDetailView } from './VideoDetailView'
import { YouTubeFilesView } from './YouTubeFilesView'
import { shortDate } from './format'
import { RUN_MODE_LABEL, videoStatusLabel } from './video-labels'
import { useLongformLive, useVideosStore } from './use-videos-store'

/** Projects: every video and where it is up to, or one video's phases when one is open. */
export function ProjectsPage({ onNavigate, onOpenStyle }: { onNavigate: (page: 'lf-new') => void; onOpenStyle: (styleName: string) => void }): React.JSX.Element {
  const openVideoId = useVideosStore((s) => s.openVideoId)
  const openView = useVideosStore((s) => s.openView)
  const openChapter = useVideosStore((s) => s.openChapter)
  useLongformLive()
  if (openVideoId && openView === 'sources') return <SourcesView videoId={openVideoId} />
  if (openVideoId && openView === 'script') return <ScriptEditorView videoId={openVideoId} />
  if (openVideoId && openView === 'narration') return <NarrationView videoId={openVideoId} />
  if (openVideoId && openView === 'storyboard') return <StoryboardView videoId={openVideoId} />
  if (openVideoId && openView === 'images') return <ImagesView videoId={openVideoId} />
  if (openVideoId && openView === 'sound') return <SoundView videoId={openVideoId} />
  if (openVideoId && openView === 'chapter' && openChapter) return <ChapterView key={openChapter} videoId={openVideoId} chapter={openChapter} />
  if (openVideoId && openView === 'review') return <FinalReviewView videoId={openVideoId} />
  if (openVideoId && openView === 'youtube') return <YouTubeFilesView videoId={openVideoId} />
  if (openVideoId) return <VideoDetailView videoId={openVideoId} onOpenStyle={onOpenStyle} />
  return <ProjectsList onNew={() => onNavigate('lf-new')} />
}

function ProjectsList({ onNew }: { onNew: () => void }): React.JSX.Element {
  const videos = useVideosStore((s) => s.videos)
  const error = useVideosStore((s) => s.videosError)
  const loading = useVideosStore((s) => s.loadingVideos)

  useEffect(() => { void useVideosStore.getState().loadVideos() }, [])

  return (
    <Page width="default">
      <PageHeader
        eyebrow="Long-form"
        title="Projects"
        description="Every video and where it is up to."
        className="items-center"
        actions={
          <>
            <Button variant="ghost" iconOnly aria-label="Refresh videos" tooltip="Refresh videos" disabled={loading} icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />} onClick={() => void useVideosStore.getState().loadVideos()} />
            <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={onNew}>New video</Button>
          </>
        }
      />

      <div className="mt-4 space-y-3">
        {error && (
          <Callout tone="danger" title="Could not load your videos" action={<Button size="sm" onClick={() => void useVideosStore.getState().loadVideos()}>Try again</Button>}>
            {error}
          </Callout>
        )}

        {videos === null ? (
          !error && (
            <div className="space-y-2" role="status" aria-label="Loading videos">
              {Array.from({ length: 3 }).map((_, index) => <Skeleton key={index} className="h-[74px] rounded-2xl" />)}
            </div>
          )
        ) : videos.length === 0 ? (
          <EmptyState
            icon={<FolderKanban />}
            title="No videos yet"
            description="Start one from a topic. It gets its own folder, and its phases show up here."
            action={<Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={onNew}>New video</Button>}
          />
        ) : (
          <ul className="space-y-2" aria-label="Videos">
            {videos.map((video) => <VideoRow key={video.id} video={video} />)}
          </ul>
        )}
      </div>
    </Page>
  )
}

function VideoRow({ video }: { video: VideoSummary }): React.JSX.Element {
  const status = videoStatusLabel(video)
  const percent = video.phasesTotal > 0 ? (video.phasesDone / video.phasesTotal) * 100 : 0
  const phase = video.current ? PHASE_STATUS[video.current.status] : null
  return (
    <li>
      <button
        type="button"
        onClick={() => useVideosStore.getState().selectVideo(video.id)}
        className="glass block w-full rounded-2xl p-3 text-left transition-transform duration-200 ease-out hover:-translate-y-0.5"
      >
        <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="min-w-0 truncate text-sm font-medium text-ink">{video.title}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            {!video.folderExists && <Badge tone="warning">Folder missing</Badge>}
            <Badge tone={status.tone}>{status.label}</Badge>
          </span>
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-muted">
          <span className="font-mono tabular">{lengthLabel(video.targetMinutes)}</span>
          {video.format === 'vertical' && <Badge tone="accent">Short</Badge>}
          <span>{RUN_MODE_LABEL[video.runMode]}</span>
          {video.current && phase && (
            <span className="flex items-center gap-1.5">
              <span className="text-ink">{video.current.label}</span>
              <Badge tone={phase.tone}>{phase.label}</Badge>
            </span>
          )}
          <span className="text-ink-subtle">Created {shortDate(video.createdAt)}</span>
        </span>
        <span className="mt-2 flex items-center gap-2">
          <ProgressBar value={percent} className="h-1" />
          <span className="shrink-0 font-mono text-2xs tabular text-ink-subtle">{video.phasesDone}/{video.phasesTotal}</span>
        </span>
      </button>
    </li>
  )
}
