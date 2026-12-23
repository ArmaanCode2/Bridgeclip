import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { dialog, type OpenDialogOptions } from 'electron'
import { cliEnvironment } from '../assistant/cli-process'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../pipeline-runner'
import { loadSettings } from '../settings-store'
import { authorizeAudio } from '../security'
import { longformWindow, sendToWindow } from './events'
import { writeJsonAtomic } from './json-file'
import { checkQwen } from './qwen'
import { setVoiceLabBusy, voiceLabBusy } from './qwen-turn'
import { runnerSnapshot } from './runner'
import { loadLongformSettings } from './settings'
import { decode, runFfmpeg, wavSeconds } from './voice/audio'
import { clipAdvice, clipLevels, clipProblems, pauseNear } from './voice/clip-health'
import { lastError, readCheckAnswer, runPython, type PythonResult } from './voice/python'
import { modelFolder } from './voice/task'
import { checkedTitle, clearVoiceScratch, createVoice, voicesRoot } from './voices'
import {
  VOICE_LIMITS, type SavedVoice, type VoiceLabDraft, type VoiceLabState, type VoiceLabStep
} from '../../shared/longform-voices'

/**
 * The voice lab (docs/LONGFORM_PLAN.md § 12): designs a voice from a description, or copies one
 * from the user's own file, and lets the Base model say a test sentence before the voice is saved.
 * One voice is made at a time, in `<storage>/voices/.draft/`. It runs speak.py and voice_tools.py
 * the same way the Voice phase does, and takes turns with it for Qwen (qwen-turn.ts).
 */

const SEED = 7
const MAX_SEED = 2 ** 31 - 1
/** The longest stretch of a picked file decoded for playback and cutting. */
const MAX_SOURCE_SECONDS = 20 * 60
const MAX_SOURCE_BYTES = 4 * 1024 * 1024 * 1024
const CUT_LUFS = -20
/** A cut moves this far at most to end, or start, in a pause of the voice. */
const PAUSE_REACH = 1.2
/** Silence after a copied clip: the clean designed clips end in it, and the narrator copies the end. */
const CLIP_TAIL = 0.25
const MATCH_PASS = 0.92
const FILE_EXTENSIONS = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'webm', 'wma', 'mp4', 'mov', 'mkv']
const LOW_MEMORY = /not enough memory|DefaultCPUAllocator|MemoryError|out of memory/i
const BUSY = 'The voice lab is already working. Wait for it to finish, or stop it.'

class Stopped extends Error {}

/** The draft as main keeps it: the page's view plus the real paths. */
interface Draft extends VoiceLabDraft {
  folder: string
  sourceWav: string | null
  clipWav: string | null
  testWav: string | null
  /** The voice from before another recording was opened: kept until this one has a clip (BUG-240). */
  previous: Draft | null
}

let draft: Draft | null = null
let busy: VoiceLabState['busy'] = null
let error: string | null = null
let controller: AbortController | null = null
let takesTurn = false
/** A save is copying the draft into the list; nothing may replace or discard the draft meanwhile. */
let saving = false
/** Numbers each made file, so a new clip never reuses the name of one the page may still be playing. */
let fileCount = 0

function publicDraft(value: Draft | null): VoiceLabDraft | null {
  if (!value) return null
  const { kind, description, seed, source, cut, clip, text, said, match, heard, test, notes } = value
  return { kind, description, seed, source, cut, clip, text, said, match, heard, test, notes: [...notes] }
}

export function voiceLabState(): VoiceLabState {
  return { busy, draft: publicDraft(draft), error }
}

/** What closing BridgeClip would lose here, in words: the voice being made, or one that is made and not saved (BUG-236). */
export function voiceLabWork(): string | null {
  if (busy || saving) return 'a voice in the Voice Lab'
  return draft?.clip || draft?.previous?.clip ? 'a voice you haven’t saved' : null
}

function changed(): void {
  sendToWindow('longform:voiceLab', voiceLabState())
}

function storageFolder(): string {
  const storage = loadLongformSettings().storageFolder
  if (!storage) throw new Error('Choose a storage folder in Long-form Settings first.')
  return storage
}

/** Clears what an earlier session left behind. Called once, when Long-form's channels are registered. */
export function initVoiceLab(): void {
  try {
    const storage = loadLongformSettings().storageFolder
    if (storage) clearVoiceScratch(storage, false)
  } catch { /* a locked leftover is removed with the next draft */ }
}

