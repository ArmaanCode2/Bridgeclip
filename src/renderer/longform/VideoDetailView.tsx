import { useEffect, useId, useState, type ReactNode } from 'react'
import { FolderOpen, Play, Square, Trash2 } from 'lucide-react'
import { lengthLabel, type PhaseStatus } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ProgressBar } from '../components/ui/ProgressBar'
import { Skeleton } from '../components/ui/Skeleton'
import { DeleteVideoDialog } from './DeleteVideoDialog'
import { PhaseRow, isStyleReady } from './PhaseRow'
import { YouTubeSwitch } from './YouTubeSwitch'
import { CaptionsSwitch } from './CaptionsSwitch'
import { FinishedVideo } from './FinishedVideo'
import { OldSteps } from './OldSteps'
import { DisclosureButton } from './final-shared'
import { shortDate } from './format'
import { useVideosStore } from './use-videos-store'
import { RUN_MODE_LABEL, videoStatusLabel } from './video-labels'

const BUSY: readonly PhaseStatus[] = ['running', 'queued', 'stopping']

/** The steps; folded away once the video is finished, because then the video itself is what the page is for. */
function PhaseList({ finished, done, total, children }: { finished: boolean; done: number; total: number; children: ReactNode }): React.JSX.Element {
  const id = useId()
  const [open, setOpen] = useState(false)
  // The rows stay in one place when a video becomes finished or stops being so: a note being typed in one isn't lost.
  return (
    <div className={cn(finished && 'glass rounded-3xl p-4 xl:p-5')}>
      {finished && (
        <DisclosureButton open={open} controls={id} onToggle={() => setOpen((value) => !value)} title="Steps" meta={`${done} of ${total} done. Open to redo one or see what it made`} />
      )}
      <ul id={id} hidden={finished && !open} className={cn('space-y-2', finished && 'mt-3')}>{children}</ul>
    </div>
  )
}

