import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { liveJobIds } from './job-manager'

/** Still running this long after the person chose to quit: something (the unsaved-edits prompt) cancelled it. */
const QUIT_CANCELLED_MS = 10_000

let confirmed = false
let asking = false

/**
 * True while a quit waits for the person to say whether running or queued clip jobs may be stopped
 * (BUG-006). The other before-quit handlers check it, so a quit that is held stops nothing.
 */
export function clipJobsHoldQuit(): boolean {
  return !confirmed && liveJobIds().size > 0
}

/**
 * before-quit: quitting kills every clip worker and cancels the queue, so with clip jobs going
 * BridgeClip asks first. Closing the last window quits on Windows and Linux, so "Keep BridgeClip
 * open" brings a window back.
 */
export function guardClipJobsQuit(event: { preventDefault: () => void }, window: BrowserWindow | null, reopenWindow: () => void): void {
  if (!clipJobsHoldQuit()) return
  event.preventDefault()
  if (asking) return
  asking = true
  const count = liveJobIds().size
  const options: MessageBoxOptions = {
    type: 'warning',
    buttons: ['Quit and stop them', 'Keep BridgeClip open'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: count === 1 ? 'A clip job is still running or waiting.' : `${count} clip jobs are still running or waiting.`,
    detail: 'Quitting stops them. After BridgeClip opens again, Jobs can start a job from a link or a Library video again, and continue it from its transcript if transcription had finished. A video chosen from elsewhere has to be chosen again in Create.'
  }
  void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)).then(({ response }) => {
    asking = false
    if (response !== 0) {
      reopenWindow()
      return
    }
    confirmed = true
    // If the quit is cancelled after all, the next one asks again.
    setTimeout(() => { confirmed = false }, QUIT_CANCELLED_MS).unref?.()
    app.quit()
  }).catch(() => { asking = false })
}
