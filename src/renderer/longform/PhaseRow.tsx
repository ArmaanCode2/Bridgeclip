import { useCallback, useId, useState } from 'react'
import { AudioLines, Check, Clapperboard, ClipboardCheck, FileText, Film, FolderOpen, Image as ImageIcon, Library, Palette, Paperclip, Pencil, Play, RotateCcw, Square, StepForward, Volume2, Youtube } from 'lucide-react'
import { LONGFORM_EFFORT_LABELS, LONGFORM_PROVIDER_LABELS, LONGFORM_TASK_INFO, type LongformTaskChoice } from '../../shared/longform'
import { CHAPTER_NOTE_MAX } from '../../shared/longform-final'
import type { PhaseStatus, PhaseView, SkillTask, VideoDetail } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'
import { Badge, type Tone } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { ConfirmDialog } from '../components/ui/ConfirmDialog'
import { ProgressBar } from '../components/ui/ProgressBar'
import { Field, TextArea, TextInput } from '../components/ui/Field'
import { TaskChoiceEditor } from './TaskChoiceEditor'
import { clockWithDate, elapsed, tokenCount } from './format'
import { heldHint, keepRequest } from './old-steps'
import { noteDraftName, useDraftsStore } from './use-drafts-store'
import { useLongformStore } from './use-longform-store'
import { useNow } from './use-now'
import { useVideosStore, type VideoView } from './use-videos-store'

export const PHASE_STATUS: Record<PhaseStatus, { label: string; tone: Tone }> = {
  locked: { label: 'Locked', tone: 'neutral' },
  ready: { label: 'Ready', tone: 'neutral' },
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'accent' },
  stopping: { label: 'Stopping', tone: 'accent' },
  'waiting-approval': { label: 'Needs approval', tone: 'warning' },
  done: { label: 'Done', tone: 'success' },
  paused: { label: 'Paused', tone: 'warning' },
  blocked: { label: 'Blocked', tone: 'danger' },
  interrupted: { label: 'Interrupted', tone: 'warning' },
  skipped: { label: 'Skipped', tone: 'neutral' }
}

/** The video's style is in the library: an existing style, or a new one whose Style phase has finished. */
export function isStyleReady(video: VideoDetail): boolean {
  if (!video.newStyle) return true
  const style = video.phases.find((phase) => phase.kind === 'style')
  return style !== undefined && (style.status === 'done' || style.status === 'waiting-approval')
}

/**
 * Why the phase's approval can't be given now, or null. The final video is the file Review made, so after a
 * redo of something it was made from it waits for Review to run again (BUG-024). Main checks the rest.
 */
export function approveBlock(phase: Pick<PhaseView, 'approval' | 'outOfDate'>): string | null {
  return phase.approval === 'final' && phase.outOfDate
    ? 'The final video is out of date: something it was made from was redone after Review ran. Redo Review, then approve the new final video.'
    : null
}

const TASK_LABELS: Record<string, string> = Object.fromEntries(LONGFORM_TASK_INFO.map((info) => [info.id, info.label]))
TASK_LABELS.voice = 'Voice'

/** The phase can't be changed or started while a run holds it. */
const LIVE: readonly PhaseStatus[] = ['running', 'queued', 'stopping']

/** What a redo of a step costs, said where another step asks for it. */
export function redoHint(step: Pick<PhaseView, 'kind'>): string {
  const after = 'Steps made from it become out of date'
  if (step.kind === 'voice') return `Voice keeps every paragraph that passed and speaks those that failed their checks again, then joins them and times the words. ${after}.`
  return `It runs again with your settings. ${after}.`
}

/** A chapter note's first line with text, for the row. */
function firstLine(note: string): string {
  return note.split('\n').find((line) => line.trim())?.trim() ?? ''
}

type Confirm = 'approve' | 'redo' | 'restart' | null

