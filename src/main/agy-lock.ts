/**
 * Shared electron-free mutex coordinating agy CLI calls between Long-form's pacing gate
 * and Clips' Google Agy Plan (Test connection, titles and captions), without imposing
 * Long-form's 60 s gap or daily caps on Clips.
 */

let tail: Promise<void> = Promise.resolve()
let planRunning = 0
let activePlanStop: (() => void) | null = null
let heldForQuitUntil = 0
const listeners = new Set<() => void>()

export function onAgyPlanChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify(): void {
  for (const listener of listeners) {
    try { listener() } catch { /* a listener never stops the lock */ }
  }
}

export function agyPlanActive(): boolean {
  return planRunning > 0
}

export function setAgyPlanRunning(delta: 1 | -1): void {
  planRunning = Math.max(0, planRunning + delta)
  notify()
}

export function setAgyPlanStop(stop: (() => void) | null): void {
  activePlanStop = stop
}

export function endAgyPlanRun(): boolean {
  if (!activePlanStop) return false
  activePlanStop()
  return true
}

export function holdAgyPlanForQuit(untilMs: number): void {
  heldForQuitUntil = Math.max(heldForQuitUntil, untilMs)
}

export function isAgyHeldForQuit(now = Date.now()): boolean {
  return now < heldForQuitUntil
}

/**
 * Waits for the shared agy slot. Returns an idempotent release function once held,
 * or null if `signal` aborts while waiting.
 */
export function acquireAgyLock(signal?: AbortSignal): Promise<(() => void) | null> {
  if (signal?.aborted) return Promise.resolve(null)
  let releaseNext!: () => void
  const mine = new Promise<void>((resolve) => { releaseNext = resolve })
  const prev = tail
  tail = prev.then(() => mine, () => mine)
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    releaseNext()
  }
  return new Promise<(() => void) | null>((resolve) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      // Keep queue moving once `prev` finishes without handing out the slot.
      void prev.then(release, release)
      resolve(null)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    void prev.then(() => {
      signal?.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      resolve(release)
    })
  })
}
