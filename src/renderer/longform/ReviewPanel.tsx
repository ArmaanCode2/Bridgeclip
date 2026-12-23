import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Check, Circle, Clapperboard, ImagePlus, Link2, MousePointerClick, RefreshCw, RotateCcw, SquareDashed, StickyNote, Trash2, Wand2, X } from 'lucide-react'
import type { ChapterRenderView } from '../../shared/longform-final'
import {
  REVIEW_NOTE_MAX, type ChapterDraft, type ReviewNoteStatus, type ReviewNoteView, type ReviewNotesView, type ReviewPlayerState, type ReviewPointing, type ReviewShape
} from '../../shared/longform-review'
import type { PhaseView, VideoDetail } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, localFileUrl } from '../lib/utils'
import { Badge, type Tone } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Field, TextArea, TextInput } from '../components/ui/Field'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { skillOlderThan } from './ChapterNotePanel'
import { Disclosure, VideoPlayer } from './final-shared'
import { clockWithDate } from './format'
import { PhaseChoices } from './PhaseRow'
import { reviewDraftName, useKeptText } from './use-drafts-store'
import { useLongformStore } from './use-longform-store'
import { useVideosStore } from './use-videos-store'

const LIVE = ['running', 'queued', 'stopping']
/** The first armaan-longform version whose animate task knows the fix run (`fix=`). */
const FIX_SKILL_VERSION = [1, 3, 0]

const NOTE_STATUS: Record<ReviewNoteStatus, { label: string; tone: Tone }> = {
  open: { label: 'Open', tone: 'neutral' },
  applied: { label: 'Applied', tone: 'success' },
  declined: { label: 'Not done', tone: 'warning' },
  ok: { label: 'OK', tone: 'success' }
}

const SHAPES: { shape: ReviewShape; label: string; icon: React.ReactNode }[] = [
  { shape: 'box', label: 'Box', icon: <SquareDashed className="h-3.5 w-3.5" /> },
  { shape: 'circle', label: 'Circle', icon: <Circle className="h-3.5 w-3.5" /> },
  { shape: 'point', label: 'Click', icon: <MousePointerClick className="h-3.5 w-3.5" /> }
]