interface PhaseRowProps {
  video: VideoDetail
  phase: PhaseView
  /** The phase whose main action gets the one primary button. */
  primary: boolean
  /** Why a queued phase hasn't started yet. */
  waits?: string | null
  /** Only the Claude plan's limit holds it. */
  planHeld?: boolean
  /** It runs on paid extra usage: the Claude plan's limit is reached. */
  extraUsage?: boolean
  /** Opens a style on the Styles page. */
  onOpenStyle: (styleName: string) => void
}

/** One phase of a video: its state, what it used, its model choices and what you can do with it. */
export function PhaseRow({ video, phase, primary, waits = null, planHeld = false, extraUsage = false, onOpenStyle }: PhaseRowProps): React.JSX.Element {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [asked, setAsked] = useState<PhaseView | null>(null)
  const closeAsked = useCallback(() => setAsked(null), [])
  const [keeping, setKeeping] = useState(false)
  const closeKeeping = useCallback(() => setKeeping(false), [])
  const [note, setNote] = useState('')
  const [editing, setEditing] = useState(false)
  const [attached, setAttached] = useState(false)
  const noteId = useId()

  const isChapter = phase.kind === 'chapter' && phase.chapter !== null
  // Review changes applied, render to come (or a render that was stopped): a step of its own, not a problem.
  // A fix run stopped partway continues instead.
  const renderNext = isChapter && phase.renderPending && !phase.fixRun && (phase.status === 'blocked' || phase.status === 'interrupted')
  const status = renderNext ? { label: 'Render pending', tone: 'warning' as Tone } : PHASE_STATUS[phase.status]
  const live = LIVE.includes(phase.status)
  const running = phase.status === 'running' || phase.status === 'stopping'
  const now = useNow(running)
  const api = getApi().longform

  // The same draft as the Chapter view's Note box: kept as it is typed, and gone once it is saved (BUG-209).
  const draftName = isChapter ? noteDraftName(video.id, phase.id) : null
  const keptNote = (): string | null => {
    const kept = draftName ? useDraftsStore.getState().drafts[draftName] : null
    return typeof kept === 'string' ? kept : null
  }
  const typeNote = (text: string): void => {
    setNote(text)
    if (draftName && confirm !== 'approve') useDraftsStore.getState().keep(draftName, text === (phase.note ?? '') ? undefined : text)
  }

  const run = async (name: string, call: () => Promise<VideoDetail>): Promise<boolean> => {
    setBusy(name)
    setError(null)
    try {
      useVideosStore.getState().applyDetail(await call())
      return true
    } catch (err) {
      setError(errorMessage(err, 'That did not work.'))
      return false
    } finally {
      setBusy(null)
    }
  }

  const stopsAfterRun = phase.slot === 'agy' || phase.slot === 'images'
  const openFolder = (): void => {
    api.openVideoFolder(video.id).then((ok) => { if (!ok) setError('This video folder is missing.') }, (err) => setError(errorMessage(err, 'Could not open the video folder.')))
  }

  const hasRun = phase.status === 'done' || phase.status === 'waiting-approval'
  const openView = (view: VideoView): void => useVideosStore.getState().selectView(view)
  // Images open once the phase has made or tried anything, even if it stopped partway.
  const imagesStarted = phase.kind === 'images' && phase.status !== 'skipped' && (hasRun || phase.ranBefore || (phase.progress?.done ?? 0) > 0)
  const styleReady = phase.kind === 'style' && isStyleReady(video)
  const attachReport = async (): Promise<void> => {
    setBusy('attach')
    setError(null)
    setAttached(false)
    try {
      // Null means the file picker was cancelled.
      setAttached((await api.attachReport(video.id)) !== null)
    } catch (err) {
      setError(errorMessage(err, 'Could not attach the report.'))
    } finally {
      setBusy(null)
    }
  }
  // Voice may have read some paragraphs before it stopped, so a started voice phase has narration to hear.
  const hasNarration = phase.kind === 'voice' && (phase.status === 'done' || phase.ranBefore || (phase.progress?.done ?? 0) > 0) && phase.status !== 'skipped'

  // A chapter or the review has something to look at once it has run, even if it stopped on a problem.
  const hasOutput = hasRun || (phase.ranBefore && !live && phase.status !== 'skipped' && phase.status !== 'locked')

  const times: string[] = []
  if (phase.startedAt) times.push(`Started ${clockWithDate(phase.startedAt)}`)
  if (phase.finishedAt) times.push(`Finished ${clockWithDate(phase.finishedAt)}`)
  if (running && phase.startedAt) times.push(`Running for ${elapsed(now - new Date(phase.startedAt).getTime())}`)
  else if (phase.startedAt && phase.finishedAt) times.push(`Took ${elapsed(new Date(phase.finishedAt).getTime() - new Date(phase.startedAt).getTime())}`)

  // Continue resumes where the phase stopped; Start over runs it again as a new run (BUG-021). Voice keeps
  // every paragraph that passed either way, so it only continues. A chapter is redone from its Chapter
  // view, which keeps its note and a stopped review fix run in view.
  const stopped = !renderNext && (phase.status === 'interrupted' || phase.status === 'paused' || phase.status === 'blocked')
  // Paused by a limit, with a time to go on by itself: a redo of an earlier step asks to stop it first (BUG-219).
  const waitsForReset = phase.status === 'paused' && phase.resumeAfter !== null
  const canStartOver = stopped && phase.kind !== 'voice' && !isChapter
  const blocked = approveBlock(phase)
  // An earlier step's work is out of date: nothing is made from it until that is redone or kept (BUG-201).
  const heldBy = heldHint(video, phase)
  // Work another step has to do first: Continue would stop the same way until that has run again.
  const fixes = stopped ? phase.fixes.flatMap(({ phaseId, lines }) => {
    const step = video.phases.find((other) => other.id === phaseId)
    return step ? [{ step, lines }] : []
  }) : []
  const anyLive = video.phases.some((other) => LIVE.includes(other.status))

  const tasks = phase.tasks
  const canChange = tasks.some((task) => phase.choices[task] && LONGFORM_TASK_INFO.some((info) => info.id === task))

  return (
    <li className="glass-tile rounded-2xl p-3" aria-label={phase.label}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <p className="text-sm font-medium text-ink">{phase.label}</p>
          <Badge tone={status.tone}>{status.label}</Badge>
          {phase.outOfDate && <Badge tone="warning">Out of date</Badge>}
          {phase.kept && <span title="Something it was made from changed since. You chose to keep it."><Badge>Kept as it is</Badge></span>}
          {phase.status === 'locked' && phase.needs.length > 0 && <span className="text-xs text-ink-subtle">Needs {phase.needs.join(', ')}</span>}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {(phase.status === 'done' || phase.status === 'waiting-approval') && (
            <Button size="sm" variant="ghost" iconOnly aria-label={`Open the folder for ${video.title}`} tooltip="Open the video folder" icon={<FolderOpen className="h-3.5 w-3.5" />} onClick={openFolder} />
          )}
          {phase.kind === 'research' && (
            <Button size="sm" variant="ghost" icon={<Paperclip className="h-3.5 w-3.5" />} loading={busy === 'attach'} disabled={busy !== null || live}
              tooltip={live ? 'Wait for the research to stop first' : 'Add your own report, such as a Gemini Deep Research report'}
              onClick={() => void attachReport()}>
              Attach report
            </Button>
          )}
          {phase.kind === 'research' && hasRun && (
            <Button size="sm" icon={<Library className="h-3.5 w-3.5" />} onClick={() => openView('sources')}>Sources</Button>
          )}
          {phase.kind === 'script' && hasRun && (
            <Button size="sm" icon={<FileText className="h-3.5 w-3.5" />} onClick={() => openView('script')}>Script</Button>
          )}
          {hasNarration && (
            <Button size="sm" icon={<AudioLines className="h-3.5 w-3.5" />} onClick={() => openView('narration')}>Narration</Button>
          )}
          {styleReady && (
            <Button size="sm" icon={<Palette className="h-3.5 w-3.5" />} aria-label={`Open the style ${video.style}`} onClick={() => onOpenStyle(video.style)}>Style</Button>
          )}
          {phase.kind === 'storyboard' && hasRun && (
            <Button size="sm" icon={<Clapperboard className="h-3.5 w-3.5" />} onClick={() => openView('storyboard')}>Storyboard</Button>
          )}
          {imagesStarted && (
            <Button size="sm" icon={<ImageIcon className="h-3.5 w-3.5" />} onClick={() => openView('images')}>Images</Button>
          )}
          {phase.kind === 'sound' && hasRun && (
            <Button size="sm" icon={<Volume2 className="h-3.5 w-3.5" />} onClick={() => openView('sound')}>Sound</Button>
          )}
          {/* Open before a chapter's first run too, to pick its model and write its note. */}
          {phase.kind === 'chapter' && phase.chapter !== null && (
            <Button size="sm" icon={<Film className="h-3.5 w-3.5" />} aria-label={`Open ${phase.label}`}
              tooltip={hasOutput ? undefined : 'Pick its model and write a note before it runs'}
              onClick={() => useVideosStore.getState().selectChapter(phase.id)}>
              Chapter
            </Button>
          )}
          {phase.kind === 'review' && hasOutput && (
            <Button size="sm" icon={<ClipboardCheck className="h-3.5 w-3.5" />} onClick={() => openView('review')}>Review</Button>
          )}
          {phase.kind === 'ending' && (video.youtube || hasRun) && (
            <Button size="sm" icon={<Youtube className="h-3.5 w-3.5" />} onClick={() => openView('youtube')}>YouTube files</Button>
          )}
          {phase.status === 'ready' && (
            <Button size="sm" variant={primary ? 'primary' : 'secondary'} icon={<Play className="h-3.5 w-3.5" />} loading={busy === 'start'} disabled={busy !== null || heldBy !== null}
              tooltip={heldBy ?? undefined}
              onClick={() => void run('start', () => api.startPhase(video.id, phase.id))}>
              Start
            </Button>
          )}
          {phase.status === 'queued' && planHeld && (
            <Button size="sm" variant="secondary" icon={<Play className="h-3.5 w-3.5" />} loading={busy === 'try'} disabled={busy !== null}
              tooltip="Starts this phase now, to see whether your Claude plan works again. The others follow once it does"
              onClick={() => void run('try', () => api.tryPlanNow(video.id, phase.id))}>
              Try now
            </Button>
          )}
          {(phase.status === 'running' || phase.status === 'queued' || waitsForReset) && (
            <Button size="sm" icon={<Square className="h-3 w-3" />} loading={busy === 'stop'} disabled={busy !== null}
              tooltip={waitsForReset ? 'Stops waiting for the reset: it won’t continue by itself' : undefined}
              onClick={() => void run('stop', () => api.stopPhase(video.id, phase.id))}>
              Stop
            </Button>
          )}
          {phase.status === 'stopping' && <Button size="sm" loading disabled>Stopping</Button>}
          {renderNext && (
            <Button size="sm" variant={primary ? 'primary' : 'secondary'} icon={<Clapperboard className="h-3.5 w-3.5" />} loading={busy === 'render'} disabled={busy !== null}
              tooltip="BridgeClip renders the chapter itself (no Claude run), then scans it"
              onClick={() => void run('render', () => api.renderChapter(video.id, phase.id))}>
              Render chapter
            </Button>
          )}
          {stopped && (
            <Button size="sm" variant={fixes.length > 0 ? 'ghost' : 'secondary'} icon={<StepForward className="h-3.5 w-3.5" />} loading={busy === 'continue'} disabled={busy !== null || (heldBy !== null && !phase.canKeep)}
              tooltip={heldBy !== null && !phase.canKeep ? heldBy : fixes.length > 0 ? `It stops the same way until ${fixes.map(({ step }) => step.label).join(' and ')} has run again` : undefined}
              onClick={() => void run('continue', () => api.continuePhase(video.id, phase.id))}>
              Continue
            </Button>
          )}
          {canStartOver && (
            <Button size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={busy !== null || confirm === 'restart' || heldBy !== null}
              tooltip={heldBy ?? undefined}
              onClick={() => { setConfirm('restart'); setError(null) }}>
              Start over
            </Button>
          )}
          {phase.status === 'waiting-approval' && phase.approval && (
            <Button size="sm" variant={primary ? 'primary' : 'secondary'} icon={<Check className="h-3.5 w-3.5" />} disabled={busy !== null || confirm === 'approve' || blocked !== null || heldBy !== null}
              tooltip={blocked ?? heldBy ?? undefined}
              onClick={() => { setConfirm('approve'); setError(null) }}>
              Approve
            </Button>
          )}
          {hasRun && phase.outOfDate && phase.kind !== 'review' && (
            <Button size="sm" icon={<Check className="h-3.5 w-3.5" />} loading={busy === 'keep'} disabled={busy !== null}
              tooltip="The steps after it may use it, although something it was made from changed"
              onClick={() => { setKeeping(true); setError(null) }}>
              Keep as it is
            </Button>
          )}
          {(phase.status === 'done' || phase.status === 'waiting-approval') && (
            <Button size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={busy !== null || confirm === 'redo' || heldBy !== null}
              tooltip={heldBy ?? undefined}
              onClick={() => { setConfirm('redo'); setError(null); if (isChapter) setNote(keptNote() ?? phase.note ?? '') }}>
              Redo
            </Button>
          )}
        </div>
      </div>

      {phase.note && (
        <p className="mt-1 truncate text-xs text-ink-muted" title={phase.note} data-selectable>
          <span className="text-ink-subtle">Note: </span>{firstLine(phase.note)}
        </p>
      )}

      {phase.status === 'queued' && waits && <p className="mt-1 text-2xs text-ink-subtle">{waits}</p>}
      {running && extraUsage && <p className="mt-1 text-xs text-warning">Your Claude plan’s limit is reached. This step goes on with paid extra usage. You can turn that off in Long-form Settings.</p>}
      {heldBy && (phase.status === 'ready' || stopped) && <p className="mt-1 text-xs text-warning">Waits: {heldBy}</p>}

      {stopsAfterRun && (phase.status === 'running' || phase.status === 'queued' || phase.status === 'stopping') && (
        <p className="mt-1 text-2xs text-ink-subtle">Stops after the current agy run. An agy run is never cut off partway.</p>
      )}

      {(phase.reason || phase.resumeAfter || times.length > 0 || phase.tokens !== null) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-muted">
          {phase.reason && <span data-selectable>{phase.reason}</span>}
          {/* A blocked chapter's choices (Keep this render, Redo chapter) are in its Chapter view, next to the render. */}
          {phase.kind === 'chapter' && phase.status === 'blocked' && phase.canKeep && !renderNext && !phase.reason?.includes('Open the chapter') && <span>Open Chapter to watch the render and keep it or redo it.</span>}
          {phase.resumeAfter && <span>Continues at {clockWithDate(phase.resumeAfter)}</span>}
          {times.map((time) => <span key={time} className="font-mono text-2xs tabular text-ink-subtle">{time}</span>)}
          {phase.tokens !== null && <span className="font-mono text-2xs tabular text-ink-subtle">{tokenCount(phase.tokens)} tokens</span>}
        </div>
      )}

      {fixes.map(({ step, lines }) => (
        <div key={step.id} className="glass-well mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-ink">The fix is in {step.label}.</p>
            <p className="mt-0.5 line-clamp-2 text-xs text-ink-muted" title={lines.join('\n')} data-selectable>{lines[0]}</p>
            <p className="mt-0.5 text-2xs text-ink-subtle">{redoHint(step)} Redo those next, then run {phase.label} again.</p>
          </div>
          <Button size="sm" variant={primary ? 'primary' : 'secondary'} icon={<RotateCcw className="h-3.5 w-3.5" />} loading={busy === `fix-${step.id}`} disabled={busy !== null || anyLive}
            tooltip={anyLive ? 'Wait for the running step of this video to finish' : undefined}
            onClick={() => setAsked(step)}>
            Redo {step.label}
          </Button>
        </div>
      ))}

      {running && phase.progress && (
        <div className="mt-2" role="group" aria-label={`${phase.label} progress`}>
          <div className="flex items-center gap-2">
            <ProgressBar value={phase.progress.total > 0 ? (phase.progress.done / phase.progress.total) * 100 : 0} />
            <span className="shrink-0 font-mono text-2xs tabular text-ink-subtle">{phase.progress.done}/{phase.progress.total}</span>
          </div>
          <p className="mt-1 text-xs text-ink-muted" data-selectable>{phase.progress.label}</p>
        </div>
      )}

      {/* Run in one go holds Research for the person's own report (BUG-105): say what it is waiting for. */}
      {phase.kind === 'research' && phase.status === 'ready' && video.reportWait === 'missing' && !attached && <p role="status" className="mt-1.5 text-xs text-warning">Waiting for your report: attach it, then press Start.</p>}
      {phase.kind === 'research' && phase.status === 'ready' && (video.reportWait === 'attached' || (video.reportWait === 'missing' && attached)) && <p role="status" className="mt-1.5 text-xs text-success">Report attached. Press Start to run the research.</p>}
      {attached && phase.kind === 'research' && video.reportWait === null && <p role="status" className="mt-1.5 text-xs text-success">Report attached. {phase.status === 'done' || phase.status === 'waiting-approval' ? 'Redo the research to use it.' : 'The research reads it when it starts.'}</p>}

      {tasks.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-2xs text-ink-subtle">
            {tasks.map((task) => {
              const choice = phase.choices[task]
              return (
                <li key={task}>
                  <span className="text-ink-muted">{TASK_LABELS[task] ?? task}</span>{' '}
                  {choice
                    ? <span className="font-mono">{LONGFORM_PROVIDER_LABELS[choice.provider]} · {choice.model} · {LONGFORM_EFFORT_LABELS[choice.effort]}</span>
                    : task === 'voice' ? <span className="font-mono">Qwen3-TTS on this PC&apos;s CPU</span> : <span>uses the video&apos;s choice</span>}
                </li>
              )
            })}
          </ul>
          {canChange && !live && phase.status !== 'skipped' && (
            <Button size="sm" variant="ghost" icon={<Pencil className="h-3 w-3" />} aria-expanded={editing}
              onClick={() => { setEditing((open) => !open); if (!editing) { void useLongformStore.getState().load(); void useLongformStore.getState().loadAgy() } }}>
              {editing ? 'Done' : 'Change'}
            </Button>
          )}
        </div>
      )}

      {phase.costHint && <p className="mt-1 text-2xs text-ink-subtle">{phase.costHint}</p>}

      {editing && !live && <PhaseChoices video={video} phase={phase} tasks={tasks} />}

      {confirm && (
        <div className="glass-well mt-2.5 rounded-xl p-3" role="group" aria-label={confirm === 'approve' ? `Approve ${phase.label}` : confirm === 'restart' ? `Start ${phase.label} over` : `Redo ${phase.label}`}>
          {confirm === 'approve' ? (
            <>
              <p className="text-xs text-ink-muted">
                {phase.outOfDate && `Something ${phase.label.toLowerCase()} was made from changed since. Approving keeps it as it is. `}
                Approving {phase.label.toLowerCase()} lets the phases that need it start.
              </p>
              <TextInput inputSize="sm" className="mt-2" aria-label={`Note for approving ${phase.label} (optional)`} placeholder="Add a note (optional)" value={note} maxLength={500} disabled={busy !== null} onChange={(event) => setNote(event.target.value)} />
            </>
          ) : (
            <>
              <p className="text-xs text-ink-muted">
                {confirm === 'restart'
                  ? `Starting over runs ${phase.label.toLowerCase()} again as a new run, from its first step, instead of continuing the stopped one. Phases that used its output become out of date.`
                  : `Redoing ${phase.label.toLowerCase()} runs it again. Phases that used its output become out of date.`}
                {phase.kind === 'voice' && ' Paragraphs that passed are kept; those that failed their checks are spoken again.'}
              </p>
              {isChapter && (
                <Field className="mt-2" label="What should change?" htmlFor={noteId} hint="Saved as this chapter’s note, then the chapter runs again. Leave it empty for no note.">
                  <TextArea id={noteId} rows={3} maxLength={CHAPTER_NOTE_MAX} value={note} disabled={busy !== null} onChange={(event) => typeNote(event.target.value)} />
                </Field>
              )}
            </>
          )}
          <div className="mt-2.5 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirm(null)}>Cancel</Button>
            <Button
              size="sm"
              variant={confirm === 'approve' ? 'primary' : 'secondary'}
              loading={busy === confirm}
              disabled={busy !== null}
              onClick={() => {
                const call = confirm === 'approve' && phase.approval
                  ? () => api.approve(video.id, phase.approval!, note.trim() || undefined)
                  : async () => {
                    // A chapter's redo carries its note: saved first, so the new run reads it.
                    if (isChapter && note.trim() !== (phase.note ?? '')) useVideosStore.getState().applyDetail(await api.setChapterNote(video.id, phase.id, note))
                    if (draftName) useDraftsStore.getState().keep(draftName, undefined)
                    return api.startPhase(video.id, phase.id)
                  }
                void run(confirm, call).then((ok) => { if (ok) { setConfirm(null); setNote('') } })
              }}
            >
              {confirm === 'approve' ? 'Approve' : confirm === 'restart' ? 'Start over' : 'Redo'}
            </Button>
          </div>
        </div>
      )}

      {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}
      {keeping && <ConfirmDialog onClose={closeKeeping} request={keepRequest(video, [phase], () => void run('keep', () => api.keepSteps(video.id, [phase.id])))} />}
      {asked && <ConfirmDialog onClose={closeAsked} request={{
        title: `Redo ${asked.label}?`,
        body: `${redoHint(asked)} Redo those next, then run ${phase.label} again.`,
        confirmLabel: `Redo ${asked.label}`,
        tone: 'primary',
        onConfirm: () => void run(`fix-${asked.id}`, () => api.startPhase(video.id, asked.id))
      }} />}
    </li>
  )
}

