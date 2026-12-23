import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import type { RunningWork } from './restart-checks'

/** Still running this long after the person chose to quit: something (the unsaved-edits prompt) cancelled it. */
const QUIT_CANCELLED_MS = 10_000

let confirmed = false
let confirmedUntil: NodeJS.Timeout | null = null
let asking = false

/** The person said the work may be stopped. If the quit is cancelled after all, the next one asks again. */
function confirmQuit(): void {
  confirmed = true
  if (confirmedUntil) clearTimeout(confirmedUntil)
  confirmedUntil = setTimeout(() => { confirmed = false }, QUIT_CANCELLED_MS)
  confirmedUntil.unref?.()
}

/** True while the question is open: the quit is neither going on nor cancelled. */
export function quitQuestionOpen(): boolean {
  return asking
}

/** For a quit that first has to save something: calling the result says again what the person has answered already. */
export function keepQuitAnswer(): () => void {
  return confirmed ? confirmQuit : () => {}
}

/**
 * True while a quit waits for the person to say whether the work going on may be stopped (BUG-006, and
 * since BUG-236 everything Restart to update asks about). The other before-quit handlers check it, so a
 * quit that is held stops nothing.
 */
export function workHoldsQuit(work: readonly RunningWork[]): boolean {
  return !confirmed && work.length > 0
}

/** What becomes of each kind of work, and how to go on with it. */
const AFTER: Record<RunningWork['kind'], string> = {
  clips: 'Clipping jobs: after BridgeClip opens again, Jobs can start a job from a link or a Library video again, and continue it from its transcript if transcription had finished. A video chosen from elsewhere has to be chosen again in Create.',
  longform: 'Long-form: a step that was cut short shows Interrupted and can be continued.',
  voice: 'Voice Lab: a voice that is being made or isn’t saved yet is lost. Save it first to keep it.',
  exports: 'Clip export: the clips not copied yet are missing in the folder you chose, and the last one can be cut off. Export them again.',
  editor: 'Clip editor: your edits and finished exports are kept. The clip being made is lost, and the clips after it stay ready.',
  uploads: 'Uploads are cut off and have to be started again.',
  other: 'Downloads, transcriptions and replies have to be started again.'
}

const listed = (items: readonly string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`

/**
 * before-quit: with work going on BridgeClip asks first. Closing the last window quits on Windows and
 * Linux, so "Keep BridgeClip open" brings a window back.
 */
export function guardWorkQuit(event: { preventDefault: () => void }, work: readonly RunningWork[], window: BrowserWindow | null, reopenWindow: () => void): void {
  if (!workHoldsQuit(work)) return
  event.preventDefault()
  if (asking) return
  asking = true
  const kinds = [...new Set(work.map((item) => item.kind))]
  const options: MessageBoxOptions = {
    type: 'warning',
    buttons: ['Quit and stop this work', 'Keep BridgeClip open'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: `BridgeClip is still working on ${listed(work.map((item) => item.text))}.`,
    detail: `Quitting stops this.\n\n${kinds.map((kind) => AFTER[kind]).join('\n\n')}`
  }
  void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)).then(({ response }) => {
    asking = false
    if (response !== 0) {
      reopenWindow()
      return
    }
    confirmQuit()
    app.quit()
  }).catch(() => { asking = false })
}
