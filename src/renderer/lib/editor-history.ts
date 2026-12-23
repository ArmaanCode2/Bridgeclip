import { refineEdit, renderEditKey, trimRange, type CandidateEdit, type EditorRange } from '../../shared/clip-editor'

/** The editor's undo, redo and save shortcuts. */
export type EditorShortcut = 'undo' | 'redo' | 'save'

type ShortcutKey = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>

/**
 * The editor shortcut a key press asks for, or null. Z is compared without case: with Shift held, or Caps
 * Lock on, Windows and Linux report 'Z', so redo never matched (BUG-058). Ctrl+Y is redo, as on Windows:
 * new, so never with Shift or Alt (AltGr), and Cmd+Y on a Mac is left alone. Everything else is as it was:
 * Ctrl+Alt+Z undoes, Ctrl+Shift+S ('S') isn't save, and a Mac's Cmd+Shift+S ('s') is.
 */
export function editorShortcut(e: ShortcutKey): EditorShortcut | null {
  if (!(e.metaKey || e.ctrlKey)) return null
  const key = e.key.toLowerCase()
  if (key === 'z') return e.shiftKey ? 'redo' : 'undo'
  if (key === 'y' && e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) return 'redo'
  if (key === 's' && (!e.shiftKey || e.key === 's')) return 'save'
  return null
}

/** How many undo steps the editor keeps. */
export const UNDO_STEPS = 50

export interface EditHistory {
  /** Notes a baked clip's render before the clip changes. */
  leaving: (candidate: CandidateEdit | undefined) => void
  /** One undo step before edits[selected] changes: notes its render now and returns the stack update. */
  step: <T extends CandidateEdit>(edits: T[], selected: number) => (stack: T[][]) => T[][]
  /** The snapshot Undo or Redo puts back: a baked clip whose content isn't the render it left is Refining. */
  restore: <T extends CandidateEdit>(snapshot: T[], current: T[]) => T[]
  clear: () => void
}

/**
 * The editor's undo steps and the render each baked clip had when it last changed. Undo can put back an
 * old edit, but only a completed render creates Baked: a restored baked clip stays Baked only when its
 * content is the render it left (main checks the same identity on save). Every edit path takes its undo
 * step through step(), which notes that render first; the drags used to skip it, so undoing a drag on a
 * baked clip left it in Refining (BUG-059).
 */
export function createEditHistory(): EditHistory {
  const renders = new Map<string, string>()
  const leaving = (candidate: CandidateEdit | undefined): void => {
    if (candidate?.status === 'baked') renders.set(candidate.id, renderEditKey(candidate))
  }
  return {
    leaving,
    step<T extends CandidateEdit>(edits: T[], selected: number): (stack: T[][]) => T[][] {
      leaving(edits[selected])
      return (stack) => [...stack.slice(-(UNDO_STEPS - 1)), edits]
    },
    restore<T extends CandidateEdit>(snapshot: T[], current: T[]): T[] {
      return snapshot.map((c, i) => c.status === 'baked' && current[i]?.status !== 'baked' && renders.get(c.id) !== renderEditKey(c)
        ? { ...c, status: 'refining' as const } : c)
    },
    clear(): void {
      renders.clear()
    }
  }
}

/**
 * One undo step per gesture on a slider or the title (BUG-057): a slider fires a change for every pixel
 * of a drag, and each one was a step, so one drag filled the history. A gesture begins on pointer down, a
 * key press (not a repeat) or focus, and ends on pointer up, key up or blur; only its first change is a
 * step. Focus never restarts a gesture already open on its control: Chromium moves a slider on pointer
 * down before it focuses it. A change outside a gesture on its control (set by a script) is a step of
 * its own.
 */
export interface Gestures {
  /** Pointer down or a key press (not a repeat): a new gesture. */
  begin: (control: string) => void
  /** Focus: a new gesture unless one is already open on this control. */
  focus: (control: string) => void
  /**
   * Pointer up, key up or blur of this control. Only its own gesture closes: clicking slider B while slider
   * A has focus moves B before A blurs, and A's blur must not split B's drag into two steps.
   */
  end: (control: string) => void
  /** Whether this change to the control starts an undo step. */
  step: (control: string) => boolean
}

export function createGestures(): Gestures {
  let open: { control: string; stepped: boolean } | null = null
  return {
    begin(control: string): void {
      open = { control, stepped: false }
    },
    focus(control: string): void {
      if (open?.control !== control) open = { control, stepped: false }
    },
    end(control: string): void {
      if (open?.control === control) open = null
    },
    step(control: string): boolean {
      if (!open || open.control !== control) return true
      if (open.stepped) return false
      open.stepped = true
      return true
    }
  }
}

