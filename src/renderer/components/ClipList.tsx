import { SavedStageTimings } from './StageBreakdown'
import { parseJobOutput, type FailedClip, type UnsearchedPart } from '../../shared/job-output'
import { editorProgress } from '../../shared/clip-editor'
import { ClipEditor } from './ClipEditor'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, ChevronDown, Clapperboard, Download, FolderOpen, GalleryHorizontalEnd, ListPlus, Plus, Scissors, Search, Send, Trash2, Youtube } from 'lucide-react'
import { basename, cn, errorMessage } from '../lib/utils'
import { getApi } from '../lib/ipc'
import { clipFilePath } from '../lib/thumbnails'
import { openOrTell } from '../lib/open-or-tell'
import type { ApiCosts, ClipArtifact, JobOutput } from '../store/use-job-store'
import { ClipCard } from './ClipCard'
import { ClipSorter } from './ClipSorter'
import { EditInspector } from './EditInspector'
import { EditorialWeights } from './EditorialWeights'
import { defaultWeights, editorialScore } from '../../shared/editorial'
import { youtubeSourceUrl } from '../../shared/video-source'
import { RunStats } from './RunStats'
import { AddToAutomationDialog } from './AddToAutomationDialog'
import { PostDialog, type PostableClip } from './PostDialog'
import { Page } from './ui/Page'
import { PageHeader } from './ui/PageHeader'
import { Button } from './ui/Button'
import { ConfirmDialog, type ConfirmRequest } from './ui/ConfirmDialog'
import { TextInput } from './ui/Field'
import { Checkbox } from './ui/Checkbox'
import { EmptyState } from './ui/EmptyState'
import { Callout } from './ui/Callout'
import { Segmented } from './ui/Segmented'
import { usePostsStore } from '../store/use-posts-store'
import { useSettingsStore } from '../store/use-settings-store'
import type { LibraryClipPostingStatus } from '../../shared/library-posting'
import type { Page as AppPage } from './Sidebar'

type Sort = 'score' | 'timeline' | 'editorial'

interface ClipListProps {
  output: JobOutput
  /** The directory containing job_output.json, available for Library runs without clips. */
  outputDir?: string
  /** Exact clip linked from an automation bank; independent of editable titles. */
  initialClipIndex?: number
  /** Shown above the title, e.g. a back link from the Library. */
  leading?: ReactNode
  onNewClip?: () => void
  /** Lets the post dialog send the user to Accounts to connect a platform. */
  onNavigate?: (page: AppPage) => void
}

/** Clips the post dialog handles in one go; each is still its own upload and post. */
const MAX_POST_BATCH = 10
const MAX_BANK_BATCH = 30

function toPostable(clip: ClipArtifact): PostableClip {
  return { path: clipFilePath(clip.s3_url), title: clip.summary || `Clip ${clip.clip_index + 1}`, tags: clip.tags, durationMs: clip.duration_ms }
}

export function ClipList(props: ClipListProps): React.JSX.Element {
  return <ClipRun key={`${props.outputDir ?? ''}:${props.output.job_id}`} {...props} />
}

/**
 * What to show after the run was read again: the fresh result when its content differs, otherwise the
 * very object already shown. Every Library change re-reads the open run, whatever changed, and an
 * identical result must not look like a new one (BUG-111).
 */
export function refreshedOutput(shown: JobOutput, fresh: JobOutput): JobOutput {
  return JSON.stringify(shown) === JSON.stringify(fresh) ? shown : fresh
}