function message(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}

// ---- Jobs -----------------------------------------------------------------------------------------------

/**
 * Starts a job in the background and returns at once; the page follows it through `longform:voiceLab`.
 * A job that runs Qwen or Whisper (`turn`) waits for no one: it refuses while a Voice phase runs.
 */
function startJob(step: VoiceLabStep, label: string, turn: boolean, work: (signal: AbortSignal) => Promise<void>): VoiceLabState {
  if (busy || saving) throw new Error(BUSY)
  if (turn) {
    assertQwenFree()
    setVoiceLabBusy(true)
  }
  takesTurn = turn
  busy = { step, label, startedAt: new Date().toISOString() }
  error = null
  const own = new AbortController()
  controller = own
  void work(own.signal).then(
    () => finishJob(null),
    (cause) => finishJob(cause instanceof Stopped || own.signal.aborted ? null : message(cause, 'The voice lab failed.'))
  )
  changed()
  return voiceLabState()
}

/** Qwen is free for the lab: no lab job and no Voice phase running. */
function assertQwenFree(): void {
  if (busy || saving || voiceLabBusy()) throw new Error(BUSY)
  if (runnerSnapshot().running.some((run) => run.slot === 'voice')) {
    throw new Error('A Voice phase is using Qwen right now. Wait for it to finish, or stop it, then try again.')
  }
}

function finishJob(failure: string | null): void {
  busy = null
  controller = null
  error = failure
  if (takesTurn) {
    takesTurn = false
    // Lets a Voice phase that waited for the lab start now.
    setVoiceLabBusy(false)
  }
  changed()
}

function setLabel(label: string): void {
  if (!busy || busy.label === label) return
  busy = { ...busy, label }
  changed()
}

export function stopVoiceLab(): VoiceLabState {
  controller?.abort()
  return voiceLabState()
}

/** A fresh draft folder. The old draft goes with it; a file still held open stays, harmless, since new files get new names. */
function newDraftFolder(): string {
  const storage = storageFolder()
  const root = voicesRoot(storage)
  mkdirSync(root, { recursive: true })
  const folder = join(root, '.draft')
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 3 }) } catch { /* reused below */ }
  mkdirSync(folder, { recursive: true })
  return folder
}

function nextFile(folder: string, stem: string): string {
  fileCount++
  return join(folder, `${stem}-${fileCount}.wav`)
}

/** Best effort: the page may hold an old clip open for a moment, and a leftover goes with the draft. */
function removeQuietly(file: string | null): void {
  if (!file) return
  try { rmSync(file, { force: true }) } catch { /* removed with the draft folder */ }
}

function removeDraftFiles(old: Draft | null): void {
  if (!old) return
  for (const file of [old.sourceWav, old.clipWav, old.testWav]) removeQuietly(file)
  removeDraftFiles(old.previous)
}

/**
 * Makes a new draft in place of the one there is. That one stays until the new one has what `made` asks for:
 * a take that fails, or is stopped, must not cost the voice you had (BUG-240). Its folder is used on, since the
 * page may still be playing one of its files; every made file has a name of its own.
 */
function replaceDraft(next: Omit<Draft, 'folder' | 'clip' | 'clipWav' | 'match' | 'heard' | 'test' | 'testWav' | 'cut' | 'source' | 'sourceWav' | 'notes' | 'previous'>,
  made: (mine: Draft) => boolean, work: (mine: Draft, signal: AbortSignal) => Promise<void>): (signal: AbortSignal) => Promise<void> {
  const before = draft
  const mine: Draft = {
    ...next, source: null, cut: null, clip: null, match: null, heard: null, test: null, notes: [],
    folder: before?.folder ?? newDraftFolder(), sourceWav: null, clipWav: null, testWav: null, previous: null
  }
  draft = mine
  return async (signal) => {
    try {
      await work(mine, signal)
    } finally {
      if (!made(mine)) {
        if (draft === mine) draft = before
      } else if (mine.clip || !before) removeDraftFiles(before)
      else if (before.clip) mine.previous = before
      else {
        // Another recording after one that never became a clip.
        mine.previous = before.previous
        before.previous = null
        removeDraftFiles(before)
      }
    }
  }
}

function playable(file: string, folder: string): string {
  return authorizeAudio(file, folder)
}

// ---- Checks on what the page sends --------------------------------------------------------------------------

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid request')
  return value as Record<string, unknown>
}