/** 12.345 → "0:12.3". */
function moment(seconds: number): string {
  const tenths = Math.max(0, Math.round(seconds * 10))
  const m = Math.floor(tenths / 600)
  const s = (tenths % 600) / 10
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

/** compositions/s03.html → "s03". */
function shotName(shot: string | null): string | null {
  return shot ? shot.replace(/^compositions\//, '').replace(/\.html$/, '') : null
}

/** The closest ancestor that scrolls: the player view must stay inside what it shows. */
function scrollParent(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
  }
  return null
}

interface ReviewPanelProps {
  video: VideoDetail
  phase: PhaseView
  view: ChapterRenderView
}

/**
 * Director review (docs/LONGFORM_NEXT_PLAN.md Phase 2): the chapter plays live from its sources in a
 * player view BridgeClip places over the box on the left; you point at things, say what to change,
 * apply the notes in one Claude fix run, check them, and render once.
 */
export function ReviewPanel({ video, phase, view }: ReviewPanelProps): React.JSX.Element {
  const api = getApi().longform
  const chapter = phase.id
  const live = LIVE.includes(phase.status)
  const box = useRef<HTMLDivElement>(null)
  const [player, setPlayer] = useState<'starting' | 'ready' | 'failed'>('starting')
  const [playerError, setPlayerError] = useState<string | null>(null)
  const [hidden, setHidden] = useState(false)
  const [state, setState] = useState<ReviewPlayerState | null>(null)
  const [mode, setMode] = useState<ReviewShape | null>(null)
  const [pointing, setPointing] = useState<ReviewPointing | null>(null)
  const [composing, setComposing] = useState<{ time: number } | null>(null)
  const [chosen, setChosen] = useState<number[]>([])
  // Kept as it is typed (BUG-209); the spot it was about has to be pointed at again.
  const [keptText, setText] = useKeptText(reviewDraftName(video.id, chapter))
  const text = keptText ?? ''
  const [notes, setNotes] = useState<ReviewNotesView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  // Apart from `busy`: it runs for minutes, and notes can be written and saved meanwhile (BUG-267).
  const [quick, setQuick] = useState(false)
  const [draft, setDraft] = useState<ChapterDraft | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const textId = useId()

  // ---- The player --------------------------------------------------------------------------------------

  useEffect(() => {
    let cancelled = false
    setPlayer('starting')
    api.reviewOpen(video.id, chapter).then(
      () => { if (!cancelled) setPlayer('ready') },
      (err) => { if (!cancelled) { setPlayer('failed'); setPlayerError(errorMessage(err, 'The player could not start.')) } }
    )
    return () => {
      cancelled = true
      void api.reviewBounds(null).catch(() => {})
      void api.reviewClose().catch(() => {})
    }
  }, [api, video.id, chapter])

  // The player view floats over the page: it follows the box every frame (anything above can move it
  // without a resize), and hides when a dialog opens or the box isn't wholly in sight. Bounds go to
  // main only when they change.
  useLayoutEffect(() => {
    if (player !== 'ready') return
    const element = box.current
    const scroller = scrollParent(element)
    let frame = 0
    let last = ''
    const follow = (): void => {
      frame = requestAnimationFrame(follow)
      if (!element) return
      const rect = element.getBoundingClientRect()
      const area = scroller?.getBoundingClientRect() ?? { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')
      const inside = rect.top >= area.top - 1 && rect.left >= area.left - 1 && rect.bottom <= area.bottom + 1 && rect.right <= area.right + 1
      const show = !dialog && inside && rect.width > 40 && rect.height > 40
      const key = show ? `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}` : 'hidden'
      if (key === last) return
      last = key
      setHidden(!show && !dialog)
      void api.reviewBounds(show ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : null).catch(() => {})
    }
    follow()
    return () => cancelAnimationFrame(frame)
  }, [api, player])

  useEffect(() => {
    if (player !== 'ready') return
    let pending = false
    const timer = window.setInterval(() => {
      // One question at a time: a stuck page never piles calls up.
      if (pending) return
      pending = true
      api.reviewState().then(setState, () => {}).finally(() => { pending = false })
    }, 300)
    return () => window.clearInterval(timer)
  }, [api, player])

  useEffect(() => {
    const offPointed = api.onReviewPointed((next) => {
      setPointing(next)
      setComposing({ time: next.time })
      setChosen(next.targets.length ? [0] : [])
      setMode(null)
      void api.reviewPoint(null).catch(() => {})
    })
    const offEvent = api.onReviewEvent((event) => {
      if (event.type === 'closed') { setPlayer('failed'); setPlayerError(event.reason) }
      if (event.type === 'pointFailed') setError(event.reason)
      if (event.type === 'reloaded') setNotice('The player reloaded the chapter’s latest files.')
    })
    return () => { offPointed(); offEvent() }
  }, [api])

  const choose = (shape: ReviewShape): void => {
    const next = mode === shape ? null : shape
    setMode(next)
    setError(null)
    void api.reviewPoint(next).catch((err) => setError(errorMessage(err, 'Pointing could not start.')))
  }

  // ---- Notes -------------------------------------------------------------------------------------------

  const loadNotes = useCallback((): void => {
    api.reviewNotes(video.id, chapter).then(setNotes, (err) => setError(errorMessage(err, 'Could not read the review notes.')))
  }, [api, video.id, chapter])

  // Again after each run of the chapter: a fix run writes each note's result.
  useEffect(loadNotes, [loadNotes, phase.status, phase.finishedAt])
  useEffect(() => { api.chapterDraft(video.id, chapter).then(setDraft, () => {}) }, [api, video.id, chapter])
  // A quick render started before this view opened: watch it until it ends, so Stop stays reachable.
  const draftRunning = draft?.running === true && !quick
  // Also while this view waits for its own: it may be waiting for another video's render.
  const watching = draftRunning || quick
  useEffect(() => {
    if (!watching) return
    const timer = window.setInterval(() => { api.chapterDraft(video.id, chapter).then(setDraft, () => {}) }, 3000)
    return () => window.clearInterval(timer)
  }, [api, video.id, chapter, watching])
  useEffect(() => { void useLongformStore.getState().load() }, [])

  const act = async (name: string, call: () => Promise<ReviewNotesView | null | void>): Promise<boolean> => {
    setBusy(name)
    setError(null)
    try {
      const result = await call()
      if (result) setNotes(result)
      return true
    } catch (err) {
      setError(errorMessage(err, 'That did not work.'))
      return false
    } finally {
      setBusy(null)
    }
  }

  const closeComposer = (): void => {
    setPointing(null)
    setComposing(null)
    setChosen([])
    void api.reviewClearMark().catch(() => {})
  }
  const dropComposer = (): void => {
    closeComposer()
    setText('')
  }

  const saveNote = async (): Promise<void> => {
    if (!composing) return
    const ok = await act('save', () => api.saveReviewNote(video.id, chapter, { pointingId: pointing?.pointingId ?? null, targets: chosen, time: composing.time, text }))
    if (ok) dropComposer()
  }

  const runChapter = async (name: 'apply' | 'render'): Promise<void> => {
    setBusy(name)
    setError(null)
    try {
      useVideosStore.getState().applyDetail(await (name === 'apply' ? api.applyReview(video.id, chapter) : api.renderChapter(video.id, chapter)))
    } catch (err) {
      setError(errorMessage(err, name === 'apply' ? 'Could not apply the changes.' : 'Could not render the chapter.'))
    } finally {
      setBusy(null)
    }
  }

  const quickRender = async (): Promise<void> => {
    setQuick(true)
    setError(null)
    try {
      setDraft(await api.quickRender(video.id, chapter))
    } catch (err) {
      setError(errorMessage(err, 'Quick render failed.'))
    } finally {
      setQuick(false)
    }
  }

  const openCount = notes?.openCount ?? 0
  const canEdit = !live && !notes?.problem
  const skill = useLongformStore((s) => s.skill)
  const oldSkill = skill?.found === true && skillOlderThan(skill.version, FIX_SKILL_VERSION)

  return (
    <div className="grid gap-3 xl:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
      <div className="space-y-3">
        <Panel padded={false} className="p-1.5">
          {/* A short's tall frame gets a tall box, so the player isn't a thin strip in a wide one. */}
          <div ref={box} className={cn('relative overflow-hidden rounded-xl bg-black', video.format === 'vertical' ? 'mx-auto aspect-[9/16] h-[min(70vh,760px)] max-w-full' : 'aspect-video w-full')}>
            {player !== 'ready' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-6 text-center">
                <p className="text-sm text-ink-muted">{player === 'starting' ? 'Starting HyperFrames’ player…' : 'The player isn’t running.'}</p>
                {player === 'starting' && <p className="text-xs text-ink-subtle">The first start can take a minute while npx gets HyperFrames ready.</p>}
                {playerError && <p className="text-xs text-danger" data-selectable>{playerError}</p>}
              </div>
            )}
            {player === 'ready' && hidden && (
              <div className="absolute inset-0 flex items-center justify-center text-xs text-ink-subtle">Scroll so the whole player fits to see it.</div>
            )}
          </div>
        </Panel>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Point at">
            <span className="text-xs text-ink-subtle">Point at:</span>
            {SHAPES.map(({ shape, label, icon }) => (
              <Button key={shape} size="sm" variant={mode === shape ? 'primary' : 'secondary'} icon={icon} aria-pressed={mode === shape}
                disabled={player !== 'ready' || !canEdit} onClick={() => choose(shape)}>
                {label}
              </Button>
            ))}
            <Button size="sm" variant="ghost" icon={<StickyNote className="h-3.5 w-3.5" />} disabled={player !== 'ready' || !canEdit}
              tooltip="A note about this whole moment, without pointing" onClick={() => { closeComposer(); setComposing({ time: state?.time ?? 0 }) }}>
              Note this moment
            </Button>
          </div>
          <div className="flex items-center gap-2">
            {state && <span className="font-mono text-2xs tabular text-ink-subtle" aria-label="Player time">{moment(state.time)} / {moment(state.duration)}</span>}
            <Button size="sm" variant="ghost" iconOnly aria-label="Reload the player" tooltip="Load the chapter’s latest files" icon={<RefreshCw className="h-3.5 w-3.5" />}
              disabled={player !== 'ready'} onClick={() => { setNotice(null); void api.reviewReload().catch((err) => setError(errorMessage(err, 'Could not reload.'))) }} />
          </div>
        </div>
        {mode && <p className="text-xs text-ink-muted">{mode === 'point' ? 'Click the thing you mean in the player.' : `Drag a ${mode} around the thing you mean in the player.`} Pause first so it stays still.</p>}
        {notice && <p role="status" className="text-xs text-ink-subtle">{notice}</p>}
        {!composing && text.trim() && <p className="text-xs text-ink-muted">The note you were writing is kept. Point at something, or press Note this moment, to go on with it.</p>}
        {error && <Callout tone="danger" onDismiss={() => setError(null)}>{error}</Callout>}

        <Panel>
          <PanelHeader title="Quick render" description="A fast, low-quality render to watch the motion smoothly when live playback stutters. It isn’t the chapter’s render." />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" icon={<Clapperboard className="h-3.5 w-3.5" />} loading={watching} disabled={busy !== null || watching || live || !view.hasSource} onClick={() => void quickRender()}>
              {draft?.file ? 'Make a new quick render' : 'Quick render'}
            </Button>
            {watching && <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => void api.stopQuickRender(video.id, chapter)}>Stop</Button>}
            {watching && draft?.waiting && <span role="status" className="text-2xs text-ink-subtle">Waiting for another video’s render to finish. One renders at a time.</span>}
            {draft?.madeAt && <span className="text-2xs text-ink-subtle">Made {clockWithDate(draft.madeAt)}</span>}
          </div>
          {draft?.file && <div className="mt-3"><VideoPlayer file={draft.file} label={`Quick render of ${phase.label}`} version={draft.bytes} /></div>}
        </Panel>
      </div>

      <div className="space-y-3">
        {composing && (
          <Panel>
            <PanelHeader
              title={`New note at ${moment(composing.time)}`}
              description={pointing ? (shotName(pointing.shot) ? `Shot ${shotName(pointing.shot)}` : 'No shot found under that spot') : 'About this whole moment'}
              action={<Button size="sm" variant="ghost" iconOnly aria-label="Drop this note" icon={<X className="h-3.5 w-3.5" />} onClick={dropComposer} />}
            />
            {pointing?.crop && <img src={pointing.crop} alt="The area you pointed at" className="mt-3 max-h-40 rounded-lg border border-white/10" />}
            {pointing && (
              <fieldset className="mt-3">
                <legend className="text-xs font-medium text-ink">Targets</legend>
                {pointing.targets.length === 0 ? (
                  <p className="mt-1 text-xs text-ink-subtle">Nothing with a name was found there. The note is pinned to this moment and area.</p>
                ) : (
                  <ul className="mt-1.5 space-y-1">
                    {pointing.targets.map((target, index) => (
                      <li key={`${target.shot}${target.id}`}>
                        <label className="flex cursor-pointer items-start gap-2 text-xs text-ink-muted">
                          <input type="checkbox" className="mt-0.5" checked={chosen.includes(index)}
                            onChange={(event) => setChosen((list) => event.target.checked ? [...list, index] : list.filter((entry) => entry !== index))} />
                          <span><span className="font-mono text-ink">{target.id}</span> · {target.tag}{target.text ? ` · “${target.text.slice(0, 60)}”` : ''}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </fieldset>
            )}
            <Field className="mt-3" label="What should change?" htmlFor={textId}>
              <TextArea id={textId} rows={4} maxLength={REVIEW_NOTE_MAX} value={text} autoFocus onChange={(event) => setText(event.target.value)}
                placeholder="For example: make this label bigger and keep it on screen a second longer." />
            </Field>
            <p className="mt-1.5 text-2xs text-ink-subtle">After saving, you can add pictures or a picture link to the note.</p>
            <div className="mt-3 flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={dropComposer}>Cancel</Button>
              <Button size="sm" variant="primary" loading={busy === 'save'} disabled={busy !== null || !text.trim() || !canEdit} onClick={() => void saveNote()}>Save note</Button>
            </div>
          </Panel>
        )}

        <Panel>
          <PanelHeader
            title="Review notes"
            description={notes ? `${notes.notes.length} ${notes.notes.length === 1 ? 'note' : 'notes'}, ${openCount} open` : 'Loading…'}
          />
          {notes?.problem && <Callout className="mt-3" tone="danger">{notes.problem}</Callout>}
          {live && <p className="mt-3 text-xs text-ink-muted">This chapter is running. Notes can change once it stops.{phase.progress ? ` ${phase.progress.label}` : ''}</p>}
          {notes && notes.notes.length === 0 && !notes.problem && <p className="mt-3 text-xs text-ink-subtle">No notes yet. Pause the player, choose Box, Circle or Click, and point at what should change.</p>}
          {notes && notes.notes.length > 0 && (
            <ul className="mt-3 space-y-2">
              {notes.notes.map((note) => (
                <NoteCard key={note.id} note={note} canEdit={canEdit} busy={busy}
                  onSeek={() => void api.reviewSeek(note.time).catch(() => {})}
                  onAct={(name, call) => act(name, call)}
                  videoId={video.id} chapter={chapter} />
              ))}
            </ul>
          )}
        </Panel>

        <Panel>
          <PanelHeader title="Apply changes" description="One Claude run changes only what the open notes point at, keeps the timing to the narration, and writes a result on each note. It doesn’t render." />
          {oldSkill && (
            <p role="alert" className="mt-2 text-xs text-warning">
              Your armaan-longform skill is version {skill?.version}. Apply changes needs 1.3.0 or newer: an older skill doesn’t know the fix run.
            </p>
          )}
          {!live && <PhaseChoices video={video} phase={phase} tasks={phase.tasks} />}
          {phase.oldSources && <p className="mt-2 text-xs text-warning">{phase.oldSources} Your notes stay.</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" icon={<Wand2 className="h-3.5 w-3.5" />} loading={busy === 'apply'}
              disabled={busy !== null || watching || live || openCount === 0 || !!notes?.problem || phase.oldSources !== null} tooltip={phase.oldSources ?? undefined} onClick={() => void runChapter('apply')}>
              {openCount > 0 ? `Apply changes (${openCount} open)` : 'Apply changes'}
            </Button>
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Render chapter"
            description={phase.renderPending
              ? 'The changes are in the sources. BridgeClip renders the chapter itself (no Claude run), then scans every frame.'
              : 'Renders the chapter’s current sources without a Claude run, then scans every frame. The old render is kept in .work/previous.'}
          />
          <div className="mt-3">
            <Button size="sm" variant={phase.renderPending ? 'primary' : 'secondary'} icon={<Check className="h-3.5 w-3.5" />} loading={busy === 'render'}
              disabled={busy !== null || watching || live || !view.hasSource || phase.oldSources !== null} tooltip={phase.oldSources ?? undefined} onClick={() => void runChapter('render')}>
              Render chapter
            </Button>
          </div>
        </Panel>
      </div>
    </div>
  )
}

interface NoteCardProps {
  note: ReviewNoteView
  canEdit: boolean
  busy: string | null
  videoId: string
  chapter: string
  onSeek: () => void
  onAct: (name: string, call: () => Promise<ReviewNotesView | null | void>) => Promise<boolean>
}

function NoteCard({ note, canEdit, busy, videoId, chapter, onSeek, onAct }: NoteCardProps): React.JSX.Element {
  const api = getApi().longform
  const status = NOTE_STATUS[note.status]
  const [editing, setEditing] = useState<'text' | 'reopen' | 'link' | null>(null)
  const [value, setValue] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const fieldId = useId()
  const key = (name: string): string => `${name}:${note.id}`

  const submit = async (): Promise<void> => {
    const done = editing === 'link'
      ? await onAct(key('link'), () => api.addReviewLink(videoId, chapter, note.id, value))
      : await onAct(key(editing ?? 'text'), () => api.updateReviewNote(videoId, chapter, note.id, editing === 'reopen' ? { kind: 'reopen', text: value } : { kind: 'text', text: value }))
    if (done) { setEditing(null); setValue('') }
  }

  return (
    <li className="glass-well rounded-xl p-3" aria-label={`Note at ${moment(note.time)}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <button type="button" onClick={onSeek} className="rounded font-mono text-xs tabular text-accent underline-offset-2 hover:underline" aria-label={`Go to ${moment(note.time)}`}>
          {moment(note.time)}
        </button>
        {shotName(note.shot) && <span className="text-2xs text-ink-subtle">shot {shotName(note.shot)}</span>}
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      {note.targets.length > 0 && (
        <p className="mt-1 flex flex-wrap gap-1">
          {note.targets.map((target) => <span key={`${target.shot}${target.id}`} className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-2xs text-ink-muted">{target.id}</span>)}
        </p>
      )}
      <p className="mt-1.5 whitespace-pre-wrap break-words text-sm text-ink" data-selectable>{note.text}</p>
      {(note.cropFile || note.refFiles.length > 0) && (
        <div className="mt-2 flex flex-wrap gap-2">
          {note.cropFile && <img src={localFileUrl(note.cropFile)} alt="The area pointed at" className="h-16 rounded-md border border-white/10" />}
          {note.refFiles.map((ref) => ref.file
            ? <img key={ref.name} src={localFileUrl(ref.file)} alt={ref.source ? `Picture from ${ref.source}` : 'Added picture'} title={ref.source ?? undefined} className="h-16 rounded-md border border-accent/30" />
            : <span key={ref.name} className="text-2xs text-ink-subtle">{ref.name} is missing</span>)}
        </div>
      )}
      {note.result && <p className="mt-2 text-xs text-ink-muted" data-selectable><span className="text-ink-subtle">Result: </span>{note.result}</p>}
      {note.appliedIn && <p className="mt-0.5 text-2xs text-ink-subtle">By the fix run started {clockWithDate(note.appliedIn)}</p>}
      {note.earlier.length > 0 && (
        <Disclosure className="mt-2" title="Earlier rounds" meta={String(note.earlier.length)}>
          <ol className="space-y-1.5">
            {note.earlier.map((round, index) => (
              <li key={index} className="text-xs text-ink-muted" data-selectable>
                <span className="text-ink">{round.text}</span>{round.result ? <span className="text-ink-subtle"> → {round.result}</span> : null}
              </li>
            ))}
          </ol>
        </Disclosure>
      )}

      {editing && (
        <div className="mt-2">
          {editing === 'link' ? (
            <TextInput inputSize="sm" aria-label="Picture web address" placeholder="https://… (a PNG, JPG or WebP picture)" value={value} maxLength={2000} onChange={(event) => setValue(event.target.value)} />
          ) : (
            <Field label={editing === 'reopen' ? 'What should change now?' : 'Edit the note'} htmlFor={fieldId}>
              <TextArea id={fieldId} rows={3} maxLength={REVIEW_NOTE_MAX} value={value} onChange={(event) => setValue(event.target.value)} />
            </Field>
          )}
          <div className="mt-2 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { setEditing(null); setValue('') }}>Cancel</Button>
            <Button size="sm" variant="primary" loading={busy === key(editing)} disabled={busy !== null || !value.trim()} onClick={() => void submit()}>
              {editing === 'link' ? 'Add picture' : editing === 'reopen' ? 'Reopen' : 'Save'}
            </Button>
          </div>
        </div>
      )}

      {canEdit && !editing && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {note.status === 'open' && (
            <>
              <Button size="sm" variant="ghost" onClick={() => { setEditing('text'); setValue(note.text) }}>Edit</Button>
              <Button size="sm" variant="ghost" icon={<ImagePlus className="h-3.5 w-3.5" />} loading={busy === key('image')} disabled={busy !== null || note.refs.length >= 3}
                onClick={() => void onAct(key('image'), () => api.addReviewImage(videoId, chapter, note.id))}>
                Picture
              </Button>
              <Button size="sm" variant="ghost" icon={<Link2 className="h-3.5 w-3.5" />} disabled={busy !== null || note.refs.length >= 3} onClick={() => { setEditing('link'); setValue('') }}>
                Picture link
              </Button>
            </>
          )}
          {(note.status === 'applied' || note.status === 'declined') && (
            <Button size="sm" variant="secondary" icon={<Check className="h-3.5 w-3.5" />} loading={busy === key('ok')} disabled={busy !== null}
              onClick={() => void onAct(key('ok'), () => api.updateReviewNote(videoId, chapter, note.id, { kind: 'ok' }))}>
              OK
            </Button>
          )}
          {note.status !== 'open' && (
            <Button size="sm" variant="ghost" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => { setEditing('reopen'); setValue('') }}>Reopen</Button>
          )}
          {(note.status === 'open' || note.status === 'ok') && (
            <Button size="sm" variant={confirmDelete ? 'danger' : 'ghost'} icon={<Trash2 className="h-3.5 w-3.5" />} loading={busy === key('delete')} disabled={busy !== null}
              onBlur={() => setConfirmDelete(false)}
              onClick={() => {
                if (!confirmDelete) { setConfirmDelete(true); return }
                void onAct(key('delete'), () => api.deleteReviewNote(videoId, chapter, note.id))
              }}>
              {confirmDelete ? 'Delete this note?' : 'Delete'}
            </Button>
          )}
        </div>
      )}
    </li>
  )
}
