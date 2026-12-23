import { useCallback, useState } from 'react'
import { Check, FolderOpen, Music2, RefreshCw, RotateCcw } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, formatTimecode } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { AssistantMarkdown } from '../components/assistant/AssistantMarkdown'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { TextInput } from '../components/ui/Field'
import { Skeleton } from '../components/ui/Skeleton'
import { fileSize, phaseSignature } from './content-shared'
import { Disclosure, Fact, SheetGrid, VideoPlayer, useVideoDetail } from './final-shared'
import { phaseName } from './format'
import { heldHint } from './old-steps'
import { OldSteps } from './OldSteps'
import { useVideoData } from './look-shared'
import { approveBlock, redoHint } from './PhaseRow'
import { useVideosStore } from './use-videos-store'
import type { PhaseView } from '../../shared/longform-videos'

const LIVE = ['running', 'queued', 'stopping']

/** Phase 7's review: the final video, what blocks it, what needs your call, a fix round, and approval. */
export function FinalReviewView({ videoId }: { videoId: string }): React.JSX.Element {
  const detail = useVideoDetail(videoId)
  // A short's final video is tall, so its player box is too.
  const tall = detail?.format === 'vertical'
  const phase = detail?.phases.find((entry) => entry.kind === 'review') ?? null
  const anyLive = detail ? detail.phases.some((entry) => LIVE.includes(entry.status)) : false
  const { data, error, loading, reload } = useVideoData(
    videoId,
    (id) => getApi().longform.review(id),
    'Could not read the review.',
    { signature: phaseSignature(phase), watchFiles: anyLive, watchRunner: anyLive }
  )

  const [folderError, setFolderError] = useState<string | null>(null)
  const [fixing, setFixing] = useState<string | null>(null)
  const [fixError, setFixError] = useState<string | null>(null)
  const [approving, setApproving] = useState(false)
  const [approveError, setApproveError] = useState<string | null>(null)
  const [rerunning, setRerunning] = useState(false)
  const [rerunError, setRerunError] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])

  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />
  const header = (
    <PageHeader
      leading={back}
      eyebrow={detail?.title ?? 'Long-form'}
      title="Review"
      description="The final video, what the review found, and the fixes it asks for."
      actions={<Button variant="ghost" iconOnly aria-label="Refresh the review" tooltip="Refresh the review" disabled={loading} icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />} onClick={() => void reload()} />}
    />
  )

  if (!data) {
    return (
      <Page width="wide">
        {header}
        <div className="mt-4 space-y-3">
          {error ? (
            <Callout tone="danger" title="Could not open the review" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>
          ) : (
            <div role="status" aria-label="Loading review" className="space-y-2">
              <Skeleton className="aspect-video max-h-[60vh] w-full rounded-3xl" />
              <Skeleton className="h-24 rounded-3xl" />
              <Skeleton className="h-24 rounded-3xl" />
            </div>
          )}
        </div>
      </Page>
    )
  }

  const final = data.final
  // A redo since Review ran means this final video doesn't hold the change, so it can't be approved (BUG-024).
  const stale = phase !== null && !LIVE.includes(phase.status) ? approveBlock(phase) : null
  // Old chapters or sound would go into the new final video as they are (BUG-201).
  const heldBy = detail && phase ? heldHint(detail, phase) : null
  const waiting = phase?.status === 'waiting-approval' && phase.approval === 'final' && stale === null && heldBy === null
  const approved = data.approved || phase?.approved === true
  const found = data.blocking.length > 0 || data.needsYourCall.length > 0

  const showInFolder = (): void => {
    if (!final?.file) return
    setFolderError(null)
    getApi().shell.showItemInFolder(final.file).then(
      (ok) => { if (!ok) setFolderError('Could not show the final video in its folder. The file may be missing.') },
      (err) => setFolderError(errorMessage(err, 'Could not show the final video in its folder.'))
    )
  }

  const redoStep = async (step: string): Promise<void> => {
    setFixing(step)
    setFixError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.startPhase(videoId, step))
    } catch (err) {
      setFixError(`Could not redo ${phaseName(step)}: ${errorMessage(err, 'that did not work.')}`)
    } finally {
      setFixing(null)
    }
  }

  const askRedo = (chapter: string): void => setConfirm({
    title: `Redo ${phaseName(chapter)}?`,
    body: 'The chapter renders again. Phases that used it, including this review, become out of date, so run Review again afterwards.',
    confirmLabel: `Redo ${phaseName(chapter)}`,
    tone: 'primary',
    onConfirm: () => void redoStep(chapter)
  })

  const askRedoStep = (step: PhaseView): void => setConfirm({
    title: `Redo ${step.label}?`,
    body: `${redoHint(step)} Redo those next, then run Review again.`,
    confirmLabel: `Redo ${step.label}`,
    tone: 'primary',
    onConfirm: () => void redoStep(step.id)
  })

  // Steps the review sends work back to, until they have run again.
  const reviewed = Date.parse(data.reviewedAt ?? '')
  const ranSince = (step: PhaseView | undefined): boolean => Date.parse(step?.finishedAt ?? '') > reviewed
  const fixSteps = data.fixSteps.flatMap(({ phaseId, lines, blocks }) => {
    const step = detail?.phases.find((entry) => entry.id === phaseId)
    return step && step.status !== 'skipped' && step.status !== 'locked' && !ranSince(step) ? [{ step, lines, blocks }] : []
  })
  const fixChapters = data.fixChapters.filter((fix) => !ranSince(detail?.phases.find((entry) => entry.id === fix.chapter)))

  const rerunReview = async (): Promise<void> => {
    if (!phase) return
    setRerunning(true)
    setRerunError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.startPhase(videoId, phase.id))
    } catch (err) {
      setRerunError(errorMessage(err, 'Could not run the review again.'))
    } finally {
      setRerunning(false)
    }
  }

  const approve = async (): Promise<void> => {
    setApproving(true)
    setApproveError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.approve(videoId, 'final', note.trim() || undefined))
      setNote('')
    } catch (err) {
      setApproveError(errorMessage(err, 'Could not approve the final video.'))
    } finally {
      setApproving(false)
    }
  }

  return (
    <Page width="wide">
      {header}

      <div className="mt-4 space-y-3">
        {error && <Callout tone="warning" title="Could not refresh the review" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>}
        {data.problems.length > 0 && (
          <Callout tone="warning" title={data.problems.length === 1 ? 'One thing needs a look' : `${data.problems.length} things need a look`}>
            <ul className="list-disc space-y-0.5 pl-4">{data.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </Callout>
        )}
        {detail && phase && phase.oldInputs.length > 0 && <OldSteps video={detail} />}
        {stale && (
          <Callout tone="warning" title="This final video is out of date"
            action={<Button size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} loading={rerunning} disabled={rerunning || anyLive || heldBy !== null}
              tooltip={anyLive ? 'Wait for the running phases of this video to finish' : heldBy ?? undefined} onClick={() => void rerunReview()}>Run review again</Button>}>
            Something it was made from was redone after Review ran, so this video doesn&apos;t include that change. Run Review again to make a new final video, then approve that one.
            {rerunError && <span role="alert" className="mt-1 block text-danger" data-selectable>{rerunError}</span>}
          </Callout>
        )}

        <Panel padded={false} className="p-1.5">
          {final?.file ? (
            <VideoPlayer file={final.file} label="Final video" version={final.sizeBytes} className={tall ? 'mx-auto aspect-[9/16] h-[70vh] max-h-none w-auto max-w-full' : undefined} />
          ) : (
            <div className={cn('flex aspect-video max-h-[60vh] w-full flex-col items-center justify-center gap-1 rounded-xl bg-black/30 px-4 text-center', tall && 'mx-auto aspect-[9/16] h-[70vh] max-h-none w-auto max-w-full')}>
              <p className="text-sm text-ink-muted">There is no final video yet.</p>
              <p className="text-xs text-ink-subtle">Run the Review phase to make it.</p>
            </div>
          )}
          <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3 px-3 pb-3 pt-4">
            <div className="min-w-0">
              <div className="mb-3 flex items-center gap-2">
                <h2 className="text-sm font-semibold text-ink">Final video</h2>
                {approved && <Badge tone="success" icon={<Check className="h-3 w-3" />}>Approved</Badge>}
              </div>
              <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-6">
                <Fact label="Duration" value={final?.seconds != null ? formatTimecode(final.seconds * 1000) : null} />
                <Fact label="Resolution" value={final?.resolution ?? null} />
                <Fact label="Frames" value={final?.frames != null ? final.frames.toLocaleString('en-US') : null} />
                <Fact label="Loudness" value={final?.lufs != null ? `${final.lufs.toFixed(1)} LUFS` : null} />
                <Fact label="True peak" value={final?.truePeak != null ? `${final.truePeak.toFixed(1)} dBTP` : null} />
                <Fact label="Size" value={final?.sizeBytes != null ? fileSize(final.sizeBytes) : null} />
              </dl>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button icon={<Music2 className="h-3.5 w-3.5" />} disabled={!final?.file} onClick={() => useVideosStore.getState().selectView('sound')}>Change music</Button>
              <Button icon={<FolderOpen className="h-3.5 w-3.5" />} disabled={!final?.file} onClick={showInFolder}>Show in folder</Button>
            </div>
          </div>
          {folderError && <p role="alert" className="px-3 pb-3 text-xs text-danger" data-selectable>{folderError}</p>}
        </Panel>

        {data.blocking.length > 0 && (
          <Callout tone="danger" title={data.blocking.length === 1 ? 'Blocking: 1 thing to fix' : `Blocking: ${data.blocking.length} things to fix`}>
            <ul className="list-disc space-y-1 pl-4">{data.blocking.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ul>
          </Callout>
        )}
        {data.needsYourCall.length > 0 && (
          <Callout tone="warning" title={data.needsYourCall.length === 1 ? 'Needs your call: 1 thing' : `Needs your call: ${data.needsYourCall.length} things`}>
            <ul className="list-disc space-y-1 pl-4">{data.needsYourCall.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ul>
          </Callout>
        )}
        {!found && (final || data.reviewMarkdown) && (
          <Callout tone="success" title="The review found nothing that blocks this video" />
        )}

        {fixSteps.length > 0 && (
          <Panel>
            <PanelHeader title="Notes for earlier steps" description={fixSteps.some(({ blocks }) => blocks) ? 'What blocks the video comes first. Redo the others only if you want them changed.' : 'The review noticed these in other steps. None of them blocks the video.'} />
            <ul className="mt-3 space-y-2" aria-label="Steps to fix">
              {fixSteps.map(({ step, lines, blocks }) => (
                <li key={step.id} className="glass-tile flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-sm font-medium text-ink">{step.label}{blocks && <Badge tone="danger">Blocks the video</Badge>}</p>
                    <ul className="mt-0.5 space-y-0.5 text-xs leading-relaxed text-ink-muted" data-selectable>{lines.map((line) => <li key={line}>{line}</li>)}</ul>
                  </div>
                  <Button size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} loading={fixing === step.id} disabled={fixing !== null || anyLive}
                    tooltip={anyLive ? 'Wait for the running phase to stop first' : undefined} onClick={() => askRedoStep(step)}>
                    Redo {step.label}
                  </Button>
                </li>
              ))}
            </ul>
            {fixChapters.length === 0 && fixError && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{fixError}</p>}
          </Panel>
        )}

        {fixChapters.length > 0 && (
          <Panel>
            <PanelHeader title="Fix round" description="The review asks for these chapters to be made again." />
            <ul className="mt-3 space-y-2" aria-label="Chapters to fix">
              {fixChapters.map((fix) => (
                <li key={fix.chapter} className="glass-tile flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-sm font-medium text-ink">
                      {phaseName(fix.chapter)}
                      <span className="font-mono text-2xs text-ink-subtle">{fix.chapter}</span>
                    </p>
                    {fix.reason && <p className="mt-0.5 text-xs leading-relaxed text-ink-muted" data-selectable>{fix.reason}</p>}
                  </div>
                  <Button
                    size="sm"
                    icon={<RotateCcw className="h-3.5 w-3.5" />}
                    loading={fixing === fix.chapter}
                    disabled={fixing !== null || anyLive}
                    tooltip={anyLive ? 'Wait for the running phase to stop first' : undefined}
                    onClick={() => askRedo(fix.chapter)}
                  >
                    Redo {phaseName(fix.chapter)}
                  </Button>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-ink-muted">After the fixes, run Review again.</p>
            {fixError && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{fixError}</p>}
          </Panel>
        )}

        {data.reviewMarkdown && (
          <Panel>
            <Disclosure title="review.md" meta="The review in full">
              <div className="glass-well rounded-xl p-3" data-selectable>
                <AssistantMarkdown text={data.reviewMarkdown} />
              </div>
            </Disclosure>
          </Panel>
        )}

        {data.sheets.length > 0 && (
          <Panel>
            <PanelHeader title="Contact sheets" description={<><span className="font-mono tabular">{data.sheets.length}</span> {data.sheets.length === 1 ? 'sheet' : 'sheets'} from the review. Select one to see it full size.</>} />
            <div className="mt-3"><SheetGrid sheets={data.sheets} label="Review contact sheets" /></div>
          </Panel>
        )}

        {waiting && (
          <Panel>
            <PanelHeader
              title="Approve the final video"
              description={data.blocking.length > 0 ? 'The review lists blocking items. Approving is still your call.' : 'Approving the final video lets the Ending phase start.'}
            />
            <TextInput inputSize="sm" className="mt-3" aria-label="Note for approving the final video (optional)" placeholder="Add a note (optional)" value={note} maxLength={500} disabled={approving} onChange={(event) => setNote(event.target.value)} />
            <div className="mt-3 flex justify-end">
              <Button variant="primary" icon={<Check className="h-3.5 w-3.5" />} loading={approving} disabled={approving || !final?.file} tooltip={!final?.file ? 'There is no final video to approve' : undefined} onClick={() => void approve()}>
                Approve final video
              </Button>
            </div>
            {approveError && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{approveError}</p>}
          </Panel>
        )}
      </div>

      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </Page>
  )
}