/** One line of words: whitespace folded, between `min` and `max` characters. */
function words(value: unknown, max: number, what: string, min = 1): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (text.length < min) throw new Error(`Write ${what}.`)
  if (text.length > max) throw new Error(`Keep ${what} under ${max} characters.`)
  return text
}

// ---- Qwen and Whisper ---------------------------------------------------------------------------------------

function qwenSetup(which: 'design' | 'base'): { python: string; speakScript: string; model: string } {
  const settings = loadLongformSettings()
  const qwen = checkQwen(settings.qwen)
  if (!qwen.ok || !qwen.python) throw new Error(`Qwen3-TTS isn’t ready: ${qwen.detail} Set it up in Long-form Settings → Voice.`)
  const name = which === 'design' ? settings.qwen.designModel : settings.qwen.baseModel
  if (!modelFolder(qwen.dir, name)) {
    throw new Error(which === 'design'
      ? `The VoiceDesign model (${name}) isn’t in ${qwen.dir}, so a voice can’t be designed.`
      : `The Base model (${name}) isn’t in ${qwen.dir}. It reads every paragraph of a video, and the test uses it too.`)
  }
  return { python: qwen.python, speakScript: join(qwen.dir, 'speak.py'), model: name }
}

function environment(folder: string, base: Record<string, string | undefined>): Record<string, string> {
  const temp = join(folder, 'tmp')
  mkdirSync(temp, { recursive: true })
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) if (typeof value === 'string') env[key] = value
  return Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp, PYTHONIOENCODING: 'utf-8', PYTHONPYCACHEPREFIX: join(folder, 'pycache') })
}

/** speak.py with one job file; once more in bfloat16 when float32 runs out of memory, as the Voice phase does. */
async function speak(setup: { python: string; speakScript: string }, folder: string, job: Record<string, unknown>, signal: AbortSignal, what: string): Promise<{ result: PythonResult; lowMemory: boolean }> {
  const jobs = join(folder, 'jobs.json')
  writeJsonAtomic(jobs, job)
  const env = environment(folder, cliEnvironment(process.env.PATH ?? process.env.Path ?? ''))
  let lowMemory = false
  // bfloat16 needs half the memory but runs several times slower on a CPU; the label says so, or it looks stuck.
  const slow = (): string => (lowMemory ? ' in bfloat16 (not enough free memory for float32, so much slower)' : '')
  const onStderr = (line: string): void => {
    if (/^Loading /.test(line)) setLabel(`${what}${slow()}: loading the model`)
    else if (/^\[\d+\/\d+\]/.test(line)) setLabel(`${what}${slow()}: speaking`)
  }
  const run = (extra: string[]): Promise<PythonResult> => runPython({ python: setup.python, args: [setup.speakScript, '--jobs', jobs, ...extra], cwd: folder, env, signal, onStderr })
  let result = await run([])
  if (!result.stopped && result.code !== 0 && LOW_MEMORY.test(result.stderr)) {
    lowMemory = true
    setLabel(`${what}${slow()}`)
    result = await run(['--dtype', 'bfloat16'])
  }
  if (result.stopped) throw new Stopped()
  return { result, lowMemory }
}

/** Whisper's words for a clip, with how well they match `text` (0–1). Null when Whisper isn't set up or failed. */
async function whisper(wav: string, text: string, models: string[], folder: string, signal: AbortSignal): Promise<{ heard: string; match: number } | { failed: string }> {
  const python = resolvePythonPath(getEnginePath(), loadSettings().pythonPath)
  const tools = join(getEnginePath(), 'longform', 'voice_tools.py')
  if (!existsSync(tools)) return { failed: `BridgeClip's voice tools are missing (${tools}).` }
  const textFile = join(folder, 'words.txt')
  writeFileSync(textFile, text, 'utf8')
  const env = environment(folder, runtimeEnvironment())
  let failed = 'Whisper could not run.'
  for (const model of models) {
    const result = await runPython({ python, args: [tools, 'check', wav, textFile, '--model', model, '--language', 'en', '--threads', '0'], cwd: folder, env, signal })
    if (result.stopped) throw new Stopped()
    const line = result.json[0]
    const answer = readCheckAnswer(result.code, line)
    if (answer.kind === 'match' && answer.heard !== null) return { heard: answer.heard.trim(), match: answer.match }
    // Not a Whisper failure, and another model would answer the same (BUG-120).
    if (answer.kind === 'not-comparable') return { failed: 'Whisper could not compare this text with what it heard: the word check reads Latin letters only.' }
    failed = typeof line?.error === 'string' ? line.error : lastError(result.stderr)
  }
  return { failed }
}

