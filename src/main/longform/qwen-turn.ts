/**
 * Voice turns (docs/LONGFORM_PLAN.md § 12).
 *
 * One Qwen job at a time: Qwen 1.7B needs 7–8 GB, so the voice lab and the Voice phase take turns.
 * The lab refuses to start while a Voice phase runs, and the runner keeps a Voice phase queued
 * while the lab works, then starts it when the lab is done.
 *
 * A voice that is being changed (`video:<id>`, `style:<name>`) is locked for the few seconds its
 * files are copied: the runner starts no phase of that video, and New video refuses that style.
 */

let labBusy = false
const changing = new Set<string>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of [...listeners]) {
    try { listener() } catch { /* one listener can't stop the others */ }
  }
}

export function voiceLabBusy(): boolean {
  return labBusy
}

export function setVoiceLabBusy(busy: boolean): void {
  labBusy = busy
  // Also when it starts: a waiting Voice phase then says why.
  notify()
}

/** Changes being made now (a voice, a style's copy, a video's music): a quit would cut them short. */
export function changesRunning(): number {
  return changing.size
}

export function voiceChanging(key: string): boolean {
  return changing.has(key)
}

/** Runs `work` with `key` locked. The lock is taken in the caller's tick, so a check made just before still holds. */
export async function whileVoiceChanges<T>(key: string, work: () => Promise<T>): Promise<T> {
  if (changing.has(key)) throw new Error('This voice is already being changed. Wait a moment, then try again.')
  changing.add(key)
  try {
    return await work()
  } finally {
    changing.delete(key)
    notify()
  }
}

/** Called each time the lab starts or finishes a job, or a voice change ends, so a waiting phase can start or say why it waits. */
export function onVoiceTurnFree(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