function ClipRun(props: ClipListProps): React.JSX.Element {
  const hasEditor = props.output.editor_project === true && !!props.outputDir
  const [editing, setEditing] = useState(false)
  const [opening, setOpening] = useState(hasEditor)
  const [remaining, setRemaining] = useState<number | null>(null)
  const [editorError, setEditorError] = useState<string | null>(null)
  const [output, setOutput] = useState(props.output)
  const shownRef = useRef(output)
  shownRef.current = output
  const { outputDir } = props
  // The page hands down a new result when the Library changed elsewhere (the Assistant deleted clips
  // from this run, say). It is a signal to read the run again, not content to show: that result and a
  // local one (a delete, an export) are separate reads with no order between them. Each read gets a
  // number and only the latest one issued is applied, so an older read can never bring a deleted clip
  // back or hide a newer change (BUG-111). A run that is gone is the page's to close.
  const readSeq = useRef(0)
  const reread = useCallback((): void => {
    if (!outputDir) return
    const seq = ++readSeq.current
    void getApi().history.getJob(outputDir).then((raw) => {
      if (seq !== readSeq.current) return
      const fresh = raw ? parseJobOutput(raw) : null
      if (!fresh) return
      const next = refreshedOutput(shownRef.current, fresh)
      if (next === shownRef.current) return
      setOutput(next)
      if (hasEditor) void getApi().editor.open(outputDir).then((session) => setRemaining(editorProgress(session.project.candidates).remaining)).catch(() => {})
    }).catch(() => {})
  }, [outputDir, hasEditor])
  const seenProp = useRef(props.output)
  useEffect(() => {
    if (seenProp.current === props.output) return
    seenProp.current = props.output
    reread()
  }, [props.output, reread])
  useEffect(() => {
    if (!hasEditor) return
    let active = true
    void getApi().editor.open(props.outputDir!).then((session) => {
      if (!active) return
      const { remaining } = editorProgress(session.project.candidates)
      setRemaining(remaining)
      setEditing(props.initialClipIndex === undefined && props.output.clips.length === 0 && remaining > 0)
    }).catch((cause) => {
      if (active) setEditorError(errorMessage(cause, 'Could not read editor progress. Open the editor to retry.'))
    }).finally(() => { if (active) setOpening(false) })
    return () => { active = false }
  // Choose the landing view once per run, without interrupting active edits.
  }, [hasEditor, props.outputDir])
  if (opening) return <Page width="wide">{props.leading}<p className="mt-4 text-sm text-ink-muted" role="status">Opening clips…</p></Page>
  const unsearched = unsearchedNotice(output)
  // Beside Back, never around it: the editor takes Back's click to save first.
  const notice = unsearched && <Callout tone="warning" className="mt-3"><span className="text-ink-muted">{unsearched}</span></Callout>
  if (editing && props.outputDir) return <ClipEditor key={props.outputDir} outputDir={props.outputDir} leading={props.leading} runNotice={notice} onExports={async () => {
    const [raw, session] = await Promise.all([getApi().history.getJob(props.outputDir!), getApi().editor.open(props.outputDir!)])
    const fresh = parseJobOutput(raw)
    if (!fresh) throw new Error('Could not load the exported clips. Reopen this Library item to retry.')
    setOutput(fresh); setRemaining(editorProgress(session.project.candidates).remaining)
    setEditorError(null); setEditing(false)
    // Drops any read still on its way from before the export, and reads once more after it.
    reread()
  }} />
  return <GeneratedClipList {...props} output={output} onOutputChanged={(fresh) => {
    setOutput(fresh)
    // A local result is shown at once; one read issued after it settles the order with any other change.
    reread()
    if (hasEditor) void getApi().editor.open(props.outputDir!).then((session) => setRemaining(editorProgress(session.project.candidates).remaining))
      .catch((cause) => setEditorError(errorMessage(cause)))
  }} editor={hasEditor ? { remaining, error: editorError, onOpen: () => setEditing(true) } : undefined} />
}