function lengthNote(seconds: number): string | null {
  if (seconds >= VOICE_LIMITS.bestLow && seconds <= VOICE_LIMITS.bestHigh) return null
  return `The clip is ${Math.round(seconds * 10) / 10} s. ${VOICE_LIMITS.bestLow}–${Math.floor(VOICE_LIMITS.bestHigh)} s copies best.`
}

// ---- Design --------------------------------------------------------------------------------------------------

export function designVoice(raw: unknown): VoiceLabState {
  const value = record(raw)
  const description = words(value.description, VOICE_LIMITS.description, 'a description of the voice', 10)
  const text = words(value.text, VOICE_LIMITS.text, 'the words the voice should say', 10)
  const seed = typeof value.seed === 'number' && Number.isInteger(value.seed) && value.seed >= 0 && value.seed <= MAX_SEED ? value.seed : SEED
  // Checked before the draft is replaced, so a refusal changes nothing.
  assertQwenFree()
  const setup = qwenSetup('design')
  return startJob('design', 'Designing the voice (about 5 minutes)', true, replaceDraft({ kind: 'designed', description, seed, text, said: text }, (mine) => mine.clip !== null, async (mine, signal) => {
    const { folder } = mine
    const out = nextFile(folder, 'design')
    const { result, lowMemory } = await speak(setup, folder, { model: setup.model, language: 'English', instruct: description, seed, items: [{ text, out }] }, signal, 'Designing the voice')
    if (result.code !== 0 || !existsSync(out)) throw new Error(`VoiceDesign could not make the clip: ${lastError(result.stderr)}`)
    if (lowMemory) mine.notes.push('Qwen ran out of memory in float32, so it used bfloat16. Closing other apps lets it use float32 again.')
    const seconds = wavSeconds(out) ?? 0
    mine.clipWav = out
    mine.clip = { file: playable(out, folder), seconds }
    const note = lengthNote(seconds)
    if (note) mine.notes.push(note)
    changed()
    setLabel('Checking the words with Whisper')
    const heard = await whisper(out, text, ['small.en'], folder, signal)
    if ('failed' in heard) {
      mine.notes.push(`Whisper couldn’t check the words (${heard.failed}). Listen to the clip and fix the words if needed.`)
      return
    }
    mine.match = Math.round(heard.match * 1000) / 1000
    mine.heard = heard.heard
    if (heard.match < MATCH_PASS) mine.notes.push(`Whisper heard ${Math.round(heard.match * 100)}% of the words as written. Fix the words to match the clip, or try another take.`)
  }))
}

// ---- Copy from a file -------------------------------------------------------------------------------------------

/** Picks a file with the native dialog and decodes it for playback. Nothing is read until the user picks. */
export async function openVoiceFile(): Promise<VoiceLabState> {
  if (busy || saving) throw new Error(BUSY)
  storageFolder()
  const options: OpenDialogOptions = {
    title: 'Choose a recording of the voice',
    properties: ['openFile'],
    filters: [{ name: 'Audio or video', extensions: FILE_EXTENSIONS }]
  }
  const window = longformWindow()
  const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || picked.filePaths.length === 0) return voiceLabState()
  const path = picked.filePaths[0]
  let info
  try { info = lstatSync(path) } catch { throw new Error('That file can’t be read.') }
  if (!info.isFile()) throw new Error('That isn’t a file.')
  if (info.size > MAX_SOURCE_BYTES) throw new Error('That file is over 4 GB. Cut the part with the voice out first.')
  if (busy || saving) throw new Error(BUSY)
  return startJob('open', 'Reading the file', false, replaceDraft({ kind: 'copied', description: null, seed: null, text: '', said: null }, (mine) => mine.source !== null, async (mine, signal) => {
    const { folder } = mine
    const probe = await runFfmpeg(['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index:format=duration', '-of', 'json', path], signal, 'ffprobe')
    let parsed: { streams?: unknown[]; format?: { duration?: string } } = {}
    try { parsed = JSON.parse(probe.stdout.toString('utf8')) } catch { /* reported below */ }
    if (!Array.isArray(parsed.streams) || parsed.streams.length === 0) throw new Error('That file has no sound in it.')
    const out = nextFile(folder, 'source')
    await runFfmpeg(['-v', 'error', '-nostdin', '-i', path, '-t', String(MAX_SOURCE_SECONDS), '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-y', out], signal)
    const decoded = wavSeconds(out)
    if (!decoded || decoded < VOICE_LIMITS.minCut) throw new Error(`The sound in that file is shorter than ${VOICE_LIMITS.minCut} seconds.`)
    const total = Number(parsed.format?.duration)
    const seconds = Number.isFinite(total) && total > 0 ? total : decoded
    mine.sourceWav = out
    mine.source = { file: playable(out, folder), name: basename(path).slice(0, 200), seconds: Math.round(seconds * 100) / 100, decodedSeconds: decoded }
    if (seconds > MAX_SOURCE_SECONDS + 1) mine.notes.push(`Only the first ${MAX_SOURCE_SECONDS / 60} minutes of the file can be used.`)
  }))
}

