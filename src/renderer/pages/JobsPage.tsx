import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Ban, FileText, FolderOpen, ListVideo, Pencil, Play, Plus, RefreshCw, RotateCcw, Search, Trash2, X } from 'lucide-react'
import type { HistoryEntry } from '../../preload/index'
import { MAX_PARALLEL_JOBS } from '../../shared/jobs'
import { EditInspector, InspectEditsButton } from '../components/EditInspector'
import { BackLink } from '../components/ClipList'
import { JobFailure, JobProgress, RetryActions, STAGE_LABELS } from '../components/JobProgress'
import type { Page as AppPage } from '../components/Sidebar'
import { StatusDot } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { ActionMenu } from '../components/ui/ActionMenu'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { Callout } from '../components/ui/Callout'
import { EmptyState } from '../components/ui/EmptyState'
import { TextInput } from '../components/ui/Field'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel } from '../components/ui/Panel'
import { ProgressRing } from '../components/ui/ProgressBar'
import { Skeleton } from '../components/ui/Skeleton'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, formatDate, formatDuration, formatRelativeDate, formatTimecode, formatUsd, sourceLabel } from '../lib/utils'
import { isJobActive, useActiveJobs, useJobStore, type Job } from '../store/use-job-store'
import { useJobStartStore, type StartResult } from '../store/use-job-start-store'
import { useSettingsStore } from '../store/use-settings-store'
import { runsElsewhere } from '../lib/runs-elsewhere'

type Filter = 'all' | HistoryEntry['status']

/**
 * A run a job left without a result can be deleted here; its files (a saved transcript, a stopped
 * Review & edit run's source copy) are otherwise only reachable in a file manager (BUG-032). Completed
 * runs are deleted from Library.
 */
export function canDeleteRun(entry: Pick<HistoryEntry, 'status'>): boolean {
  return entry.status === 'failed' || entry.status === 'cancelled' || entry.status === 'interrupted'
}

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'completed', label: 'Completed' },
  { id: 'failed', label: 'Failed' },
  { id: 'cancelled', label: 'Cancelled' },
  { id: 'interrupted', label: 'Interrupted' },
  { id: 'incomplete', label: 'Older unfinished' }
]

