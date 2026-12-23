import { useCallback, useEffect, useState } from 'react'
import { Check, Play, RotateCcw, ScanSearch } from 'lucide-react'
import { frameCountMismatch, type ChapterRenderView, type ChapterScan } from '../../shared/longform-final'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, formatTimecode } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge, type Tone } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { Skeleton } from '../components/ui/Skeleton'
import { Segmented } from '../components/ui/Segmented'
import { ChapterNotePanel, RunChapterDialog } from './ChapterNotePanel'
import { ReviewPanel } from './ReviewPanel'
import { fileSize, phaseSignature } from './content-shared'
import { Disclosure, Fact, SheetGrid, VideoPlayer, useVideoDetail } from './final-shared'
import { clockWithDate, phaseName } from './format'
import { heldHint } from './old-steps'
import { PHASE_STATUS } from './PhaseRow'
import { stamp, useVideoData } from './look-shared'
import { noteDraftName, useDraftsStore } from './use-drafts-store'
import { useVideosStore } from './use-videos-store'

const LIVE = ['running', 'queued', 'stopping']

/** The scan's result as one badge: Clean, Glitch (the scan's verdict), kept with a flag, could not scan, or not scanned. */
function scanBadge(scan: ChapterScan | null): { label: string; tone: Tone } {
  if (!scan) return { label: 'Not scanned', tone: 'neutral' }
  if (scan.glitch && scan.kept) return { label: 'Kept with a flag', tone: 'warning' }
  if (scan.glitch) return { label: 'Glitch', tone: 'danger' }
  if (!scan.ok) return { label: 'Couldn’t scan', tone: 'warning' }
  if (scan.plannedFlashes?.length) return { label: 'Clean (planned flash)', tone: 'success' }
  return { label: 'Clean', tone: 'success' }
}