function GeneratedClipList({ output, outputDir: runDirectory, leading, onNewClip, onNavigate, initialClipIndex, editor, onOutputChanged }: ClipListProps & {
  editor?: { remaining: number | null; error: string | null; onOpen: () => void }
  onOutputChanged: (output: JobOutput) => void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [focusedClip, setFocusedClip] = useState(initialClipIndex)
  const search = query.trim().toLowerCase()
  const filtering = focusedClip !== undefined || search.length > 0
  const sourceUrl = youtubeSourceUrl(output.source_video_url)
  const postRecords = usePostsStore((state) => state.posts)
  const refreshError = usePostsStore((state) => state.error)
  const configured = useSettingsStore((state) => state.zernioConfigured)
  const [postingStatus, setPostingStatus] = useState<LibraryClipPostingStatus[] | null>(null)
  const [postingError, setPostingError] = useState<string | null>(null)
  const [postedExpanded, setPostedExpanded] = useState(false)
  const [unpostedExpanded, setUnpostedExpanded] = useState(true)
  const [statusRetry, setStatusRetry] = useState(0)
  const [sort, setSort] = useState<Sort>('score')
  const [weights, setWeights] = useState({ ...defaultWeights })
  const hasEditorial = output.clips.some((c) => c.editorial?.status === 'success')
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [sorting, setSorting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const deletingRef = useRef(false)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])
  const [posting, setPosting] = useState<PostableClip[] | null>(null)
  const [bankClips, setBankClips] = useState<number[] | null>(null)
  const [addedToBank, setAddedToBank] = useState(false)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const exportingRef = useRef(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Older BridgeClip engine runs do not record output format; use the first thumbnail for those.
  const [aspect, setAspect] = useState<number | null>(null)
  const settings = output.metrics?.requested_settings
  // The Twitch chat check's one-line result, when the run had a chat file.
  const chatCheck = output.metrics?.chat_check
  // Review by Gemini Decision's one-line result: which model checked how many clips, and any kept without its review.
  const geminiReview = output.metrics?.gemini_review
  const requestedAspect = settings && typeof settings === 'object' && !Array.isArray(settings)
    ? (settings as Record<string, unknown>).aspect_ratio : null
  const videoSpeed = settings && typeof settings === 'object' && !Array.isArray(settings)
    ? (settings as Record<string, unknown>).video_speed : null
  const vertical = requestedAspect === '9:16' ? true : requestedAspect === '16:9' ? false : aspect == null ? true : aspect < 1

  useEffect(() => () => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
  }, [])

  // A changed result clears what was said about the old one. It leaves the Post dialog, the
  // add-to-automation dialog, the inspector and the selection alone: the result also changes when the
  // Library is changed elsewhere, and that must not close a dialog mid-upload (BUG-072, BUG-111). Clips
  // that are gone leave the selection below, and main refuses an action on a clip that no longer exists.
  // The shape of the clips stays too: a card reports it once, when its thumbnail loads.
  useEffect(() => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    setAddedToBank(false)
    setExportError(null)
    setNotice(null)
  }, [output])

  const [inspectEdits, setInspectEdits] = useState(false)
  // Stable: the Post dialog and others set their focus again when they get a new one (BUG-223).
  const closeSorting = useCallback(() => setSorting(false), [])
  const closePosting = useCallback(() => setPosting(null), [])
  const closeBank = useCallback(() => setBankClips(null), [])
  const closeInspector = useCallback(() => setInspectEdits(false), [])
  const firstClip = output.clips[0]
  const outputDir = runDirectory ?? (firstClip ? clipFilePath(firstClip.s3_url).replace(/[\\/][^\\/]+$/, '') : '')

  const asPostable = (clip: ClipArtifact): PostableClip => ({ ...toPostable(clip), library: { outputDir, clipIndex: clip.clip_index } })

  useEffect(() => {
    if (!configured) return
    void usePostsStore.getState().refresh()
    const timer = window.setInterval(() => { void usePostsStore.getState().refresh() }, 30000)
    return () => window.clearInterval(timer)
  }, [configured])

  useEffect(() => {
    let active = true
    setPostingError(null)
    if (!outputDir) { setPostingStatus(null); return }
    void getApi().history.postingStatus(outputDir).then((statuses) => { if (active) setPostingStatus(statuses) })
      .catch((cause) => { if (active) { setPostingStatus(null); setPostingError(errorMessage(cause, 'Could not read posting history.')) } })
    return () => { active = false }
  }, [outputDir, postRecords, statusRetry])

  useEffect(() => { setPostingStatus(null); setPostedExpanded(false); setUnpostedExpanded(true) }, [outputDir])

  const topIndex = useMemo(() => {
    let best: ClipArtifact | null = null
    for (const clip of output.clips) if (!best || clip.virality_score > best.virality_score) best = clip
    return best?.clip_index ?? null
  }, [output.clips])

  const clips = useMemo(() => {
    const list = output.clips.filter((clip) => {
      if (focusedClip !== undefined && clip.clip_index !== focusedClip) return false
      return !search || [clip.summary, `Clip ${clip.clip_index + 1}`, ...(clip.tags ?? [])].join(' ').toLowerCase().includes(search)
    })
    if (sort === 'editorial') return list.sort((a, b) => (editorialScore(b.editorial, weights) ?? -1) - (editorialScore(a.editorial, weights) ?? -1))
    return sort === 'score'
      ? list.sort((a, b) => b.virality_score - a.virality_score)
      : list.sort((a, b) => a.start_time_ms - b.start_time_ms)
  }, [output.clips, sort, weights, focusedClip, search])

  const statusByClip = new Map(postingStatus?.map((status) => [status.clipIndex, status]))
  const unposted = clips.filter((clip) => statusByClip.get(clip.clip_index)?.state !== 'posted')
  const posted = clips.filter((clip) => statusByClip.get(clip.clip_index)?.state === 'posted')
  const visibleClips = filtering ? clips : [...(unpostedExpanded ? unposted : []), ...(postedExpanded ? posted : [])]
  const visibleIds = visibleClips.map((clip) => clip.clip_index).join(',')
  useEffect(() => {
    const visible = new Set(visibleIds.split(',').filter(Boolean).map(Number))
    setSelected((previous) => new Set([...previous].filter((index) => visible.has(index))))
  }, [visibleIds])
  const allSelected = visibleClips.length > 0 && visibleClips.every((clip) => selected.has(clip.clip_index))

  const toggle = (index: number): void => {
    if (deletingRef.current) return
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const deleteSelected = async (indices: number[]): Promise<void> => {
    if (deletingRef.current || exportingRef.current) return
    deletingRef.current = true; setDeleting(true); setDeleteError(null)
    try {
      if (typeof getApi().history.deleteClips !== 'function') throw new Error('Restart BridgeClip to enable deleting selected clips.')
      const fresh = await getApi().history.deleteClips(outputDir, indices)
      onOutputChanged(fresh)
      setSelected(new Set()); setStatusRetry((value) => value + 1)
    } catch (cause) {
      // A cleanup failure can happen after the manifest was committed. Refresh
      // from disk so removed clips are never left available for posting/export.
      try {
        const fresh = parseJobOutput(await getApi().history.getJob(outputDir))
        if (fresh && JSON.stringify(fresh.clips) !== JSON.stringify(output.clips)) onOutputChanged(fresh)
      } catch { /* Keep the original deletion error visible. */ }
      setDeleteError(errorMessage(cause, 'Could not delete the selected clips. Please try again.'))
    } finally { deletingRef.current = false; setDeleting(false) }
  }
  const confirmDelete = (indices: number[]): void => {
    const targets = output.clips.filter((clip) => indices.includes(clip.clip_index))
    const picked = targets.map((clip) => clip.clip_index)
    if (!picked.length || deletingRef.current || exportingRef.current) return
    setConfirm({
      title: `Delete ${picked.length === 1 ? 'this clip' : `these ${picked.length} clips`}?`,
      body: <>Permanently delete {picked.length === 1 ? `“${targets[0].summary || `Clip ${targets[0].clip_index + 1}`}” and its local video file` : `the ${picked.length} selected clips and their local video files`}? This cannot be undone. Your source video, transcript and editor edits will be kept. Published posts and copies in automation banks or other folders will remain.</>,
      confirmLabel: picked.length === 1 ? 'Delete clip' : 'Delete clips',
      onConfirm: () => { void deleteSelected(picked) }
    })
  }

  const exportSelected = async (): Promise<void> => {
    const picked = clips.filter((c) => selected.has(c.clip_index))
    if (picked.length === 0 || exportingRef.current || deletingRef.current) return
    exportingRef.current = true
    setExporting(true)
    setExportError(null)
    try {
      const result = await getApi().clips.bulkExport(
        picked.map((c) => ({ path: clipFilePath(c.s3_url), name: c.summary || `Clip ${c.clip_index + 1}` }))
      )
      if (result.success) {
        setAddedToBank(false)
        setNotice(`Exported ${result.count} clip${result.count === 1 ? '' : 's'}${result.destDir ? ` to ${basename(result.destDir)}` : ''}${result.failedCount ? `; ${result.failedCount} could not be copied` : ''}`)
        if (noticeTimer.current) clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(() => setNotice(null), 3500)
      } else if (result.failedCount) {
        setExportError('No clips could be copied to that folder.')
      }
    } catch (err) {
      setExportError(errorMessage(err, 'Could not export clips. Please try again.'))
    } finally {
      exportingRef.current = false
      setExporting(false)
    }
  }

  const costs = readCosts(output.metrics?.api_costs)
  const framingNotice = framingProblem(output, vertical)
  const analysisNotice = sourceAnalysisNotice(output)
  const missing = [unsearchedNotice(output), failedClipsNotice(output)].filter((text): text is string => !!text)
  const leftOut = [rejectedClipsNotice(output), keptPausesNotice(output)].filter(Boolean).join(' ')

  const renderGrid = (items: ClipArtifact[]): React.JSX.Element => (
        <div
          className={cn(
            'mt-4 grid gap-5',
            vertical
              ? 'grid-cols-[repeat(auto-fill,minmax(200px,1fr))]'
              : 'grid-cols-[repeat(auto-fill,minmax(280px,1fr))]'
          )}
        >
          {items.map((clip) => (
            <ClipCard
              key={clip.clip_index}
              clip={clip}
              postingStatus={statusByClip.get(clip.clip_index)}
              vertical={vertical}
              topPick={clip.clip_index === topIndex && clips.length > 1}
              selected={selected.has(clip.clip_index)}
              selecting={selected.size > 0}
              onToggleSelect={() => toggle(clip.clip_index)}
              onAspect={aspect == null ? setAspect : undefined}
              onPost={() => setPosting([asPostable(clip)])}
              onAddToAutomation={outputDir ? () => setBankClips([clip.clip_index]) : undefined}
              onDelete={outputDir ? () => confirmDelete([clip.clip_index]) : undefined}
              actionsDisabled={deleting || exporting}
              onSetPosted={outputDir ? async (posted) => {
                if (!getApi().history.setPosted) throw new Error('Restart BridgeClip to enable manual posted marks.')
                await getApi().history.setPosted(outputDir, clip.clip_index, posted)
                setStatusRetry((value) => value + 1)
                if (posted) setPostedExpanded(true)
                else setUnpostedExpanded(true)
              } : undefined}
            />
          ))}
        </div>
  )

  return (
    <Page width="wide">
      <PageHeader
        leading={leading}
        eyebrow={leading ? undefined : 'Your clips'}
        title={output.source_video_title || 'Untitled video'}
        description={editor?.remaining ? `${editor.remaining} clip${editor.remaining === 1 ? '' : 's'} left to finish` : undefined}
        actions={
          <>
            {editor && <Button disabled={deleting} variant={editor.remaining ? 'primary' : 'ghost'} icon={<Scissors className="h-4 w-4" />} onClick={editor.onOpen}>
              {editor.remaining ? 'Continue editing' : 'Open editor'}
            </Button>}
            {outputDir && <Button onClick={() => setInspectEdits(true)}>Inspect transcript & edits</Button>}
            {sourceUrl && <Button iconOnly icon={<Youtube className="h-4 w-4" />} aria-label="Open original video on YouTube" title="Open original video on YouTube"
              onClick={() => { setExportError(null); void getApi().shell.openPath(sourceUrl).catch(() => setExportError('Could not open the original video in your browser.')) }} />}
            {outputDir && (
              <Button icon={<FolderOpen className="h-3.5 w-3.5" />} onClick={() => openOrTell(() => getApi().shell.openPath(outputDir), setExportError, 'Could not open this run’s folder.')}>
                Open folder
              </Button>
            )}
            {onNewClip && (
              <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={onNewClip}>
                New clip
              </Button>
            )}
          </>
        }
      />

      {editor?.error && <Callout tone="warning" className="mt-3">{editor.error}</Callout>}

      {typeof videoSpeed === 'number' && videoSpeed > 1 && (
        <p className="mt-3 text-xs text-ink-muted">All clips exported at {videoSpeed}× speed · Original voice pitch</p>
      )}

      {typeof chatCheck === 'string' && <p className="mt-3 text-xs text-ink-muted">{chatCheck.slice(0, 300)}</p>}
      {typeof geminiReview === 'string' && <p className="mt-3 text-xs text-ink-muted">{geminiReview.slice(0, 300)}</p>}

      {(deleteError || exportError) && (
        <Callout tone="danger" className="mt-3" onDismiss={() => { setExportError(null); setDeleteError(null) }}>
          {deleteError || exportError}
        </Callout>
      )}

      <div className="mt-4">
        <RunStats key={output.job_id} output={output} costs={costs} videoSpeed={typeof videoSpeed === 'number' && videoSpeed > 1 ? videoSpeed : null} />
      </div>

      <SavedStageTimings stages={output.metrics?.pipeline_stages} diagnostics={output.metrics?.diagnostics} />
      {leftOut && <p className="mt-3 text-xs text-ink-muted">{leftOut}</p>}
      {missing.map((text) => (
        <Callout key={text} tone="warning" className="mt-3">
          <span className="text-ink-muted">{text}</span>
        </Callout>
      ))}
      {framingNotice && (
        <Callout tone="warning" className="mt-3">
          <span className="text-ink-muted">{framingNotice}</span>
        </Callout>
      )}

      {analysisNotice && (
        <Callout tone="warning" className="mt-3">
          <span className="text-ink-muted">{analysisNotice}</span>
        </Callout>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <TextInput className="w-full max-w-sm" aria-label="Search clips" placeholder="Search clips by title, tag or number"
          value={query} onChange={(event) => { setQuery(event.target.value); setFocusedClip(undefined) }}
          leading={<Search className="h-3.5 w-3.5" />} />
        {focusedClip !== undefined && <span className="text-sm text-ink-muted">From content bank · Clip {focusedClip + 1}</span>}
        {filtering && <Button size="sm" variant="ghost" onClick={() => { setQuery(''); setFocusedClip(undefined) }}>Show all clips</Button>}
      </div>

      {/* Floating glass toolbar; sticks just below the 40px title-bar strip. */}
      <div className="glass-thick sticky top-0 z-20 mt-4 flex items-center justify-between gap-3 rounded-2xl py-1.5 pl-3 pr-1.5">
        <div className="flex min-w-0 items-center gap-3">
          <Checkbox
            disabled={deleting}
            checked={allSelected}
            indeterminate={selected.size > 0 && !allSelected}
            onChange={() => setSelected(allSelected ? new Set() : new Set(visibleClips.map((c) => c.clip_index)))}
            label="Select all clips"
          />
          <span className="whitespace-nowrap text-sm text-ink-muted">
            {selected.size > 0 ? (
              <>
                <span className="font-medium text-ink">{selected.size}</span> selected
              </>
            ) : (
              filtering ? `${clips.length} of ${output.clips.length} clips` : `${clips.length} clips`
            )}
          </span>
          {notice && (
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate rounded-full bg-success/[0.1] px-2.5 py-1 text-xs text-success shadow-[inset_0_0_0_1px_rgb(var(--success)/0.25)] animate-fade-in">
              <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={3} />
              <span className="truncate">{notice}</span>
              {addedToBank && onNavigate && <button className="shrink-0 font-semibold underline underline-offset-2" onClick={() => onNavigate('automations')}>View bank</button>}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {selected.size > 0 && (
            <div className="flex items-center gap-1.5 animate-fade-in">
              <Button variant="ghost" size="sm" disabled={deleting} onClick={() => setSelected(new Set())}>
                Clear
              </Button>
              <Button
                size="sm"
                icon={<Send className="h-3.5 w-3.5" />}
                disabled={deleting || selected.size > MAX_POST_BATCH}
                title={selected.size > MAX_POST_BATCH ? `Post up to ${MAX_POST_BATCH} clips at a time` : undefined}
                onClick={() => setPosting(clips.filter((c) => selected.has(c.clip_index)).map(asPostable))}
              >
                Post {selected.size}
              </Button>
              {outputDir && <Button
                size="sm"
                icon={<ListPlus className="h-3.5 w-3.5" />}
                disabled={deleting || selected.size > MAX_BANK_BATCH}
                title={selected.size > MAX_BANK_BATCH ? `Add up to ${MAX_BANK_BATCH} clips at a time` : 'Copy selected clips to an automation content bank'}
                onClick={() => setBankClips(clips.filter((clip) => selected.has(clip.clip_index)).map((clip) => clip.clip_index))}
              >
                Add {selected.size} to automation
              </Button>}
              <Button
                size="sm"
                variant="primary"
                loading={exporting}
                disabled={deleting}
                icon={<Download className="h-3.5 w-3.5" />}
                onClick={exportSelected}
              >
                Export {selected.size}
              </Button>
              {outputDir && <Button variant="danger" size="sm" iconOnly aria-label="Delete selected clips" title="Delete selected clips"
                icon={<Trash2 className="h-3.5 w-3.5" />} loading={deleting} disabled={exporting} onClick={() => confirmDelete(clips.filter((clip) => selected.has(clip.clip_index)).map((clip) => clip.clip_index))} />}
              <span aria-hidden className="mx-1 h-5 w-px bg-white/10" />
            </div>
          )}
          {visibleClips.length > 1 && outputDir && selected.size === 0 && <Button size="sm" icon={<GalleryHorizontalEnd className="h-3.5 w-3.5" />} disabled={deleting || exporting}
            tooltip="Watch the clips one by one and keep or skip them with the arrow keys" onClick={() => setSorting(true)}>
            Keep or skip
          </Button>}
          <Segmented<Sort>
            label="Sort clips"
            size="sm"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'score', label: 'Best first' },
              ...(hasEditorial ? [{ value: 'editorial' as const, label: 'Editorial' }] : []),
              { value: 'timeline', label: 'Timeline' }
            ]}
          />
        </div>
      </div>

      {hasEditorial && <EditorialWeights value={weights} onChange={setWeights} />}
      {filtering ? (
        clips.length ? renderGrid(clips) : <EmptyState className="mt-4" icon={<Search />}
          title={focusedClip !== undefined ? 'This clip is no longer in this run' : 'No clips match your search'}
          description={focusedClip !== undefined ? 'Show all clips to browse the remaining exports.' : 'Try another title, tag or clip number.'} />
      ) : clips.length === 0 ? (
        <EmptyState
          className="mt-4"
          icon={<Clapperboard />}
          title="No clips in this run"
          description={editor ? 'No saved exports remain. Open the editor to bake more clips.' : 'There are no saved clips in this run.'}
        />
      ) : (
        <>
          <div className="mt-4 flex justify-end">
            <Button size="sm" variant="ghost" onClick={() => { void usePostsStore.getState().refresh(true); setStatusRetry((value) => value + 1) }}>Refresh post status</Button>
          </div>
          {postingError && <Callout tone="warning" className="mt-3">{postingError} Clips are listed together below.</Callout>}
          {configured && refreshError && !postingError && <Callout tone="warning" className="mt-3">{refreshError} Showing saved posting status.</Callout>}
          {!postingStatus && !postingError && <p role="status" className="mt-2 text-xs text-ink-muted">Checking posting history…</p>}
          <ClipGroup title={postingStatus ? 'Not Posted' : 'Clips'} count={unposted.length} expanded={unpostedExpanded} onToggle={() => setUnpostedExpanded((value) => !value)}>
            {unposted.length ? renderGrid(unposted) : <p className="mt-3 text-sm text-ink-muted">All clips in this run have been posted.</p>}
          </ClipGroup>
          {postingStatus && <ClipGroup title="Posted" count={posted.length} expanded={postedExpanded} onToggle={() => setPostedExpanded((value) => !value)}>
            {posted.length ? renderGrid(posted) : <p className="mt-3 text-sm text-ink-muted">No clips in this run have been posted yet.</p>}
          </ClipGroup>}
        </>
      )}

      {sorting && <ClipSorter
        clips={visibleClips}
        run={outputDir}
        vertical={vertical}
        onClose={closeSorting}
        onKeep={(indices) => {
          // Posting history can arrive while sorting: a clip that moved to a folded group must not be selected unseen.
          const shown = new Set(visibleClips.map((clip) => clip.clip_index))
          setSelected(new Set(indices.filter((index) => shown.has(index))))
          setSorting(false)
        }}
        onDeleteSkipped={(indices) => { setSorting(false); confirmDelete(indices) }}
      />}
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
      {posting && <PostDialog clips={posting} onClose={closePosting} onNavigate={onNavigate} />}
      {inspectEdits && <EditInspector outputDir={outputDir} onClose={closeInspector} />}
      {bankClips && outputDir && <AddToAutomationDialog
        outputDir={outputDir}
        clipIndices={bankClips}
        onClose={closeBank}
        onAdded={(name) => {
          setBankClips(null)
          setSelected(new Set())
          setAddedToBank(true)
          setNotice(`Added ${bankClips.length} clip${bankClips.length === 1 ? '' : 's'} to ${name}.`)
          if (noticeTimer.current) clearTimeout(noticeTimer.current)
          noticeTimer.current = setTimeout(() => setNotice(null), 6000)
        }}
      />}
    </Page>
  )
}

function ClipGroup({ title, count, expanded, onToggle, children }: { title: string; count: number; expanded: boolean; onToggle: () => void; children: ReactNode }): React.JSX.Element {
  const id = useId()
  return <section className="mt-4">
    <h2>
      <button type="button" id={`${id}-heading`} aria-expanded={expanded} aria-controls={`${id}-content`} onClick={onToggle}
        className="glass-well flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left text-base font-semibold text-ink transition-colors hover:bg-white/[0.06]">
        <ChevronDown aria-hidden className={cn('h-4 w-4 shrink-0 text-ink-muted transition-transform', !expanded && '-rotate-90')} />
        <span>{title}</span><span className="ml-auto font-mono text-sm font-normal tabular text-ink-muted">{count}</span>
      </button>
    </h2>
    <div id={`${id}-content`} role="region" aria-labelledby={`${id}-heading`} hidden={!expanded}>{expanded && children}</div>
  </section>
}

/** Quiet link that returns from a run to the list it was opened from (ClipList's `leading`). */
export function BackLink({ label, onClick }: { label: string; onClick: () => void }): React.JSX.Element {
  return (
    <button
      onClick={onClick}
      className="-ml-2 inline-flex h-6 items-center gap-1 rounded-full pl-1.5 pr-2.5 text-xs font-medium text-ink-muted transition-colors duration-150 hover:bg-white/[0.06] hover:text-ink"
    >
      <ArrowLeft className="h-3.5 w-3.5" />
      {label}
    </button>
  )
}

/** Persisted runs may contain incomplete cost data; only display complete sections. */
function readCosts(value: unknown): ApiCosts | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const amount = raw.total_estimated_cost_usd
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null
  const section = (name: string): Record<string, unknown> | null => {
    const part = raw[name]
    return part && typeof part === 'object' && !Array.isArray(part) ? part as Record<string, unknown> : null
  }
  const validMoney = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
  const result: ApiCosts = { total_estimated_cost_usd: amount, ...(raw.cost_incomplete === true ? { cost_incomplete: true } : {}) }
  const transcription = section('transcription')
  if (transcription && typeof transcription.provider === 'string' && typeof transcription.model === 'string' &&
      validMoney(transcription.audio_duration_seconds) && validMoney(transcription.estimated_cost_usd)) {
    result.transcription = transcription as unknown as NonNullable<ApiCosts['transcription']>
  }
  const planning = section('planning')
  if (planning && typeof planning.model === 'string' && validMoney(planning.total_tokens) &&
      validMoney(planning.attempts) && validMoney(planning.estimated_cost_usd)) {
    result.planning = planning as unknown as NonNullable<ApiCosts['planning']>
  }
  const layoutVision = section('layout_vision')
  if (layoutVision && typeof layoutVision.model === 'string' && validMoney(layoutVision.estimated_cost_usd)) {
    result.layout_vision = layoutVision as unknown as NonNullable<ApiCosts['layout_vision']>
  }
  for (const key of ['source_context', 'editorial', 'editorial_vision', 'editorial_repair'] as const) {
    const part = section(key)
    if (part && typeof part.provider === 'string' && typeof part.model === 'string' && validMoney(part.estimated_cost_usd)) {
      result[key] = { provider: part.provider, model: part.model, estimated_cost_usd: part.estimated_cost_usd }
    }
  }
  return result
}

