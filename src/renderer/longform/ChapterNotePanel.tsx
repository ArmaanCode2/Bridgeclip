import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Save } from 'lucide-react'
import { COSTLY_EFFORTS } from '../../shared/longform'
import { CHAPTER_NOTE_MAX, type ChapterNoteEntry } from '../../shared/longform-final'
import type { PhaseView, VideoDetail } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'
import { Button } from '../components/ui/Button'
import { Dialog, DialogFooter } from '../components/ui/Dialog'
import { Field, TextArea } from '../components/ui/Field'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Disclosure, useDialogKeys } from './final-shared'
import { clockWithDate } from './format'
import { PhaseChoices } from './PhaseRow'
import { useLongformStore } from './use-longform-store'
import { useVideosStore } from './use-videos-store'

const NOTE_PLACEHOLDER = 'For example: make the insulin chart bigger and hold it two seconds longer. Keep the mascot out of shot 3.'

/** The first armaan-longform version whose animate task reads chapter notes. */
const NOTES_SKILL_VERSION = [1, 2, 0]
/** Flat 3D shots (Next plan, Phase 6) need this skill version: an older one builds them in 2D. */
const THREE_D_SKILL_VERSION = [1, 6, 0]

function characters(count: number): string {
  return `${count.toLocaleString('en-US')} / ${CHAPTER_NOTE_MAX.toLocaleString('en-US')}`
}

/** The chapter's note as BridgeClip saved it, from the video detail a save answers with. */
export function savedNoteOf(detail: VideoDetail, phaseId: string): string {
  return detail.phases.find((entry) => entry.id === phaseId)?.note ?? ''
}

/** True for a version such as "1.1.1" older than `minimum`; false when it can't be read. */
export function skillOlderThan(version: string | null, minimum: readonly number[]): boolean {
  const parts = version?.trim().split('.').map(Number) ?? []
  if (parts.length === 0 || parts.some((part) => !Number.isInteger(part))) return false
  for (let index = 0; index < minimum.length; index++) {
    const part = parts[index] ?? 0
    if (part !== minimum[index]) return part < minimum[index]
  }
  return false
}

interface ChapterNotePanelProps {
  video: VideoDetail
  phase: PhaseView
  /** The chapter is queued, running or stopping: nothing can change. */
  live: boolean
  history: ChapterNoteEntry[]
  /** The Note box's text, kept by the Chapter view so Start and Redo can carry it. */
  draft: string
  onDraft: (text: string) => void
  /** After a save: the Chapter view reads the history again. */
  onSaved: () => void
}

/**
 * Before you run (docs/LONGFORM_NEXT_PLAN.md Phase 1): the chapter's model and effort, and its note,
 * which the animate task reads each time it starts or continues. Past notes are listed below it.
 */