/** One video: its folder, how it runs, and every phase with what you can do next. */
export function VideoDetailView({ videoId, onOpenStyle }: { videoId: string; onOpenStyle: (styleName: string) => void }): React.JSX.Element {
  const detail = useVideosStore((s) => (s.detail?.id === videoId ? s.detail : null))
  const loadError = useVideosStore((s) => s.detailError)
  const queued = useVideosStore((s) => s.runner?.queued)
  const runningNow = useVideosStore((s) => s.runner?.running)
  const listedTitle = useVideosStore((s) => s.videos?.find((video) => video.id === videoId)?.title)
  const [modeBusy, setModeBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => { void useVideosStore.getState().loadDetail(videoId) }, [videoId])

  const back = <BackLink label="All videos" onClick={() => useVideosStore.getState().selectVideo(null)} />
  const deleteDialog = deleting && (
    <DeleteVideoDialog
      videoId={videoId}
      title={detail?.title ?? listedTitle ?? 'this video'}
      onClose={() => setDeleting(false)}
      onDeleted={(result) => {
        setDeleting(false)
        const store = useVideosStore.getState()
        if (result.removedFolder) store.removeVideo(videoId)
        // Nothing was deleted (a file is open): stay on the video, so Delete is one click away.
        else if (!result.folderInUse) store.selectVideo(null)
        void store.loadVideos()
      }}
    />
  )

  if (!detail) {
    return (
      <Page width="default">
        <PageHeader leading={back} eyebrow="Long-form" title="Video" />
        <div className="mt-4 space-y-3">
          {loadError ? (
            // A video whose files can't be read could not be removed either (BUG-271): main needs none of them for that.
            <Callout tone="danger" title="Could not open this video" action={
              <span className="flex flex-wrap items-center gap-1.5">
                <Button size="sm" onClick={() => void useVideosStore.getState().loadDetail(videoId)}>Try again</Button>
                <Button size="sm" variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleting(true)}>Delete video</Button>
              </span>
            }>
              {loadError}
            </Callout>
          ) : (
            <div role="status" aria-label="Loading video" className="space-y-2">
              <Skeleton className="h-28 rounded-3xl" />
              <Skeleton className="h-16 rounded-2xl" />
              <Skeleton className="h-16 rounded-2xl" />
            </div>
          )}
        </div>
        {deleteDialog}
      </Page>
    )
  }

  const status = videoStatusLabel(detail)
  const percent = detail.phasesTotal > 0 ? (detail.phasesDone / detail.phasesTotal) * 100 : 0
  const oneGo = detail.runMode === 'one-go'
  const finished = detail.status === 'done'
  const anyBusy = detail.phases.some((phase) => BUSY.includes(phase.status))
  const styleReady = isStyleReady(detail)
  // The one primary button goes to the first phase that is waiting on you.
  const nextId = detail.phases.find((phase) => phase.status === 'waiting-approval' || (phase.status === 'ready' && phase.oldInputs.length === 0))?.id ?? null

  const switchMode = async (): Promise<void> => {
    setModeBusy(true)
    setError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.setRunMode(detail.id, oneGo ? 'phases' : 'one-go'))
    } catch (err) {
      setError(errorMessage(err, 'Could not change how this video runs.'))
    } finally {
      setModeBusy(false)
    }
  }

  const openFolder = (): void => {
    getApi().longform.openVideoFolder(detail.id).then(
      (ok) => { if (!ok) setError('This video folder is missing.') },
      (err) => setError(errorMessage(err, 'Could not open the video folder.'))
    )
  }

  return (
    <Page width="default">
      <PageHeader
        leading={back}
        eyebrow="Long-form"
        title={detail.title}
        description={detail.topic !== detail.title ? detail.topic : undefined}
        actions={<Button icon={<FolderOpen className="h-3.5 w-3.5" />} disabled={!detail.folderExists} onClick={openFolder}>Open folder</Button>}
      />

      <div className="mt-4 space-y-3">
        {error && <Callout tone="danger" onDismiss={() => setError(null)}>{error}</Callout>}
        {!detail.folderExists && <Callout tone="warning" title="The video folder is missing">BridgeClip can't find {detail.folder}. Put the folder back, or delete this video.</Callout>}

        {finished && <FinishedVideo video={detail} />}

        <Panel>
          <PanelHeader
            title={
              <span className="flex flex-wrap items-center gap-2">
                {RUN_MODE_LABEL[detail.runMode]}
                <Badge tone={status.tone}>{status.label}</Badge>
                {detail.autonomous && <Badge>No approval stops</Badge>}
              </span>
            }
            description={oneGo
              ? 'Phases start one after another by themselves. Stop after this phase makes it a divided video.'
              : 'Nothing starts until you start it. Run the rest in one go queues every phase that is ready.'}
            action={
              <Button
                size="sm"
                icon={oneGo ? <Square className="h-3 w-3" /> : <Play className="h-3.5 w-3.5" />}
                loading={modeBusy}
                onClick={() => void switchMode()}
              >
                {oneGo ? 'Stop after this phase' : 'Run the rest in one go'}
              </Button>
            }
          />
          <p className="mt-3 break-all font-mono text-xs text-ink-muted" data-selectable>{detail.folder}</p>
          <div className="mt-3 flex items-center gap-2">
            <ProgressBar value={percent} />
            <span className="shrink-0 font-mono text-2xs tabular text-ink-subtle">{detail.phasesDone}/{detail.phasesTotal} phases</span>
          </div>
          <p className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-subtle">
            <span className="font-mono tabular">{lengthLabel(detail.targetMinutes)}</span>
            {detail.format === 'vertical' && <span>Vertical short (9:16)</span>}
            <span>
              Style:{' '}
              {styleReady ? (
                <button type="button" aria-label={`Open the style ${detail.style}`} onClick={() => onOpenStyle(detail.style)} className="rounded-sm text-ink-muted underline decoration-white/25 underline-offset-2 transition-colors hover:text-ink hover:decoration-white/60">{detail.style}</button>
              ) : detail.style}
              {detail.newStyle ? ' (new)' : ''}
            </span>
            <span>Created {shortDate(detail.createdAt)}</span>
            {Object.entries(detail.accounts).map(([task, account]) => <span key={task}>{task} ran on {account}</span>)}
          </p>
          <div className="mt-3">
            <YouTubeSwitch videoId={detail.id} enabled={detail.youtube} bare />
            {detail.captions !== null && (
              <div className="mt-2">
                <CaptionsSwitch videoId={detail.id} burn={detail.captions} reviewStarted={detail.phases.some((phase) => phase.id === 'review' && !!phase.startedAt && phase.outOfDate !== true)} />
              </div>
            )}
          </div>
        </Panel>

        <OldSteps video={detail} />

        <section aria-label="Phases">
          <PhaseList finished={finished} done={detail.phasesDone} total={detail.phasesTotal}>
            {detail.phases.map((phase) => {
              const inQueue = queued?.find((entry) => entry.videoId === detail.id && entry.phaseId === phase.id)
              return <PhaseRow key={phase.id} video={detail} phase={phase} primary={phase.id === nextId} waits={inQueue?.waits} planHeld={inQueue?.planHeld} extraUsage={runningNow?.some((entry) => entry.videoId === detail.id && entry.phaseId === phase.id && entry.extraUsage)} onOpenStyle={onOpenStyle} />
            })}
          </PhaseList>
        </section>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
          <p className="text-xs text-ink-subtle">{anyBusy ? 'Stop the running phases before deleting this video.' : 'Deleting removes the video folder and its Claude and agy history.'}</p>
          <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} disabled={anyBusy} onClick={() => setDeleting(true)}>Delete video</Button>
        </div>
      </div>

      {deleteDialog}
    </Page>
  )
}