const STATUS: Record<HistoryEntry['status'], { label: string; tone: 'success' | 'accent' | 'danger' | 'warning' | 'neutral' }> = {
  completed: { label: 'Completed', tone: 'success' },
  running: { label: 'Running', tone: 'accent' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  interrupted: { label: 'Interrupted', tone: 'warning' },
  incomplete: { label: 'Unfinished', tone: 'warning' }
}

/**
 * Clipping jobs: what is running or queued right now (live, from the main
 * process) and every earlier run in the output folder. Completed jobs open in
 * Library; other jobs show their progress or what went wrong.
 */
export function JobsPage({ onNavigate, onViewLibrary }: {
  onNavigate: (page: AppPage) => void
  onViewLibrary: (outputDir: string) => void
}): React.JSX.Element {
  const focusedJobId = useJobStore((s) => s.focusedJobId)
  const focused = useJobStore((s) => (s.focusedJobId ? s.jobs[s.focusedJobId] ?? null : null))
  const focusJob = useJobStore((s) => s.focusJob)
  const active = useActiveJobs()
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  // Kept apart: the list reloads every minute and on every return to the window, and that must only
  // clear its own message, never the reason a click didn't work (BUG-252).
  const [loadError, setLoadError] = useState<string | null>(null)
  // The list of earlier jobs could not be read: "No clipping jobs yet" would be wrong (BUG-251).
  const [unread, setUnread] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const { starting, error: startError } = useJobStartStore((s) => s.jobs)
  const setStartError = useJobStartStore((s) => s.setError)
  const [refreshing, setRefreshing] = useState(false)
  const [jobsLoaded, setJobsLoaded] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])
  const requestId = useRef(0)
  // Rows read editor progress again on Refresh jobs, not on every history reload (BUG-061).
  const [progressKey, setProgressKey] = useState(0)

  const load = useCallback(async (manual = false) => {
    const request = ++requestId.current
    if (manual) setRefreshing(true)
    try {
      const [live, history] = await Promise.allSettled([getApi().job.list(), getApi().history.list()])
      if (request === requestId.current) {
        if (live.status === 'fulfilled') {
          useJobStore.getState().hydrate(live.value)
          setJobsLoaded(true)
        }
        if (history.status === 'fulfilled') setEntries(history.value)
        else setEntries((previous) => previous ?? [])
        setUnread(history.status === 'rejected')
        setLoadError(live.status === 'rejected' ? 'Could not refresh active jobs. Try Refresh jobs.'
          : history.status === 'rejected' ? errorMessage(history.reason, 'Could not load previous jobs.') : null)
      }
    } catch (err) {
      if (request === requestId.current) {
        setEntries((previous) => previous ?? [])
        setLoadError(errorMessage(err, 'Could not load previous jobs.'))
      }
    } finally {
      if (request === requestId.current) setRefreshing(false)
    }
  }, [])

  // History also reloads when a job starts or finishes (below) and when the window regains focus,
  // so the timer only catches runs changed some other way. Each reload lists the whole library.
  useEffect(() => {
    void load()
    const timer = window.setInterval(() => { void load() }, 60_000)
    const onFocus = (): void => { void load() }
    window.addEventListener('focus', onFocus)
    return () => { window.clearInterval(timer); window.removeEventListener('focus', onFocus); requestId.current++ }
  }, [load])

  // A job finishing moves it from Active to Previous; refresh the list then.
  const activeCount = active.length
  useEffect(() => { void load() }, [activeCount, load])

  // A focused job that was dismissed elsewhere falls back to the list.
  useEffect(() => {
    if (jobsLoaded && focusedJobId && !focused) focusJob(null)
  }, [jobsLoaded, focusedJobId, focused, focusJob])

  // A watched job finishing, or a completed job opened from Create, has the
  // same destination as opening that run in Library.
  const completedRun = focused?.status === 'completed' ? focused.outputDir : null
  useEffect(() => {
    if (!completedRun) return
    focusJob(null)
    onViewLibrary(completedRun)
  }, [completedRun, focusJob, onViewLibrary])

  const cancel = async (job: Job): Promise<void> => {
    setActionError(null)
    try {
      if (!await getApi().job.cancel(job.id)) setActionError('This job already finished.')
    } catch (err) {
      setActionError(errorMessage(err, 'Could not cancel this job.'))
    }
  }

  const startAgain = async (start: () => Promise<StartResult>): Promise<void> => {
    if (useJobStartStore.getState().jobs.starting) { setActionError('Another job is still being checked. Try again in a moment.'); return }
    setActionError(null)
    const result = await useJobStartStore.getState().start('jobs', start, 'Could not start this job again.')
    if (!result?.jobId) return
    if (result.job) useJobStore.getState().upsert(result.job)
    else await getApi().job.list().then(useJobStore.getState().hydrate).catch(() => {})
    focusJob(result.jobId)
  }

  const runAgain = (job: Job, fromTranscript = false): Promise<void> =>
    startAgain(() => fromTranscript ? getApi().job.resume(job.id) : getApi().job.rerun(job.id))
  // A run from an earlier session: main starts it from the options its folder saved (BUG-006).
  const runEntryAgain = (entry: HistoryEntry, fromTranscript: boolean): Promise<void> =>
    startAgain(() => fromTranscript ? getApi().job.resume(entry.jobId) : getApi().job.rerun(entry.jobId))

  const openFolder = async (outputDir: string): Promise<void> => {
    setActionError(null)
    try {
      if (!await getApi().shell.openPath(outputDir)) setActionError('This run folder is unavailable.')
    } catch (err) {
      setActionError(errorMessage(err, 'Could not open this run folder.'))
    }
  }

  const back = <BackLink label="All jobs" onClick={() => focusJob(null)} />
  const errors: PageError[] = [
    { text: actionError, dismiss: () => setActionError(null) },
    { text: startError, dismiss: () => setStartError('jobs', null) },
    { text: loadError, dismiss: () => setLoadError(null) }
  ].filter((entry): entry is PageError => !!entry.text)
  const errorCallout = errors.length > 0 && (
    <Page width="focus" className="pb-0">
      <PageErrors errors={errors} />
    </Page>
  )

  if (focused) {
    if (isJobActive(focused)) {
      return <>{errorCallout}<JobProgress job={focused} leading={back} onCancel={() => { void cancel(focused) }} /></>
    }
    if (focused.status === 'completed') return <></>
    if (focused.status === 'failed') {
      return <>{errorCallout}<div className="px-6 pt-3"><InspectEditsButton outputDir={focused.outputDir} /></div><JobFailure job={focused} leading={back}
        onRetry={() => { void runAgain(focused) }} onContinue={() => { void runAgain(focused, true) }} busy={starting} /></>
    }
    return <>{errorCallout}<JobCancelled job={focused} leading={back} busy={starting}
      onRetry={() => { void runAgain(focused) }} onContinue={() => { void runAgain(focused, true) }} /></>
  }

  const deleteRun = async (entry: HistoryEntry): Promise<void> => {
    setActionError(null)
    try {
      await getApi().history.delete(entry.outputDir)
      setEntries((current) => current?.filter((item) => item.outputDir !== entry.outputDir) ?? null)
    } catch (cause) {
      setActionError(errorMessage(cause, 'Could not delete this run. Refresh jobs to check its files.'))
    }
  }
  const confirmDelete = (entry: HistoryEntry): void => setConfirm({
    title: 'Delete this run?',
    body: <>Permanently delete the files “{entry.videoTitle}” left in its run folder? This includes any saved transcript, source copy, previews and logs. This cannot be undone.<span className="mt-3 block break-all text-xs text-ink-subtle">{entry.outputDir}</span></>,
    confirmLabel: 'Delete run files',
    onConfirm: () => { void deleteRun(entry) }
  })

  return (
    <>
    <JobsList
      active={active}
      entries={entries}
      filter={filter}
      query={query}
      errors={errors}
      unread={unread}
      refreshing={refreshing}
      onFilter={setFilter}
      onQuery={setQuery}
      progressKey={progressKey}
      onRefresh={() => { setProgressKey((key) => key + 1); void load(true) }}
      onNew={() => onNavigate('clip')}
      onOpenJob={(job) => { focusJob(job.id); document.getElementById('page-scroll')?.scrollTo({ top: 0 }) }}
      onCancel={(job) => { void cancel(job) }}
      onOpenEntry={(entry) => {
        if (entry.status === 'completed') {
          focusJob(null)
          onViewLibrary(entry.outputDir)
        } else if (useJobStore.getState().jobs[entry.jobId]) focusJob(entry.jobId)
      }}
      onOpenFolder={(dir) => { void openFolder(dir) }}
      onRunEntryAgain={(entry, fromTranscript) => { void runEntryAgain(entry, fromTranscript) }}
      onDeleteEntry={confirmDelete}
    />
    {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </>
  )
}