/** Phase 7: one chapter's render, what the animate task reported and the app's own glitch scan. */
export function ChapterView({ videoId, chapter }: { videoId: string; chapter: string }): React.JSX.Element {
  const detail = useVideoDetail(videoId)
  // A short's render is tall, so its player box is too.
  const tall = detail?.format === 'vertical'
  const phase = detail?.phases.find((entry) => entry.id === chapter) ?? null
  const live = phase ? LIVE.includes(phase.status) : false
  const { data, error, reload } = useVideoData(
    videoId,
    (id) => getApi().longform.chapterRender(id, chapter),
    'Could not read this chapter.',
    { signature: phaseSignature(phase), watchFiles: live, watchRunner: live }
  )

  // A fresh scan answers with the whole view; it stands in until the next read replaces it.
  const [rescanned, setRescanned] = useState<ChapterRenderView | null>(null)
  useEffect(() => setRescanned(null), [data])
  const view = rescanned ?? data

  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
  const [keeping, setKeeping] = useState(false)
  const [keepError, setKeepError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])
  const [running, setRunning] = useState<'start' | 'redo' | null>(null)
  const closeRun = useCallback(() => setRunning(null), [])
  // Overview: the render and its scan. Review: the live player, pointing and review notes (Phase 2).
  const [tab, setTab] = useState<'overview' | 'review'>('overview')
  const [rendering, setRendering] = useState(false)
  const [renderError, setRenderError] = useState<string | null>(null)

  const renderNow = async (): Promise<void> => {
    setRendering(true)
    setRenderError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.renderChapter(videoId, chapter))
    } catch (err) {
      setRenderError(errorMessage(err, 'Could not render this chapter.'))
    } finally {
      setRendering(false)
    }
  }

  // The Note box's text, kept as it is typed (BUG-209). While it is untouched it follows the saved note
  // (saved here, on the row, or by hand).
  const savedNote = phase?.note ?? ''
  const draftName = noteDraftName(videoId, chapter)
  const keptNote = useDraftsStore((s) => s.drafts[draftName])
  const draft = typeof keptNote === 'string' ? keptNote : savedNote
  const setDraft = useCallback((text: string): void => useDraftsStore.getState().keep(draftName, text), [draftName])
  const dropDraft = useCallback((): void => useDraftsStore.getState().keep(draftName, undefined), [draftName])
  // Once it says what is saved, it is no draft any more: left behind, it would bring old text back later.
  const noteLoaded = phase !== undefined && phase !== null
  useEffect(() => { if (noteLoaded && keptNote === savedNote) dropDraft() }, [noteLoaded, keptNote, savedNote, dropDraft])

  const name = view?.title || phaseName(chapter)
  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />

  /** Start or Redo with the dialog's note: saved first when it changed, so the run reads it. */
  const runChapter = async (note: string): Promise<string | null> => {
    const api = getApi().longform
    try {
      if (note.trim() !== savedNote) {
        const saved = await api.setChapterNote(videoId, chapter, note)
        useVideosStore.getState().applyDetail(saved)
        void reload()
      }
      // Saved, or the same but for spaces: from here on the saved note is the one.
      dropDraft()
      useVideosStore.getState().applyDetail(await api.startPhase(videoId, chapter))
      return null
    } catch (err) {
      return errorMessage(err, running === 'start' ? 'Could not start this chapter.' : 'Could not redo this chapter.')
    }
  }

  const keep = async (): Promise<void> => {
    setKeeping(true)
    setKeepError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.keepChapterRender(videoId, chapter))
      void reload()
    } catch (err) {
      setKeepError(errorMessage(err, 'Could not keep this render.'))
    } finally {
      setKeeping(false)
    }
  }

  const askKeep = (): void => setConfirm({
    title: `Keep this render of ${name}?`,
    body: 'BridgeClip scans it once more and marks the chapter done, even if a frame is flagged. Keep it only after watching the flagged moment and seeing nothing missing or broken.',
    confirmLabel: 'Keep render',
    tone: 'primary',
    onConfirm: () => void keep()
  })

  const scanAgain = async (): Promise<void> => {
    setScanning(true)
    setScanError(null)
    try {
      setRescanned(await getApi().longform.rescanChapter(videoId, chapter))
    } catch (err) {
      setScanError(errorMessage(err, 'Could not scan this chapter.'))
    } finally {
      setScanning(false)
    }
  }

  // A chapter that never ran starts; one that ran is redone.
  const fresh = phase?.status === 'ready' || phase?.status === 'locked'
  const locked = phase?.status === 'locked'
  const heldBy = detail && phase ? heldHint(detail, phase) : null
  const header = (
    <PageHeader
      leading={back}
      eyebrow={detail?.title ?? 'Long-form'}
      title={name}
      description="Its model, effort and note before it runs; the render and BridgeClip’s glitch scan after."
      actions={
        <Button
          icon={fresh ? <Play className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
          disabled={!phase || live || locked || heldBy !== null || running !== null}
          tooltip={live ? 'Wait for this chapter to stop first' : locked && phase ? `This chapter needs ${phase.needs.join(', ')} first` : heldBy ?? undefined}
          onClick={() => setRunning(fresh ? 'start' : 'redo')}
        >
          {fresh ? 'Start chapter' : 'Redo chapter'}
        </Button>
      }
    />
  )
  const runDialog = running && (
    <RunChapterDialog
      title={running === 'start' ? `Start ${name}?` : `Redo ${name}?`}
      body={running === 'start'
        ? 'The animate task builds and renders this chapter with the model and effort set below.'
        : 'The chapter renders again and replaces this render, which is kept in .work/previous. Phases that used it, such as the review and the ending, become out of date.'}
      label={running === 'start' ? 'Special instructions for this chapter' : 'What should change?'}
      confirmLabel={running === 'start' ? 'Start chapter' : 'Redo chapter'}
      initialNote={draft}
      onNote={setDraft}
      onConfirm={runChapter}
      onClose={closeRun}
    />
  )

  if (!view) {
    return (
      <Page width="default">
        {header}
        <div className="mt-4 space-y-3">
          {error ? (
            <Callout tone="danger" title="Could not open this chapter" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>
          ) : (
            <div role="status" aria-label="Loading chapter" className="space-y-2">
              <Skeleton className="aspect-video w-full rounded-3xl" />
              <Skeleton className="h-24 rounded-3xl" />
            </div>
          )}
        </div>
        {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
        {runDialog}
      </Page>
    )
  }

  const status = phase ? PHASE_STATUS[phase.status] : null
  const scan = scanBadge(view.appScan)
  // A blocked chapter with a render its animate task finished: in this run, or by its log (a task that
  // found the chapter built can end without writing its log). The person may keep it after watching.
  // Review changes are in the sources but not rendered: the render below is out of date, so it isn't kept.
  // A render of the wrong length is never kept (BUG-097).
  const canKeep = phase?.status === 'blocked' && !!view.render && !phase.renderPending && !phase.fixRun && (phase.canKeep || view.taskStatus === 'done') && !frameCountMismatch(view.appScan?.detail ?? '')
  const length = view.start !== null && view.end !== null ? Math.max(0, view.end - view.start) : null
  const notePanel = detail && phase && (
    <ChapterNotePanel video={detail} phase={phase} live={live} history={view.noteHistory} draft={draft} onDraft={setDraft} onSaved={() => { dropDraft(); void reload() }} />
  )
  const tabs = (
    <Segmented<'overview' | 'review'>
      label="Chapter view"
      value={tab}
      onChange={setTab}
      options={[
        { value: 'overview', label: 'Overview' },
        { value: 'review', label: 'Review', disabled: view.hasSource ? undefined : 'This chapter has no HyperFrames project to review yet' }
      ]}
    />
  )

  if (tab === 'review' && detail && phase) {
    return (
      <Page width="wide">
        {header}
        <div className="mt-4 space-y-3">
          {tabs}
          {phase.renderPending && !phase.fixRun && phase.reason && <Callout tone="warning" title="Render pending">{phase.reason}</Callout>}
          <ReviewPanel video={detail} phase={phase} view={view} />
        </div>
        {runDialog}
      </Page>
    )
  }

  return (
    <Page width="default">
      {header}

      <div className="mt-4 space-y-3">
        {tabs}
        {error && <Callout tone="warning" title="Could not refresh this chapter" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>}
        {phase?.renderPending && !phase.fixRun && phase.reason && (
          <Callout tone="warning" title="Render pending" action={<Button size="sm" variant="primary" loading={rendering} disabled={live || rendering} onClick={() => void renderNow()}>Render chapter</Button>}>
            {phase.reason}
          </Callout>
        )}
        {renderError && <Callout tone="danger" title="Could not render this chapter" onDismiss={() => setRenderError(null)}>{renderError}</Callout>}
        {phase?.status === 'blocked' && phase.reason && (
          <Callout tone="warning" title="This chapter is blocked">
            {phase.reason}{canKeep && !phase.reason.includes('Keep this render') ? ' If the render below looks right, Keep this render; to make a new one, Redo the chapter.' : ''}
          </Callout>
        )}
        {view.checkErrors !== null && view.checkErrors > 0 && (
          <Callout tone="danger" title={view.checkErrors === 1 ? 'The animate check reported 1 error' : `The animate check reported ${view.checkErrors} errors`}>
            Redo the chapter once the cause is fixed.
          </Callout>
        )}

        {/* Before the first render there is nothing to watch yet, so the note comes first. */}
        {!view.render && notePanel}

        <div className="grid gap-3 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <Panel padded={false} className="p-1.5">
            {view.render ? (
              <VideoPlayer file={view.render} label={`Render of ${name}`} version={view.renderBytes} className={tall ? 'mx-auto aspect-[9/16] h-[70vh] max-h-none w-auto max-w-full' : undefined} />
            ) : (
              <div className={cn('flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-xl bg-black/30 px-4 text-center', tall && 'mx-auto aspect-[9/16] h-[70vh] max-h-none w-auto max-w-full')}>
                <p className="text-sm text-ink-muted">{live ? 'This chapter is rendering.' : 'There is no render for this chapter yet.'}</p>
                <p className="text-xs text-ink-subtle">renders/chapters/{chapter}.mp4</p>
              </div>
            )}
          </Panel>

          <div className="space-y-3">
            <Panel>
              <PanelHeader
                title="Render"
                action={status ? <Badge tone={status.tone}>{status.label}</Badge> : undefined}
                description={phase?.finishedAt ? `Finished ${clockWithDate(phase.finishedAt)}` : undefined}
              />
              <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
                <Fact label="Window" value={view.start !== null && view.end !== null ? `${stamp(view.start)} to ${stamp(view.end)}` : null} />
                <Fact label="Length" value={length !== null ? formatTimecode(length * 1000) : null} />
                <Fact label="Frames" value={view.frames !== null ? view.frames.toLocaleString('en-US') : null} />
                <Fact label="File size" value={view.renderBytes !== null ? fileSize(view.renderBytes) : null} />
                <Fact label="Animate task" value={view.taskStatus} />
                <Fact label="Check errors" value={view.checkErrors !== null ? <span className={view.checkErrors > 0 ? 'text-danger' : undefined}>{view.checkErrors}</span> : null} />
              </dl>
              {view.taskScan && (
                <p className="mt-3 break-words text-xs text-ink-muted" data-selectable>
                  <span className="text-ink-subtle">The task&apos;s own scan: </span>
                  <span className="font-mono">{view.taskScan}</span>
                </p>
              )}
            </Panel>

            <Panel>
              <PanelHeader
                title="BridgeClip scan"
                description="Looks at every frame of the render for glitches."
                action={<Badge tone={scan.tone}>{scan.label}</Badge>}
              />
              {view.appScan && (
                <p className="mt-2 font-mono text-2xs tabular text-ink-subtle">
                  {view.appScan.frames !== null ? `${view.appScan.frames.toLocaleString('en-US')} frames · ` : ''}
                  scanned {clockWithDate(view.appScan.scannedAt)}
                  {view.appScan.exitCode !== null ? ` · exit ${view.appScan.exitCode}` : ''}
                </p>
              )}
              {view.appScan?.plannedFlashes && view.appScan.plannedFlashes.length > 0 && (
                <p className="mt-1.5 text-xs text-ink-muted">
                  The scan flagged {view.appScan.plannedFlashes.length === 1 ? 'frame' : 'frames'} <span className="font-mono tabular">{view.appScan.plannedFlashes.join(', ')}</span>, within one frame of a one-frame flash the animate task planned (logs/animate.json), so BridgeClip counts the render as clean. The scan’s own verdict below still says GLITCH.
                </p>
              )}
              {view.appScan && view.appScan.detail.trim() !== '' && (
                <Disclosure className="mt-3" title="Scan detail">
                  <pre className="glass-well max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl p-3 font-mono text-xs leading-relaxed text-ink-muted" data-selectable>{view.appScan.detail}</pre>
                </Disclosure>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <Button size="sm" icon={<ScanSearch className="h-3.5 w-3.5" />} loading={scanning} disabled={!view.render || live || scanning || keeping} tooltip={!view.render ? 'There is no render to scan' : undefined} onClick={() => void scanAgain()}>
                  Scan again
                </Button>
                {canKeep && (
                  <Button size="sm" variant="primary" icon={<Check className="h-3.5 w-3.5" />} loading={keeping} disabled={!view.render || live || scanning || keeping}
                    tooltip={!view.render ? 'There is no render to keep' : 'Watch the flagged moment first'} onClick={askKeep}>
                    Keep this render
                  </Button>
                )}
                <span className="text-2xs text-ink-subtle">{scanning || keeping ? 'Scanning every frame. This can take a few minutes.' : 'Reads every frame, so it can take a few minutes.'}</span>
              </div>
              {scanError && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{scanError}</p>}
              {keepError && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{keepError}</p>}
            </Panel>
          </div>
        </div>

        {view.render && notePanel}

        <Panel>
          <PanelHeader
            title="Contact sheets"
            description={view.sheets.length === 0 ? 'The review makes contact sheets of each chapter. None exist for this one yet.' : <><span className="font-mono tabular">{view.sheets.length}</span> {view.sheets.length === 1 ? 'sheet' : 'sheets'}. Select one to see it full size.</>}
          />
          {view.sheets.length > 0 && <div className="mt-3"><SheetGrid sheets={view.sheets} label={`Contact sheets of ${name}`} /></div>}
        </Panel>
      </div>

      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
      {runDialog}
    </Page>
  )
}