/** Explain when a vertical clip kept its whole frame or fell back during rendering. */
export function framingProblem(output: JobOutput, vertical: boolean): string | null {
  if (!vertical || output.clips.length === 0) return null
  const requested = output.metrics?.requested_settings
  const style = requested && typeof requested === 'object' && !Array.isArray(requested) ? (requested as Record<string, unknown>).layout_style : 'auto'
  // Full frame follows the speaker, so it needs the analysis as much as Auto does (BUG-313).
  if (style !== 'auto' && style !== 'fill') return null
  if (output.metrics?.smart_framing_available === false) {
    return 'Smart framing was unavailable, so every clip used the classic whole-frame layout. OpenCV or the face model is missing from the engine; run Settings → System check.'
  }
  const fallbacks = output.clips.filter((clip) => clip.render_fallback).length
  const notices: string[] = []
  if (fallbacks > 0) {
    notices.push(`${fallbacks} of ${output.clips.length} clips couldn't render with smart framing and used the classic whole-frame layout instead.`)
  }
  const clipIndices = new Set(output.clips.map((clip) => clip.clip_index))
  const layouts = output.metrics?.clip_layouts
  /** "clip 2" or "clips 1, 3 and 4 more": the clips with this framing status, or null. */
  const clipsWith = (status: string): string | null => {
    const found = new Set<number>()
    for (const layout of Array.isArray(layouts) ? layouts : []) {
      if (layout && typeof layout === 'object' && layout.framing_status === status &&
        Number.isSafeInteger(layout.clip_index) && clipIndices.has(layout.clip_index)) found.add(layout.clip_index)
    }
    if (found.size === 0) return null
    const sorted = [...found].sort((a, b) => a - b)
    const shown = sorted.slice(0, 5).map((index) => index + 1).join(', ')
    return `clip${sorted.length === 1 ? '' : 's'} ${shown}${sorted.length > 5 ? ` and ${sorted.length - 5} more` : ''}`
  }
  const failed = clipsWith('analysis_failed')
  if (failed) {
    notices.push(`Smart framing couldn’t analyze the picture for ${failed}, so the whole frame is shown there. Run the video again, or set the framing yourself with Review & edit.`)
  }
  const wholeFrame = style === 'auto' ? clipsWith('whole_frame_auto') : null
  if (wholeFrame) {
    notices.push(`Smart framing kept the whole frame for ${wholeFrame}. Review the framing if you expected a closer crop.`)
  }
  return notices.join(' ') || null
}