interface PageError { text: string; dismiss: () => void }

function PageErrors({ errors }: { errors: PageError[] }): React.JSX.Element {
  return <div className="space-y-2">{errors.map(({ text, dismiss }) => <Callout key={text} tone="danger" onDismiss={dismiss}><span className="whitespace-pre-line">{text}</span></Callout>)}</div>
}

function JobsList({ active, entries, filter, query, errors, unread, refreshing, progressKey, onFilter, onQuery, onRefresh, onNew, onOpenJob, onCancel, onOpenEntry, onOpenFolder, onRunEntryAgain, onDeleteEntry }: {
  active: Job[]
  entries: HistoryEntry[] | null
  filter: Filter
  query: string
  errors: PageError[]
  unread: boolean
  refreshing: boolean
  progressKey: number
  onFilter: (filter: Filter) => void
  onQuery: (query: string) => void
  onRefresh: () => void
  onNew: () => void
  onOpenJob: (job: Job) => void
  onCancel: (job: Job) => void
  onOpenEntry: (entry: HistoryEntry) => void
  onOpenFolder: (dir: string) => void
  onRunEntryAgain: (entry: HistoryEntry, fromTranscript: boolean) => void
  onDeleteEntry: (entry: HistoryEntry) => void
}): React.JSX.Element {
  const sessionJobs = useJobStore((s) => s.jobs)
  const liveIds = useMemo(() => new Set(active.map((job) => job.id)), [active])
  // Queued and running jobs show above; their disk records would duplicate them.
  const library = useSettingsStore((s) => s.outputDirectory)
  const elsewhere = useMemo(() => new Set(entries ? runsElsewhere(sessionJobs, entries, library) : []), [entries, sessionJobs, library])
  const previous = useMemo(() => [...elsewhere, ...(entries ?? []).filter((entry) => !liveIds.has(entry.jobId) && entry.status !== 'running')], [entries, liveIds, elsewhere])
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return previous.filter((entry) =>
      (filter === 'all' || entry.status === filter) &&
      (!q || entry.videoTitle.toLowerCase().includes(q) || entry.jobId.toLowerCase().includes(q)))
  }, [previous, filter, query])
  const counts = previous.reduce<Partial<Record<Filter, number>>>((acc, entry) => {
    acc[entry.status] = (acc[entry.status] ?? 0) + 1
    return acc
  }, { all: previous.length })
  const running = active.filter((job) => job.status !== 'queued').length
  const queued = active.length - running
  const nothingYet = entries !== null && previous.length === 0 && active.length === 0

  return (
    <Page width="default">
      <PageHeader
        title="Jobs"
        className="items-center"
        actions={
          <>
            <Button
              variant="ghost"
              iconOnly
              aria-label="Refresh jobs"
              title="Refresh jobs"
              onClick={onRefresh}
              disabled={refreshing}
              icon={<RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />}
            />
            <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={onNew}>New job</Button>
          </>
        }
      />

      <div className="mt-4 space-y-3">
        {errors.length > 0 && <PageErrors errors={errors} />}

        {active.length > 0 && (
          <Panel padded={false} className="overflow-hidden">
            <section aria-label="Active jobs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] py-2 pl-4 pr-3">
                <SectionTitle label="Active" count={active.length} />
                <p className="text-2xs text-ink-subtle">
                  {running} running{queued > 0 && ` · ${queued} queued`} · up to {MAX_PARALLEL_JOBS} at once
                </p>
              </div>
              <ul className="divide-y divide-white/[0.05]">
                {active.map((job) => (
                  <ActiveJobRow
                    key={job.id}
                    job={job}
                    position={job.status === 'queued' ? active.filter((j) => j.status === 'queued').indexOf(job) + 1 : null}
                    onOpen={() => onOpenJob(job)}
                    onCancel={() => onCancel(job)}
                  />
                ))}
              </ul>
            </section>
          </Panel>
        )}

        {nothingYet ? (
          <EmptyState
            icon={<ListVideo />}
            title={unread ? 'Your earlier jobs can’t be shown right now' : 'No clipping jobs yet'}
            description={unread ? 'They are still where they were saved. The message above says what to do.' : 'Jobs appear here as soon as you generate clips. Queue as many videos as you like; up to two run at once.'}
            action={<Button variant="primary" onClick={onNew}>Create clips</Button>}
          />
        ) : (
          <Panel padded={false} className="overflow-hidden">
            <section aria-label="Previous jobs">
              <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] py-1.5 pl-4 pr-1.5">
                <SectionTitle label="Previous" count={previous.length} className="mr-auto" />
                {previous.length > 0 && (
                  <>
                    <div className="inline-flex flex-wrap items-center gap-0.5" role="group" aria-label="Filter jobs">
                      {FILTERS.filter((option) => option.id === 'all' || (counts[option.id] ?? 0) > 0).map((option) => {
                        const selected = filter === option.id
                        return (
                          <button
                            key={option.id}
                            onClick={() => onFilter(option.id)}
                            aria-pressed={selected}
                            className={cn(
                              'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors duration-150',
                              selected ? 'bg-white/[0.1] text-ink' : 'text-ink-muted hover:bg-white/[0.05] hover:text-ink'
                            )}
                          >
                            {option.label}
                            <span className={cn('font-mono text-2xs tabular', selected ? 'text-ink-muted' : 'text-ink-faint')}>{counts[option.id] ?? 0}</span>
                          </button>
                        )
                      })}
                    </div>
                    <TextInput
                      className="w-44 rounded-full max-sm:w-full"
                      value={query}
                      onChange={(event) => onQuery(event.target.value)}
                      placeholder="Search jobs"
                      aria-label="Search jobs"
                      leading={<Search className="h-3.5 w-3.5" />}
                    />
                  </>
                )}
              </div>

              {entries === null ? (
                <ul className="divide-y divide-white/[0.05]" aria-busy="true" aria-label="Loading jobs">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <li key={i} className="flex h-10 items-center gap-3 px-4">
                      <Skeleton className="h-2 w-2 rounded-full" />
                      <Skeleton className="h-3 w-2/5 rounded-full" />
                      <Skeleton className="ml-auto h-3 w-24 rounded-full" />
                    </li>
                  ))}
                </ul>
              ) : previous.length === 0 ? (
                <p className="px-4 py-3 text-xs text-ink-subtle">Finished jobs will appear here.</p>
              ) : visible.length === 0 ? (
                <p className="px-4 py-3 text-xs text-ink-subtle">No jobs match this filter.</p>
              ) : (
                <ul className="divide-y divide-white/[0.05]">
                  {visible.map((entry) => (
                    <PreviousJobRow key={entry.jobId} entry={entry} elsewhere={elsewhere.has(entry)} progressKey={progressKey} hasDetails={Boolean(sessionJobs[entry.jobId])} onOpen={() => onOpenEntry(entry)} onOpenFolder={() => onOpenFolder(entry.outputDir)}
                      onRunAgain={() => onRunEntryAgain(entry, false)} onContinue={() => onRunEntryAgain(entry, true)} onDelete={() => onDeleteEntry(entry)} />
                  ))}
                </ul>
              )}
            </section>
          </Panel>
        )}
      </div>
    </Page>
  )
}