/**
 * The chosen part with both ends in a pause of the voice, when one is near. A clip that stops in the
 * middle of a word came back as a stray sound at the start of every paragraph.
 */
async function endsInPauses(source: string, start: number, end: number, signal: AbortSignal): Promise<{ start: number; end: number }> {
  const from = Math.max(0, start - PAUSE_REACH - 0.5)
  const until = end + PAUSE_REACH + 0.5
  const { stdout } = await runFfmpeg(['-v', 'error', '-nostdin', '-ss', from.toFixed(3), '-t', (until - from).toFixed(3), '-i', source, '-f', 'f32le', '-ac', '1', '-ar', '24000', '-'], signal)
  const samples = new Float32Array(Math.floor(stdout.length / 4))
  for (let i = 0; i < samples.length; i++) samples[i] = stdout.readFloatLE(i * 4)
  const levels = clipLevels(samples, 24000)
  const before = pauseNear(levels, start - from, PAUSE_REACH)
  const after = pauseNear(levels, end - from, PAUSE_REACH)
  // Just inside the pause: a little quiet before the first word, and room for the last one to ring out.
  const first = before ? from + Math.max(before.start, before.end - 0.1) : start
  const last = after ? from + Math.min(after.end, after.start + 0.2) : end
  const length = last - first
  return length >= VOICE_LIMITS.minCut && length <= VOICE_LIMITS.maxCut ? { start: first, end: last } : { start, end }
}