const UNSEARCHED_WORDS: Record<UnsearchedPart['reason'], string> = {
  busy: 'the AI service was busy',
  timeout: 'the AI service took too long to answer',
  refused: 'the AI service refused them',
  unreadable: 'the AI service gave no usable answer',
  unavailable: 'the AI service could not be reached'
}

/** Which minutes of the video no request could search, and why (BUG-205). */
export function unsearchedNotice(output: JobOutput): string | null {
  const parts = output.metrics?.unsearched_parts
  if (!Array.isArray(parts) || parts.length === 0) return null
  const lines = (parts as UnsearchedPart[]).map((part) =>
    `Minutes ${Math.floor(part.start_ms / 60_000)} to ${Math.ceil(part.end_ms / 60_000)} weren’t searched: ${UNSEARCHED_WORDS[part.reason]}.`)
  return `${lines.join(' ')} To look for clips there, make a new job with that part of the video as its range.`
}

const FAILED_WORDS: Record<FailedClip['reason'], string> = {
  disk_full: 'the drive was full',
  timeout: 'making them took too long',
  render: 'the video tool stopped with an error',
  save: 'they could not be saved to your output folder',
  other: 'something unexpected went wrong'
}

/** Planned clips that could not be made, with the reason and their titles (BUG-204). */
export function failedClipsNotice(output: JobOutput): string | null {
  const failed = output.metrics?.failed_clips
  if (!Array.isArray(failed) || failed.length === 0) return null
  const clips = failed as FailedClip[]
  const planned = output.metrics?.planned_clip_count
  const total = typeof planned === 'number' && planned >= clips.length ? planned : clips.length + output.clips.length
  const reasons = [...new Set(clips.map((clip) => clip.reason))]
  const why = reasons.length === 1 ? FAILED_WORDS[reasons[0]]
    : reasons.map((reason) => `${FAILED_WORDS[reason]} (${clips.filter((clip) => clip.reason === reason).length})`).join(', ')
  const titles = clips.map((clip) => clip.title).filter(Boolean)
  const more = titles.length > 3 ? ` and ${titles.length - 3} more` : ''
  return `${clips.length} of ${total} clip${total === 1 ? '' : 's'} could not be made: ${why}.` +
    (titles.length ? ` Missing: ${titles.slice(0, 3).map((title) => `“${title}”`).join(', ')}${more}.` : '')
}