function SectionTitle({ label, count, className }: { label: string; count: number; className?: string }): React.JSX.Element {
  return (
    <h2 className={cn('flex items-center gap-2', className)}>
      <span className="eyebrow">{label}</span>
      <span className="font-mono text-2xs tabular text-ink-faint">{count}</span>
    </h2>
  )
}

function ActiveJobRow({ job, position, onOpen, onCancel }: { job: Job; position: number | null; onOpen: () => void; onCancel: () => void }): React.JSX.Element {
  const queued = job.status === 'queued'
  const since = job.startedAt ?? job.queuedAt
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const elapsed = Math.max(0, now - Date.parse(since))
  const stage = queued ? 'Queued' : STAGE_LABELS[job.status] ?? 'Working'
  const detail = queued ? 'Starts when a slot frees up' : job.step

  return (
    <li className="flex items-center pr-2 transition-colors duration-150 hover:bg-white/[0.025]">
      <button onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-3 py-2 pl-4 pr-3 text-left" title={job.request.videoUrl}>
        {queued ? (
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/[0.05] font-mono text-2xs tabular text-ink-muted shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)]">
            #{position}
          </span>
        ) : (
          <ProgressRing value={job.percent} size={32} stroke={3}>
            <span className="font-mono text-[9px] tabular text-accent">{Math.round(job.percent)}%</span>
          </ProgressRing>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium leading-5 text-ink">{sourceLabel(job.request.videoUrl)}</span>
          <span className="block truncate text-xs text-ink-muted">
            <span className={queued ? 'text-ink-subtle' : 'text-accent'}>{stage}</span>
            {detail && detail !== stage && ` · ${detail}`}
          </span>
        </span>
        {job.clipsTotal > 0 && (
          <span className="hidden shrink-0 text-right font-mono text-xs tabular text-ink-muted sm:block">
            {job.clipsDone}/{job.clipsTotal} <span className="font-sans">clips</span>
          </span>
        )}
        <span className="w-24 shrink-0 text-right text-xs text-ink-subtle">
          <span className="font-mono tabular">{formatTimecode(elapsed)}</span> {queued ? 'waiting' : 'elapsed'}
        </span>
      </button>
      <Button
        size="sm"
        variant="ghost"
        iconOnly
        aria-label={queued ? 'Remove from queue' : 'Cancel job'}
        title={queued ? 'Remove from queue' : 'Cancel job'}
        icon={queued ? <X className="h-3.5 w-3.5" /> : <Ban className="h-3.5 w-3.5" />}
        onClick={onCancel}
        className="hover:bg-danger/10 hover:text-danger"
      />
    </li>
  )
}