/**
 * The clip to show after Undo or Redo: the selected one if it changed, else the first that did (BUG-284).
 */
export function changedClip(before: CandidateEdit[], after: CandidateEdit[], selected: number): number {
  const changed = (i: number): boolean => after[i] !== before[i] && JSON.stringify(after[i]) !== JSON.stringify(before[i])
  if (changed(selected)) return selected
  const first = after.findIndex((_, i) => changed(i))
  return first < 0 ? selected : first
}

/**
 * Whether an arrow key pressed on a handle starts an undo step (BUG-283). A held key repeats about 30
 * times a second; the whole press is one step, as a drag is. Ask only for a press that changes something.
 */
export function keyStep(gestures: Gestures, control: string, repeat: boolean): boolean {
  if (repeat) gestures.focus(control)
  else gestures.begin(control)
  return gestures.step(control)
}

/** The cut split at t, or null when t isn't inside a cut (100 ms from either end) or the clip has 24 cuts. */
export function splitRanges(ranges: EditorRange[], t: number): EditorRange[] | null {
  const at = Math.round(t)
  const next = ranges.flatMap(([a, b]): EditorRange[] => at > a + 100 && at < b - 100 ? [[a, at], [at, b]] : [[a, b]])
  return next.length > ranges.length && next.length <= 24 ? next : null
}

interface TrimPointer {
  preventDefault(): void
  stopPropagation(): void
  clientX: number
  pointerId: number
  currentTarget: HTMLElement
}

export const sameRanges = (a: EditorRange[], b: EditorRange[]): boolean => a.length === b.length && a.every(([x, y], i) => x === b[i][0] && y === b[i][1])

/**
 * A trim handle dragged along the timeline. Its one undo step is taken on the first move that changes the
 * cut, so pressing a handle without moving adds no step and keeps Redo (BUG-057), and it goes through the
 * editor's pushUndo, which notes a baked clip's render (BUG-059).
 */
export function startTrimDrag<T extends CandidateEdit>(e: TrimPointer, index: number, edge: 0 | 1, viewStart: number, viewEnd: number, duration: number,
  c: T, selected: number, setEdits: (update: (items: T[]) => T[]) => void, pushUndo: () => void, onDone: () => void): () => void {
  e.preventDefault(); e.stopPropagation()
  let target: HTMLElement
  let bounds: DOMRect
  try {
    target = e.currentTarget
    bounds = target.parentElement!.parentElement!.getBoundingClientRect()
    if (!Number.isFinite(bounds.width) || bounds.width <= 0) { onDone(); return () => {} }
  } catch {
    onDone()
    return () => {}
  }
  const pointerStart = e.clientX
  const pointerId = e.pointerId
  target.focus({ preventScroll: true })
  let captured = false
  try {
    target.setPointerCapture(pointerId)
    captured = true
  } catch { /* pointer may have already ended */ }
  if (!captured && target.isConnected === false) { onDone(); return () => {} }
  const moveRoot: EventTarget = !captured && typeof window !== 'undefined' ? window : target
  let changed = false, ended = false
  const done = (event?: Event): void => {
    if (ended) return
    if (event && (event as PointerEvent).pointerId !== undefined && (event as PointerEvent).pointerId !== pointerId) return
    ended = true
    moveRoot.removeEventListener('pointermove', move)
    moveRoot.removeEventListener('pointerup', done)
    moveRoot.removeEventListener('pointercancel', done)
    target.removeEventListener('lostpointercapture', done)
    onDone()
  }
  const move = (event: Event): void => {
    const pointer = event as PointerEvent
    if (pointer.pointerId !== undefined && pointer.pointerId !== pointerId) return
    if (!captured && pointer.pointerType === 'mouse' && (pointer.buttons & 1) === 0) { done(); return }
    const t = c.ranges[index][edge] + (pointer.clientX - pointerStart) / bounds.width * (viewEnd - viewStart)
    const ranges = trimRange(c.ranges, index, edge, t, duration)
    if (!changed) {
      if (sameRanges(ranges, c.ranges)) return
      pushUndo()
      changed = true
    }
    setEdits((items) => items.map((item, i) => i === selected ? refineEdit(item, { ranges }) : item))
  }
  moveRoot.addEventListener('pointermove', move)
  moveRoot.addEventListener('pointerup', done)
  moveRoot.addEventListener('pointercancel', done)
  target.addEventListener('lostpointercapture', done)
  return () => done()
}