export function ChapterNotePanel({ video, phase, live, history, draft, onDraft, onSaved }: ChapterNotePanelProps): React.JSX.Element {
  const fieldId = useId()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const skill = useLongformStore((s) => s.skill)
  // The model editor shows whether Claude Code is installed and signed in; the skill's version is checked below.
  useEffect(() => { void useLongformStore.getState().load() }, [])
  const oldSkill = skill?.found === true && skillOlderThan(skill.version, NOTES_SKILL_VERSION)

  // The chapter's flat 3D shots from the storyboard (Next plan, Phase 6), when it has any.
  const [threeD, setThreeD] = useState<{ ids: string[]; seconds: number } | null>(null)
  useEffect(() => {
    let current = true
    setThreeD(null)
    if (!phase.chapter) return
    getApi().longform.storyboard(video.id).then((view) => {
      const shots = view.chapters.find((chapter) => chapter.id === phase.chapter)?.shots.filter((shot) => shot.threeD) ?? []
      if (current && shots.length) setThreeD({ ids: shots.map((shot) => shot.id), seconds: shots.reduce((sum, shot) => sum + (shot.approxSeconds ?? 0), 0) })
    }, () => {})
    return () => { current = false }
  }, [video.id, phase.chapter])

  const savedNote = phase.note ?? ''
  const dirty = draft.trim() !== savedNote
  const effort = phase.choices.animate?.effort
  const costly = effort !== undefined && COSTLY_EFFORTS.includes(effort)

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      const detail = await getApi().longform.setChapterNote(video.id, phase.id, draft)
      useVideosStore.getState().applyDetail(detail)
      // The box shows the note as saved (BridgeClip drops control characters), so it never stays "not saved".
      onDraft(savedNoteOf(detail, phase.id))
      setSaved(true)
      onSaved()
    } catch (err) {
      setError(errorMessage(err, 'Could not save the note.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Before you run"
        description="The model, effort and note this chapter uses. The animate task reads the note when the chapter starts or is redone, and again when a stopped run continues. Its log says what it did with each point."
      />
      {oldSkill && (
        <p role="alert" className="mt-2 text-xs text-warning">
          Your armaan-longform skill is version {skill?.version}. Chapter notes need 1.2.0 or newer: an older skill may ignore the note.
        </p>
      )}
      {live ? (
        <p className="mt-3 text-xs text-ink-muted">This chapter is running or waiting for its turn. Stop it to change its model or note.</p>
      ) : (
        <PhaseChoices video={video} phase={phase} tasks={phase.tasks} />
      )}
      {costly && (
        <p className="mt-2 text-2xs text-warning">
          Extra high and Max use much more of your Claude plan. One chapter at Extra high has used 0.3–1.2 M tokens.
        </p>
      )}
      {threeD && (
        <p className="mt-2 text-2xs text-ink-muted">
          {threeD.ids.length} flat 3D {threeD.ids.length === 1 ? 'shot' : 'shots'} in this chapter: <span className="font-mono">{threeD.ids.join(', ')}</span>{threeD.seconds > 0 ? ` (about ${Math.round(threeD.seconds)} s)` : ''}, when the video’s style has a 3D look. The animate task renders a chapter with 3D on two workers, and so does BridgeClip’s Render chapter: in one test on this laptop, HyperFrames’ own choice of one worker took about 1.8 times as long.
          {skill?.found === true && skillOlderThan(skill.version, THREE_D_SKILL_VERSION) && <span className="text-warning"> Your armaan-longform skill is version {skill.version}: 3D shots need 1.6.0, so an older skill builds them in 2D.</span>}
        </p>
      )}

      <Field className="mt-4" label="Note" htmlFor={fieldId} hint="Special instructions for this chapter. A note can’t break the timing to the narration or the style’s rules.">
        <TextArea
          id={fieldId}
          rows={5}
          maxLength={CHAPTER_NOTE_MAX}
          value={draft}
          disabled={live || saving}
          placeholder={NOTE_PLACEHOLDER}
          onChange={(event) => { onDraft(event.target.value); setSaved(false) }}
        />
      </Field>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <span className="font-mono text-2xs tabular text-ink-subtle">{characters(draft.length)}</span>
        <div className="flex items-center gap-2">
          {saved && !dirty && <span role="status" className="text-xs text-success">Saved.</span>}
          {dirty && !saving && <span className="text-xs text-ink-subtle">Not saved yet</span>}
          <Button size="sm" variant="primary" icon={<Save className="h-3.5 w-3.5" />} loading={saving} disabled={!dirty || live || saving}
            tooltip={live ? 'Wait for this chapter to stop first' : undefined} onClick={() => void save()}>
            Save note
          </Button>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}

      {history.length > 0 && (
        <Disclosure className="mt-4" title="Note history" meta={history.length === 1 ? '1 saved note' : `${history.length} saved notes`}>
          <ol className="space-y-2" aria-label="Saved notes, newest first">
            {[...history].reverse().map((entry, index) => (
              <li key={`${entry.at}-${index}`} className="glass-well rounded-xl p-3">
                <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-ink-subtle">
                  <span className="font-mono tabular">Saved {clockWithDate(entry.at)}</span>
                  <span>{entry.usedBy ? `Used by the run started ${clockWithDate(entry.usedBy)}` : 'No run has used it yet'}</span>
                </p>
                {entry.text
                  ? <p className="mt-1.5 whitespace-pre-wrap break-words text-xs text-ink-muted" data-selectable>{entry.text}</p>
                  : <p className="mt-1.5 text-xs text-ink-subtle">Note cleared</p>}
              </li>
            ))}
          </ol>
        </Disclosure>
      )}
    </Panel>
  )
}

interface RunChapterDialogProps {
  title: string
  body: string
  /** The note box's label: "What should change?" for a redo. */
  label: string
  confirmLabel: string
  initialNote: string
  /** Each change, so the text is still there after Cancel or a crash (BUG-209). */
  onNote: (note: string) => void
  /** Saves the note when it changed, then starts the chapter. Resolves to null, or to the error to show. */
  onConfirm: (note: string) => Promise<string | null>
  /** Must be stable. */
  onClose: () => void
}

/** Start or Redo from the Chapter view: the note goes with the run. */
export function RunChapterDialog({ title, body, label, confirmLabel, initialNote, onNote, onConfirm, onClose }: RunChapterDialogProps): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null)
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  const titleId = useId()
  const fieldId = useId()
  const [note, setNote] = useState(initialNote)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A ref, so the dialog's key handling isn't set up again (and focus moved) while it works.
  const busyRef = useRef(false)
  const close = useCallback(() => { if (!busyRef.current) onClose() }, [onClose])
  useDialogKeys(panelRef, fieldRef, close)

  const confirm = async (): Promise<void> => {
    busyRef.current = true
    setBusy(true)
    setError(null)
    const failure = await onConfirm(note)
    busyRef.current = false
    setBusy(false)
    if (failure) setError(failure)
    else onClose()
  }

  return (
    <Dialog ref={panelRef} aria-labelledby={titleId} onBackdropMouseDown={close} panelClassName="max-w-[520px]">
      <div className="px-5 pb-5 pt-5">
        <h2 id={titleId} className="text-base font-semibold text-ink">{title}</h2>
        <p className="mt-1.5 text-sm text-ink-muted" data-selectable>{body}</p>
        <Field className="mt-4" label={label} htmlFor={fieldId} hint="Saved as the chapter’s note before it runs. Leave it empty for no note.">
          <TextArea
            ref={fieldRef}
            id={fieldId}
            rows={6}
            maxLength={CHAPTER_NOTE_MAX}
            value={note}
            disabled={busy}
            placeholder={NOTE_PLACEHOLDER}
            onChange={(event) => { setNote(event.target.value); onNote(event.target.value) }}
          />
        </Field>
        <p className="mt-1.5 font-mono text-2xs tabular text-ink-subtle">{characters(note.length)}</p>
        {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}
      </div>
      <DialogFooter>
        <Button disabled={busy} onClick={close}>Cancel</Button>
        <Button variant="primary" loading={busy} onClick={() => void confirm()}>{confirmLabel}</Button>
      </DialogFooter>
    </Dialog>
  )
}