const STATUS_DOT: Record<HistoryEntry['status'], 'success' | 'accent' | 'danger' | 'warning' | 'idle'> = {
  completed: 'success',
  running: 'accent',
  failed: 'danger',
  cancelled: 'idle',
  interrupted: 'warning',
  incomplete: 'warning'
}

const STATUS_TEXT: Record<HistoryEntry['status'], string> = {
  completed: 'text-success',
  running: 'text-accent',
  failed: 'text-danger',
  cancelled: 'text-ink-subtle',
  interrupted: 'text-warning',
  incomplete: 'text-warning'
}

/** One line per run: status, title, then clips, run time, cost and date in aligned columns. */
function PreviousJobRow({ entry, elsewhere, progressKey, hasDetails, onOpen, onOpenFolder, onRunAgain, onContinue, onDelete }: {
  entry: HistoryEntry; elsewhere: boolean; progressKey: number; hasDetails: boolean; onOpen: () => void; onOpenFolder: () => void; onRunAgain: () => void; onContinue: () => void; onDelete: () => void
}): React.JSX.Element {
  const [inspecting, setInspecting] = useState(false)
  const [progress, setProgress] = useState<{ outputDir: string; remaining: number } | null>(null)
  const closeInspector = useCallback(() => setInspecting(false), [])
  const status = STATUS[entry.status]
  const completed = entry.status === 'completed'
  const { outputDir, editorProject } = entry
  useEffect(() => {
    if (!completed || !editorProject) { setProgress(null); return }
    let active = true
    // Read saved candidate states, as Library does. Export counts cannot tell
    // whether an earlier export has since been edited or marked ready again.
    // Counts only, cached by main until the project file changes. Keyed on the fields it reads,
    // since every history reload brings new entry objects (BUG-061).
    getApi().editor.progress(outputDir).then(({ remaining }) => {
      if (active) setProgress({ outputDir, remaining })
    }).catch(() => { if (active) setProgress(null) })
    return () => { active = false }
  }, [outputDir, editorProject, completed, progressKey])
  const remaining = completed && entry.editorProject && progress?.outputDir === entry.outputDir ? progress.remaining : 0
  const editing = remaining > 0
  // Failed and cancelled jobs from this session keep their options, so they can run again.
  const openable = completed || hasDetails
  const dated = !entry.date.startsWith('1970-')
  const cells = (
    <>
      <StatusDot tone={editing ? 'accent' : STATUS_DOT[entry.status]} />
      <span className="min-w-0 flex-1 truncate text-xs" title={entry.errorMessage ?? entry.videoTitle}>
        {!editing && <span className="sr-only">{status.label}: </span>}
        <span className="text-sm text-ink">{entry.videoTitle}</span>
        {!completed && <span className={cn('ml-2 font-medium', STATUS_TEXT[entry.status])} aria-hidden>{status.label}</span>}
        {entry.errorMessage && <span className="text-ink-subtle" data-selectable> · {entry.errorMessage}</span>}
      </span>
      {editing && <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-accent px-2 py-0.5 text-2xs font-medium text-accent-ink"
        aria-label={`Editing: ${remaining} clip${remaining === 1 ? '' : 's'} left to finish`} title={`${remaining} clip${remaining === 1 ? '' : 's'} left to finish`}>
        <Pencil className="h-3 w-3" aria-hidden="true" />Editing<span className="hidden opacity-80 sm:inline">· {remaining} left</span>
      </span>}
      <span className="hidden w-16 shrink-0 text-right text-xs text-ink-muted sm:block">
        {completed ? `${entry.clipCount} clip${entry.clipCount === 1 ? '' : 's'}` : ''}
      </span>
      <span className="hidden w-16 shrink-0 text-right font-mono text-2xs tabular text-ink-subtle md:block">
        {entry.durationMs != null ? formatDuration(entry.durationMs) : ''}
      </span>
      <span className="hidden w-14 shrink-0 text-right font-mono text-2xs tabular text-ink-subtle md:block">
        {entry.totalCostUsd != null ? formatUsd(entry.totalCostUsd) : ''}
      </span>
      <span className="w-28 shrink-0 text-right text-xs text-ink-subtle" title={dated ? formatDate(entry.date) : undefined}>
        {dated ? formatRelativeDate(entry.date) : 'Date unavailable'}
      </span>
    </>
  )
  const cellClass = 'flex min-w-0 flex-1 items-center gap-3 py-2.5 pl-4 pr-2 text-left'

  return (
    <li className={cn('group/row flex items-center pr-2 transition-colors duration-150', openable && 'hover:bg-white/[0.025]')}>
      {openable ? (
        <button onClick={onOpen} className={cellClass} title={completed ? 'Open in Library' : 'Open job'}>{cells}</button>
      ) : (
        <div className={cellClass}>{cells}</div>
      )}
      <ActionMenu label={`Actions for ${entry.videoTitle}`} actions={[
        { label: completed ? 'Open in Library' : 'Open job', icon: <ListVideo className="h-3.5 w-3.5" />, disabled: !openable, onSelect: onOpen },
        // A run from an earlier session (this session's own jobs open with these buttons) (BUG-006).
        ...(!hasDetails && entry.canRunAgain ? [{ label: 'Run again', icon: <RotateCcw className="h-3.5 w-3.5" />, onSelect: onRunAgain }] : []),
        ...(!hasDetails && entry.canContinue ? [{ label: 'Continue from transcript', icon: <Play className="h-3.5 w-3.5" />, onSelect: onContinue }] : []),
        // BridgeClip opens and deletes only what lies in the Library as it is now.
        ...(elsewhere ? [] : [
          { label: 'Open folder', icon: <FolderOpen className="h-3.5 w-3.5" />, onSelect: onOpenFolder },
          { label: 'Details', icon: <FileText className="h-3.5 w-3.5" />, onSelect: () => setInspecting(true) }
        ]),
        ...(!elsewhere && canDeleteRun(entry) ? [{ label: 'Delete run', icon: <Trash2 className="h-3.5 w-3.5" />, onSelect: onDelete }] : [])
      ]} />
      {inspecting && <EditInspector outputDir={entry.outputDir} onClose={closeInspector} />}
    </li>
  )
}

function JobCancelled({ job, leading, onRetry, onContinue, busy }: {
  job: Job
  leading: React.ReactNode
  onRetry: () => void
  onContinue: () => void
  busy: boolean
}): React.JSX.Element {
  return (
    <Page width="focus">
      <div className="mb-3">{leading}</div>
      <h1 className="text-xl font-semibold tracking-[-0.02em] text-ink">Job cancelled</h1>
      <p className="mt-1 truncate text-sm text-ink-muted" title={job.request.videoUrl}>{sourceLabel(job.request.videoUrl)}</p>
      {job.transcriptSaved && <p className="mt-3 text-sm leading-relaxed text-ink-muted">
        {job.transcriptPartial
          ? 'This run stopped during transcription, and the part it finished is saved. Continue transcribes only the rest.'
          : 'The transcript from this run is saved. Change the AI provider, endpoint, key or model in Settings if you need to, then continue without transcribing again.'}
      </p>}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <RetryActions job={job} onRetry={onRetry} onContinue={onContinue} busy={busy} iconClass="h-3.5 w-3.5" />
      </div>
    </Page>
  )
}
