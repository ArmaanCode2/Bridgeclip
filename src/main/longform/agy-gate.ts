import { existsSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { logger } from '../logger'
import { isJsonObject, readRestoring, writeWithLastGood, type JsonRules } from '../durable-file'
import { acquireAgyLock, agyPlanActive, endAgyPlanRun, holdAgyPlanForQuit, onAgyPlanChange } from '../agy-lock'
import { agyConversationsSince } from './agy-transcript'
import { clipsAgyConversationIds } from '../agy-plan/sessions'
import { loadLongformSettings, longformDataFolder } from './settings'
import type { AgyLimits, AgyPacingState } from '../../shared/longform-videos'

/**
 * "Use agy like a normal person" (docs/LONGFORM_PLAN.md § 5). Every agy run in the app, a task's
 * run and an image run alike, asks this gate first: one run at a time across the app, a gap after
 * each run, hourly and daily caps, a daily image cap, and no run at all until a limit's reset time.
 * The record is saved to disk, so restarting BridgeClip never resets the counts.
 */

const KEEP_MS = 2 * 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
/** A record this far ahead was made while the PC's clock was wrong. */
const AHEAD_MS = 5 * 60 * 1000

export type AgyRunResult = 'ok' | 'limit' | 'error'

interface RunRecord {
  id: string
  startedAt: string
  endedAt: string | null
  images: number
  videoId: string | null
  conversationId: string | null
  result: AgyRunResult | 'running'
}

interface GateFile {
  runs: RunRecord[]
  blockedUntil: string | null
  /** blockedUntil is BridgeClip's guess: agy reported a limit without a reset time (BUG-090). */
  blockedGuessed?: boolean
}

function gatePath(): string {
  return join(longformDataFolder(), 'agy-runs.json')
}

const GATE_RULES: JsonRules = { maxBytes: 16 * 1024 * 1024, valid: isJsonObject }

/**
 * Only a missing file reads as empty. A busy or damaged file is an error, because treating it as
 * empty would reset the counts and the limit's block, and the next save would make that permanent.
 * A damaged one is put back from its good copy, which misses one run at most (BUG-203).
 */
function readGate(): GateFile {
  const read = readRestoring(gatePath(), GATE_RULES)
  if (read.state === 'missing') return { runs: [], blockedUntil: null }
  if (read.state === 'unreadable') throw new Error(`Could not read the agy pacing record (${gatePath()}). Try again in a moment.`, { cause: read.error })
  if (read.state === 'damaged') throw new Error(`The agy pacing record is damaged. Delete ${gatePath()} to start a fresh count.`)
  const raw = read.value as Partial<GateFile>
  const runs = Array.isArray(raw.runs) ? raw.runs.filter((run): run is RunRecord => !!run && typeof run.startedAt === 'string') : []
  const file: GateFile = { runs, blockedUntil: typeof raw.blockedUntil === 'string' ? raw.blockedUntil : null, blockedGuessed: raw.blockedGuessed === true }
  if (backToNow(file, Date.now())) {
    logger.warn('longform.agy_gate.clock_was_ahead')
    // Saved, so that "now" stays this moment: asked again and again, the pause after the run would never end.
    try { writeGate(file) } catch { /* tried again at the next read */ }
  }
  return file
}

/**
 * Runs recorded while the PC's clock was ahead would hold agy until that date (BUG-318): they count as made now. A
 * limit found by those runs moves with them; any other limit's reset is meant to be ahead and stays.
 */
function backToNow(file: GateFile, now: number): boolean {
  const ahead = file.runs.flatMap((run) => [run.startedAt, run.endedAt]).map((time) => (time ? Date.parse(time) : NaN)).filter((time) => time > now + AHEAD_MS)
  if (!ahead.length) return false
  const corrected = (time: string): string => (Date.parse(time) > now + AHEAD_MS ? new Date(now).toISOString() : time)
  for (const run of file.runs) {
    run.startedAt = corrected(run.startedAt)
    if (run.endedAt) run.endedAt = corrected(run.endedAt)
  }
  const latest = Math.max(...ahead)
  const blocked = file.blockedUntil ? Date.parse(file.blockedUntil) : NaN
  if (blocked > latest) file.blockedUntil = new Date(blocked - (latest - now)).toISOString()
  return true
}

function writeGate(file: GateFile): void {
  const now = Date.now()
  file.runs = file.runs.filter((run) => now - Date.parse(run.startedAt) < KEEP_MS)
  const path = gatePath()
  try {
    writeWithLastGood(path, JSON.stringify(file, null, 2), GATE_RULES, { mode: 0o600 })
  } catch (error) {
    // Shown as the phase's reason, so it says what happened and what to do (BUG-087).
    throw new Error(`BridgeClip couldn’t save the agy pacing record (${path}): ${error instanceof Error ? error.message : String(error)}. Try again in a moment.`, { cause: error })
  }
}

/**
 * Whether a pause's resume time is the gate's guessed hour (agy gave no reset time), copied into a task's
 * log by make_images or handed out by the gate's own refusal, so a run of guesses can be limited (BUG-090).
 */
export function agyResumeGuessed(resumeAfter: string): boolean {
  try {
    const file = readGate()
    if (!file.blockedGuessed || !file.blockedUntil) return false
    return Math.abs(Date.parse(file.blockedUntil) - Date.parse(resumeAfter)) < 2 * 60 * 1000
  } catch {
    return false
  }
}

/** A run left "running" by a crash or a quit counts as ended when BridgeClip next starts. */
export function recoverAgyGate(): void {
  if (!existsSync(gatePath())) return
  let file: GateFile
  try { file = readGate() } catch (error) {
    logger.warn('longform.agy_gate.unreadable', { message: error instanceof Error ? error.message : 'unknown' })
    return
  }
  let changed = false
  for (const run of file.runs) {
    if (run.result === 'running') {
      run.result = 'error'
      run.endedAt = run.endedAt ?? new Date().toISOString()
      changed = true
    }
  }
  if (changed) writeGate(file)
}

function startOfToday(now: number): number {
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

export function startOfTomorrow(now: number): number {
  const day = new Date(now)
  day.setHours(24, 0, 0, 0)
  return day.getTime()
}

function limits(): AgyLimits {
  return loadLongformSettings().agyLimits
}

/** The earliest time a run asking for `images` images may start, and why, given the record. */
export function nextAllowed(file: GateFile, images: number, now: number, rules: AgyLimits): { at: number; reason: string | null } {
  let at = now
  let reason: string | null = null
  const later = (time: number, why: string): void => {
    if (time > at) { at = time; reason = why }
  }
  if (file.blockedUntil) later(Date.parse(file.blockedUntil), 'agy reported a limit')
  const ended = file.runs.map((run) => (run.endedAt ? Date.parse(run.endedAt) : 0)).filter(Boolean)
  if (ended.length) later(Math.max(...ended) + rules.gapSeconds * 1000, `a ${rules.gapSeconds} s pause between agy runs`)
  const lastHour = file.runs.filter((run) => now - Date.parse(run.startedAt) < HOUR_MS).map((run) => Date.parse(run.startedAt)).sort((a, b) => a - b)
  if (lastHour.length >= rules.runsPerHour) later(lastHour[lastHour.length - rules.runsPerHour] + HOUR_MS, `at most ${rules.runsPerHour} agy runs an hour`)
  const today = file.runs.filter((run) => Date.parse(run.startedAt) >= startOfToday(now))
  const tomorrow = startOfTomorrow(now)
  if (today.length >= rules.runsPerDay) later(tomorrow, `at most ${rules.runsPerDay} agy runs a day`)
  const imagesToday = today.reduce((sum, run) => sum + (run.images || 0), 0)
  if (images > 0 && imagesToday + images > rules.imagesPerDay) later(tomorrow, `at most ${rules.imagesPerDay} images a day`)
  return { at, reason }
}

let queue: Promise<unknown> = Promise.resolve()
let active: string | null = null
/** Set when a quit goes ahead with no agy run going: no new run may start in the last seconds. */
let closedUntil = 0
/** Frees the queue once the granted run's ticket finishes. Set per granted run. */
let release: () => void = () => {}
const listeners = new Set<() => void>()

/** Follow every change to the pacing state (the runner forwards it to the window). */
export function onAgyGateChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function changed(): void {
  for (const listener of listeners) {
    try { listener() } catch { /* a listener never stops the gate */ }
  }
}

onAgyPlanChange(changed)

/**
 * Called when a quit goes ahead. New runs are refused for a short while, so none starts between
 * the quit decision and the app closing (and gets killed then). If the quit was cancelled, for
 * example by the unsaved-edits prompt, runs are allowed again after that short while.
 */
export function holdAgyGateForQuit(ms = 20_000): void {
  closedUntil = Date.now() + ms
  holdAgyPlanForQuit(closedUntil)
}

/** Before a run's recorded start and after its end, a conversation still counts as that run's (clock and folder timing). */
const RUN_SLACK_MS = 5000

/**
 * agy conversations started at or after `sinceMs` that no run through this gate started. The gate
 * lets one run through at a time, so a conversation started while a run was going (or its
 * sub-agents) belongs to that run; any other was started outside BridgeClip's pacing (BUG-019).
 * A Clips job on the Google plan lists its own conversations, which are not Long-form's runs.
 */
export function untrackedAgyConversations(sinceMs: number, now = Date.now()): { id: string; startedAt: number }[] {
  const file = readGate()
  const known = new Set(file.runs.map((run) => run.conversationId).filter((id): id is string => !!id))
  // A run still going owns everything up to now, with the same slack (folder times carry fractions of a millisecond).
  const windows = file.runs.map((run) => [Date.parse(run.startedAt) - RUN_SLACK_MS, (run.endedAt ? Date.parse(run.endedAt) : now) + RUN_SLACK_MS])
  const clips = clipsAgyConversationIds()
  return agyConversationsSince(sinceMs).filter((conversation) =>
    !known.has(conversation.id) && !clips.has(conversation.id) && !windows.some(([from, to]) => conversation.startedAt >= from && conversation.startedAt <= to))
}

/** Counts agy runs BridgeClip didn't start against the hourly and daily run limits, as runs that already ended. */
export function recordUntrackedAgyRuns(found: { id: string; startedAt: number }[], videoId: string | null): void {
  const file = readGate()
  for (const conversation of found) {
    if (file.runs.some((run) => run.conversationId === conversation.id)) continue
    const at = new Date(conversation.startedAt).toISOString()
    file.runs.push({ id: randomUUID(), startedAt: at, endedAt: at, images: 0, videoId, conversationId: conversation.id, result: 'ok' })
  }
  file.runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  writeGate(file)
  changed()
}

/** agy runs no gate run started since `sinceMs`, counted against the limits; returns them. Never throws. */
export function countUntrackedAgyRuns(sinceMs: number, videoId: string | null): { id: string; startedAt: number }[] {
  try {
    const found = untrackedAgyConversations(sinceMs)
    if (found.length) {
      recordUntrackedAgyRuns(found, videoId)
      logger.warn('longform.agy_gate.untracked_runs', { runs: found.length })
    }
    return found
  } catch (error) {
    logger.warn('longform.agy_gate.untracked_check_failed', { message: error instanceof Error ? error.message : 'unknown' })
    return []
  }
}

/** True while an agy run started through the gate or Clips Google plan has not finished. */
export function agyRunActive(): boolean {
  return active !== null || agyPlanActive()
}

/**
 * The longest an agy run may take before BridgeClip ends it (BUG-026): a hung run would otherwise hold
 * Stop, quitting, Delete video and every other agy run.
 */
export const AGY_RUN_LIMIT_MS = 3 * 60 * 60 * 1000
/** After an agy run is ended, how long its exit may take to show before the gate is freed anyway. */
const AGY_STOP_GRACE_MS = 30_000

/** The process of the agy run going now, so the quit dialog can end it. One at a time, like the gate. */
let runningAgy: { stop: () => void; endedByUser: boolean } | null = null

/** Ends the agy run going now (the quit dialog's choice). False when none is going. */
export function endAgyRun(): boolean {
  if (runningAgy) {
    runningAgy.endedByUser = true
    runningAgy.stop()
    return true
  }
  return endAgyPlanRun()
}

/**
 * Waits for an agy run to exit. Past `limitMs` it is ended; endAgyRun ends it early. `ended` says which,
 * or is null when the run exited by itself. An ended run whose exit doesn't show within `graceMs` (a
 * child still holding its output open, or a kill Windows refused) is let go, so the gate never stays held.
 */
export async function waitForAgyRun(
  run: { exited: Promise<{ code: number | null }>; stop: () => void }, limitMs = AGY_RUN_LIMIT_MS, graceMs = AGY_STOP_GRACE_MS
): Promise<{ code: number | null; ended: 'limit' | 'user' | null }> {
  let letGo = (): void => {}
  const gaveUp = new Promise<null>((resolve) => { letGo = () => resolve(null) })
  let grace: NodeJS.Timeout | null = null
  const stop = (): void => {
    run.stop()
    grace ??= setTimeout(() => {
      logger.warn('longform.agy_gate.exit_not_seen', { graceMs })
      letGo()
    }, graceMs)
  }
  const entry = { stop, endedByUser: false }
  runningAgy = entry
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; stop() }, limitMs)
  try {
    const exit = await Promise.race([run.exited, gaveUp])
    return { code: exit ? exit.code : null, ended: entry.endedByUser ? 'user' : timedOut ? 'limit' : null }
  } finally {
    clearTimeout(timer)
    if (grace) clearTimeout(grace)
    if (runningAgy === entry) runningAgy = null
  }
}