/** Clips the review turned down after seeing the finished cut: a choice, not a failure. */
export function rejectedClipsNotice(output: JobOutput): string | null {
  const count = output.metrics?.rejected_clip_count
  if (typeof count !== 'number' || count <= 0) return null
  return `The review left out ${count} more clip${count === 1 ? '' : 's'} after checking the finished cut.`
}

/** Clips that kept pauses the review had no questions left for (BUG-281). */
export function keptPausesNotice(output: JobOutput): string | null {
  const count = output.metrics?.clips_with_unreviewed_cuts
  if (typeof count !== 'number' || count <= 0) return null
  return `${count} clip${count === 1 ? ' keeps' : 's keep'} some pauses that could have been cut: the review checks a limited number of cuts in one job. To cut them yourself, make a new job with Review & edit.`
}

export function sourceAnalysisNotice(output: JobOutput): string | null {
  if (output.metrics?.planning_source !== 'visual') return null
  if (output.metrics.transcription_status === 'no_speech') {
    return 'No speech was detected. Clips were selected from sampled video frames, and spoken-word captions are unavailable for this run.'
  }
  if (output.metrics.transcription_status === 'failed') {
    return 'Transcription failed. Clips were selected from sampled video frames, and spoken-word captions are unavailable for this run.'
  }
  return null
}