/** The model and effort of each task in this phase, for this video only. Saved as each one changes. */
export function PhaseChoices({ video, phase, tasks }: { video: VideoDetail; phase: PhaseView; tasks: SkillTask[] }): React.JSX.Element {
  const claude = useLongformStore((s) => s.claude)
  const agy = useLongformStore((s) => s.agy)
  return (
    <div className="glass-well mt-2.5 space-y-3 rounded-xl p-3">
      {tasks.map((task) => {
        const info = LONGFORM_TASK_INFO.find((entry) => entry.id === task)
        const choice: LongformTaskChoice | undefined = phase.choices[task]
        if (!info || !choice) {
          return <p key={task} className="text-xs text-ink-subtle">{task === 'voice' ? "Voice runs on this PC's CPU with Qwen3-TTS. It has no model to choose." : `${TASK_LABELS[task] ?? task} can't be changed yet.`}</p>
        }
        return (
          <TaskChoiceEditor
            key={task}
            bare
            hideCost
            info={info}
            choice={choice}
            models={agy?.models ?? []}
            claude={claude}
            agy={agy}
            onSave={async (next) => {
              try {
                useVideosStore.getState().applyDetail(await getApi().longform.setPhaseChoice(video.id, phase.id, task, next))
                return null
              } catch (err) {
                return errorMessage(err, 'Could not save this choice.')
              }
            }}
          />
        )
      })}
    </div>
  )
}