export function agyPacingState(now = Date.now()): AgyPacingState {
  let file: GateFile
  let rules: ReturnType<typeof limits>
  try {
    file = readGate()
    // Damaged Long-form settings must not break every snapshot either (BUG-088).
    rules = limits()
  } catch {
    // Shown only: an unreadable record must not break the page. Runs still refuse to start.
    return { busy: agyRunActive(), runsLastHour: 0, runsToday: 0, imagesToday: 0, blockedUntil: null, nextAllowedAt: null }
  }
  const today = file.runs.filter((run) => Date.parse(run.startedAt) >= startOfToday(now))
  const next = nextAllowed(file, 0, now, rules)
  const blocked = file.blockedUntil && Date.parse(file.blockedUntil) > now ? file.blockedUntil : null
  return {
    busy: agyRunActive(),
    runsLastHour: file.runs.filter((run) => now - Date.parse(run.startedAt) < HOUR_MS).length,
    runsToday: today.length,
    imagesToday: today.reduce((sum, run) => sum + (run.images || 0), 0),
    blockedUntil: blocked,
    nextAllowedAt: next.at > now ? new Date(next.at).toISOString() : null
  }
}

export interface AgyTicket {
  /** Record how the run ended. A limit with a reset time blocks every agy run until then. */
  finish: (outcome: { result: AgyRunResult; conversationId?: string | null; images?: number; blockedUntil?: string | null }) => void
  /** The run never started (its caller stopped first): forget it and free the gate. */
  cancel: () => void
}