/** Cuts the chosen part, levels it, and has Whisper write down its words. */
export function cutVoiceClip(raw: unknown): VoiceLabState {
  const value = record(raw)
  const start = value.start
  const end = value.end
  if (busy || saving) throw new Error(BUSY)
  const current = draft
  if (!current || current.kind !== 'copied' || !current.source || !current.sourceWav) throw new Error('Choose a file first.')
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)) throw new Error('Invalid start or end')
  if (start < 0 || end > current.source.decodedSeconds + 0.05 || end <= start) throw new Error('The end must come after the start, inside the file.')
  const length = end - start
  if (length < VOICE_LIMITS.minCut || length > VOICE_LIMITS.maxCut) throw new Error(`Choose a part between ${VOICE_LIMITS.minCut} and ${VOICE_LIMITS.maxCut} seconds long.`)
  const source = current.sourceWav
  const folder = current.folder
  return startJob('cut', 'Cutting the part', true, async (signal) => {
    const out = nextFile(folder, 'clip')
    const cut = await endsInPauses(source, start, end, signal)
    const part = cut.end - cut.start
    await runFfmpeg(['-v', 'error', '-nostdin', '-ss', cut.start.toFixed(3), '-t', part.toFixed(3), '-i', source,
      '-af', `loudnorm=I=${CUT_LUFS}:TP=-2:LRA=11,afade=t=out:st=${Math.max(0, part - 0.03).toFixed(3)}:d=0.03,apad=pad_dur=${CLIP_TAIL}`, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-y', out], signal)
    const seconds = wavSeconds(out) ?? part
    const samples = await decode(out, 24000, signal)
    const advice = clipAdvice(clipProblems(samples, 24000))
    const moved = Math.abs(cut.start - start) > 0.05 || Math.abs(cut.end - end) > 0.05
    removeQuietly(current.clipWav)
    removeQuietly(current.testWav)
    removeDraftFiles(current.previous)
    Object.assign(current, {
      previous: null,
      clipWav: out, clip: { file: playable(out, folder), seconds }, cut: { start: Math.round(cut.start * 100) / 100, end: Math.round(cut.end * 100) / 100 },
      text: '', match: null, heard: null, test: null, testWav: null,
      notes: [
        moved ? `Moved the cut to ${cut.start.toFixed(1)}–${cut.end.toFixed(1)} s, where the voice pauses.` : null,
        lengthNote(seconds),
        advice
      ].filter((note): note is string => !!note)
    })
    changed()
    setLabel('Writing down the words with Whisper')
    // The medium model gets names and rare words right more often; the small one is the fallback.
    const heard = await whisper(out, '', ['medium.en', 'small.en'], folder, signal)
    if ('failed' in heard) {
      current.notes.push(`Whisper couldn’t write down the words (${heard.failed}). Type them yourself, exactly as they are said.`)
      return
    }
    current.text = heard.heard
    current.heard = heard.heard
    if (!heard.heard) current.notes.push('Whisper heard no words in this part. Choose a part where the voice speaks.')
  })
}

// ---- Test and save ---------------------------------------------------------------------------------------------

/** The Base model, which reads every paragraph of a video, says a test sentence from the clip and its words. */
export function testVoice(raw: unknown): VoiceLabState {
  const value = record(raw)
  const text = words(value.text, VOICE_LIMITS.text, 'the words in the clip')
  const sentence = words(value.sentence, VOICE_LIMITS.sentence, 'a test sentence', 3)
  if (busy || saving) throw new Error(BUSY)
  const current = draft
  if (!current?.clipWav || !existsSync(current.clipWav)) throw new Error('Make a clip first.')
  const setup = qwenSetup('base')
  const clip = current.clipWav
  const folder = current.folder
  // The words as you corrected them, for whoever comes back to this clip (BUG-241).
  current.text = text
  return startJob('test', 'Saying the test sentence (about 2 minutes)', true, async (signal) => {
    const out = nextFile(folder, 'test')
    const { result, lowMemory } = await speak(setup, folder, { model: setup.model, language: 'English', seed: SEED, ref_audio: clip, ref_text: text, items: [{ text: sentence, out }] }, signal, 'Saying the test sentence')
    if (result.code !== 0 || !existsSync(out)) throw new Error(`The Base model could not say the test sentence: ${lastError(result.stderr)}`)
    if (lowMemory) current.notes.push('Qwen ran out of memory in float32, so the test used bfloat16.')
    removeQuietly(current.testWav)
    current.testWav = out
    current.test = { file: playable(out, folder), sentence, text }
  })
}

export async function saveVoice(raw: unknown): Promise<{ state: VoiceLabState; list: SavedVoice[] }> {
  const value = record(raw)
  if (busy || saving) throw new Error('Wait for the voice lab to finish, then save.')
  const current = draft
  if (!current?.clipWav || !existsSync(current.clipWav)) throw new Error('Make a clip first.')
  const title = checkedTitle(value.title)
  const text = words(value.text, VOICE_LIMITS.text, 'the words in the clip')
  if (current.kind === 'copied' && value.permission !== true) throw new Error('Tick the box to confirm this is your voice, or that you have permission to use it.')
  // The test is kept only when it was made from these exact words.
  const preview = current.test && current.testWav && current.test.text === text && existsSync(current.testWav)
    ? { file: current.testWav, text: current.test.sentence }
    : null
  saving = true
  try {
    const { list } = await createVoice({
      title, kind: current.kind, clip: current.clipWav, text, description: current.description, seed: current.seed,
      sourceName: current.source?.name ?? null, preview
    })
    discardDraft()
    return { state: voiceLabState(), list }
  } finally {
    saving = false
  }
}

function discardDraft(): void {
  const folder = draft?.folder
  draft = null
  error = null
  // A file still open in the page stays until the next draft or the next start clears the folder.
  if (folder) {
    try { rmSync(folder, { recursive: true, force: true, maxRetries: 3 }) } catch { /* cleared later */ }
  }
  changed()
}

export function discardVoiceDraft(): VoiceLabState {
  if (busy || saving) throw new Error('Stop the voice lab first.')
  // Start over on a recording without a clip: the voice from before is still there.
  if (draft?.previous) {
    const { previous } = draft
    draft.previous = null
    removeDraftFiles(draft)
    draft = previous
    error = null
    changed()
    return voiceLabState()
  }
  discardDraft()
  return voiceLabState()
}