export type AgyGateAnswer = { ok: true; ticket: AgyTicket } | { ok: false; reason: string; resumeAfter: string | null }

/** Waits `ms`; resolves false at once when the signal aborts. Shared with the agy task launcher. */
export function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false)
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true) }, ms)
    const onAbort = (): void => { clearTimeout(timer); resolve(false) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Waits for this run's turn. Waits up to `maxWaitMs` for the pacing rules; a longer wait (an
 * hourly or daily cap, or a limit's reset) returns `ok: false` with the time to try again, so the
 * caller pauses instead of holding a slot. Only one ticket is out at a time.
 */
export function acquireAgyRun(request: { videoId: string | null; images: number; maxWaitMs: number; signal?: AbortSignal }): Promise<AgyGateAnswer> {
  // More images than a whole day allows would wait for "tomorrow" every day: say so instead.
  const imageCap = limits().imagesPerDay
  if (request.images > imageCap) {
    return Promise.resolve({ ok: false, reason: `This run asks for ${request.images} images, more than the daily cap of ${imageCap}. Ask for ${imageCap} or fewer at a time.`, resumeAfter: null })
  }
  const turn = queue.then(async (): Promise<AgyGateAnswer> => {
    for (;;) {
      if (request.signal?.aborted) return { ok: false, reason: 'Stopped before the agy run started.', resumeAfter: null }
      if (Date.now() < closedUntil) return { ok: false, reason: 'BridgeClip is quitting.', resumeAfter: null }
      const now = Date.now()
      const file = readGate()
      const next = nextAllowed(file, request.images, now, limits())
      if (next.at <= now) {
        const releaseLock = await acquireAgyLock(request.signal)
        if (!releaseLock) return { ok: false, reason: 'Stopped before the agy run started.', resumeAfter: null }
        let id: string
        try {
          if (Date.now() < closedUntil) { releaseLock(); return { ok: false, reason: 'BridgeClip is quitting.', resumeAfter: null } }
          // Re-read after waiting on the shared lock so concurrent gate updates/blocks are never clobbered.
          const freshNow = Date.now()
          const freshFile = readGate()
          const freshNext = nextAllowed(freshFile, request.images, freshNow, limits())
          if (freshNext.at > freshNow) {
            releaseLock()
            continue
          }
          id = randomUUID()
          freshFile.runs.push({ id, startedAt: new Date(freshNow).toISOString(), endedAt: null, images: request.images, videoId: request.videoId, conversationId: null, result: 'running' })
          writeGate(freshFile)
        } catch (error) {
          releaseLock()
          throw error
        }
        active = id
        changed()
        // The queue stays held until finish(), so no other run can start in between.
        return await new Promise<AgyGateAnswer>((grant) => {
          let finished = false
          const ticket: AgyTicket = {
            finish: (outcome) => {
              if (finished) return
              finished = true
              try {
                const saved = readGate()
                const run = saved.runs.find((entry) => entry.id === id)
                if (run) {
                  run.endedAt = new Date().toISOString()
                  run.result = outcome.result
                  run.conversationId = outcome.conversationId ?? null
                  if (typeof outcome.images === 'number') run.images = outcome.images
                }
                if (outcome.result === 'limit') {
                  // No reset time given: wait an hour rather than retrying at once.
                  saved.blockedUntil = outcome.blockedUntil ?? new Date(Date.now() + HOUR_MS).toISOString()
                  saved.blockedGuessed = !outcome.blockedUntil
                }
                writeGate(saved)
              } catch (error) {
                logger.warn('longform.agy_gate.save_failed', { message: error instanceof Error ? error.message : 'unknown' })
              } finally {
                // Whatever happened to the record, the next run must not wait forever.
                active = null
                changed()
                releaseLock()
                release()
              }
            },
            cancel: () => {
              if (finished) return
              finished = true
              try {
                const saved = readGate()
                saved.runs = saved.runs.filter((entry) => entry.id !== id)
                writeGate(saved)
              } catch (error) {
                logger.warn('longform.agy_gate.save_failed', { message: error instanceof Error ? error.message : 'unknown' })
              } finally {
                active = null
                changed()
                releaseLock()
                release()
              }
            }
          }
          grant({ ok: true, ticket })
        })
      }
      if (next.at - now > request.maxWaitMs) {
        return { ok: false, reason: `Waiting for ${next.reason ?? 'the agy pacing rules'}.`, resumeAfter: new Date(next.at).toISOString() }
      }
      changed()
      if (!(await sleep(next.at - now + 250, request.signal))) return { ok: false, reason: 'Stopped before the agy run started.', resumeAfter: null }
    }
  })
  // The next caller waits until this run's ticket is finished (or it was refused).
  queue = turn.then((answer) => (answer.ok ? new Promise<void>((resolve) => { release = resolve }) : undefined)).catch(() => undefined)
  const signal = request.signal
  if (!signal) return turn
  // Stop answers at once, even while this run waits behind another one in the queue.
  return new Promise<AgyGateAnswer>((resolve, reject) => {
    let settled = false
    const stopped = (): void => {
      if (settled) return
      settled = true
      resolve({ ok: false, reason: 'Stopped before the agy run started.', resumeAfter: null })
    }
    if (signal.aborted) stopped()
    else signal.addEventListener('abort', stopped, { once: true })
    void turn.then((answer) => {
      signal.removeEventListener('abort', stopped)
      if (!settled) {
        settled = true
        resolve(answer)
        return
      }
      // The caller stopped while waiting: a ticket granted now would hold the gate for nobody.
      if (answer.ok) answer.ticket.cancel()
    }, (error: unknown) => {
      // The pacing record couldn't be read or saved: the caller hears why instead of waiting forever (BUG-087).
      signal.removeEventListener('abort', stopped)
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

