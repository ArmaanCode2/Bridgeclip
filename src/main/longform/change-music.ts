import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { open, rename } from 'fs/promises'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative } from 'path'
import { randomUUID } from 'crypto'
import { flushFileAsync, writeFlushed } from '../durable-file'
import { errorSummary, logger } from '../logger'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../pipeline-runner'
import { authorizeAudio, isWithinDirectory } from '../security'
import { loadSettings } from '../settings-store'
import { resolveBinary } from '../tools'
import type { MusicChanged, MusicChoice, MusicLevel, MusicPreview, MusicTrack, VideoMusicView } from '../../shared/longform-look'
import { sendToWindow } from './events'
import { readJson, readPlainText } from './json-file'
import { finishedSwaps as finished, MUSIC_HALF_DONE, musicHalfDone, musicJobs as running, swapPath } from './music-swap'
import { voiceChanging, whileVoiceChanges } from './qwen-turn'
import { isVideoBusy, phaseRuns } from './runner'
import { soundLibraryView } from './sound-library'
import { reviewForNewMusic } from './phases'
import { findVideo, loadRegistry, tryReadProject, updateProject, videoPhases, type VideoEntry } from './videos'
import { lastError, runPython } from './voice/python'

/**
 * Other music for a video, picked by the person. A finished video keeps its picture: the voice and
 * effects the Review task kept (`.work/review/voice.wav`, `sfx.wav`) are mixed with the new track by the
 * engine's change_music.py and put on the same video stream, so no AI runs and nothing is rendered.
 *
 * Three cases (`mode`): `remix` is that; `plan` is a video Review has not finished yet, where only the
 * plan (audio/cues.json) changes; `review` is a finished video whose voice track can't be reused, where
 * the plan changes and Review becomes out of date.
 *
 * The plan, the credits, the YouTube description and the video change together or not at all: the video
 * is the last file replaced, and until then every text file can still be put back.
 */

const LEVELS: Record<MusicLevel, number> = { quieter: -5, normal: 0, louder: 4 }
const DEFAULT_UNDER = -26
const DEFAULT_GAPS = -20
const SAMPLES_PER_FRAME = 1600
const MAX_FRAMES = 30 * 60 * 60 * 3
const TEXT_MAX = 4 * 1024 * 1024
const BACK = 'back'
const PREVIEW_ID = /^[0-9a-f-]{36}$/
const VIDEO_BUSY = 'A phase of this video is running, queued or waiting for a reset. Wait for it to finish, or stop it, then change the music.'

const CHANGING = 'This video is being changed. Try again in a moment.'

type Raw = Record<string, unknown>

interface Facts { fileLufs: number; gainDbUnderVoice: number; gainDbGaps: number; looped: boolean; bed: string | null; startS: number }

interface Prepared {
  videoId: string
  key: string
  folder: string
  facts: Facts | null
  lufs: number | null
  /** Fingerprints of the voice and effects it was made from. */
  kept: Raw
}

/** Mixes that are ready to use, by preview id. */
const prepared = new Map<string, Prepared>()
/** Videos being mixed only to listen. */
const previewing = new Set<string>()
/** Finished videos whose kept voice turned out not to be the one in them, as `<video id>:<final.mp4's time>`. */
const otherVoice = new Set<string>()

const record = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {})
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const str = (value: unknown): string => (typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').trim().slice(0, 500) : '')

// ---- Files ---------------------------------------------------------------------------------------------

const cuesPath = (folder: string): string => join(folder, 'audio', 'cues.json')
const creditsPath = (folder: string): string => join(folder, 'audio', 'credits.json')
const descriptionPath = (folder: string): string => join(folder, 'upload', 'description.md')
const finalPath = (folder: string): string => join(folder, 'renders', 'final.mp4')
/** Which sound the finished video has and which kept tracks went into it: written by Review's own script and after each change. */
const keptPath = (folder: string): string => join(folder, '.work', 'review', 'kept.json')

function plainFile(path: string, within: string): { size: number; time: number } | null {
  try {
    const info = lstatSync(path)
    return info.isFile() && isWithinDirectory(path, within) ? { size: info.size, time: info.mtimeMs } : null
  } catch {
    return null
  }
}

/** A real folder inside the video's folder, made when missing: a link could send the files anywhere. */
function realFolder(video: VideoEntry, ...parts: string[]): string {
  let path = video.folder
  for (const part of parts) {
    path = join(path, part)
    mkdirSync(path, { recursive: true })
    if (!lstatSync(path).isDirectory() || !isWithinDirectory(path, video.folder)) throw new Error(`The video’s ${parts.join('/')} folder is a link or reaches outside the video, so nothing was changed.`)
  }
  return path
}

/** Replaces `target`. On Windows a player that has the file open blocks this for a moment, so it tries for a while. */
async function moveOver(source: string, target: string, what = 'One of the video’s text files'): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw error
      if (attempt >= 11) throw new Error(`${what} is open in another program, so the music was not changed. Close it and try again.`)
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}

/** The file's text, or null when there is none. One that is there but can't be read stops the change: it could not be put back. */
function textOrNone(path: string, within: string): string | null {
  const text = readPlainText(path, TEXT_MAX, within)
  if (text !== null) return text
  try { lstatSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null }
  throw new Error(`${basename(path)} of this video can’t be read, so nothing was changed.`)
}

async function writeText(path: string, text: string | null): Promise<void> {
  if (text === null) { rmSync(path, { force: true }); return }
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFlushed(temp, text)
    await moveOver(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

// ---- The video as it is ----------------------------------------------------------------------------------

/** The video's length in sound samples: the chapters are rendered at 30 frames a second, 48 kHz. */
function samplesOf(folder: string): number | null {
  const chapters = record(readJson(join(folder, 'video', 'chapters.json'), TEXT_MAX, folder)).chapters
  if (!Array.isArray(chapters) || !chapters.length) return null
  let frames = 0
  for (const chapter of chapters) {
    const count = num(record(chapter).frames)
    if (count === null || !Number.isInteger(count) || count <= 0) return null
    frames += count
  }
  return frames <= MAX_FRAMES ? frames * SAMPLES_PER_FRAME : null
}

/** The voice and effects Review kept, when they are as long as the video (float stereo WAVs: 8 bytes a sample). */
function keptTracks(folder: string, samples: number): { voice: string; effects: string } | null {
  const files = { voice: join(folder, '.work', 'review', 'voice.wav'), effects: join(folder, '.work', 'review', 'sfx.wav') }
  for (const file of Object.values(files)) {
    const info = plainFile(file, folder)
    if (!info || info.size < samples * 8 || info.size > samples * 8 + 64 * 1024) return null
  }
  return files
}

/** What may be the music heard in the video now, for the engine's listening check: Review's own music track and the plan's. */
function oldMusic(folder: string, state: State): Raw[] {
  const kept = join(folder, '.work', 'review', 'music.wav')
  const info = plainFile(kept, folder)
  const music = record(state.cues.music)
  const planned = str(music.file) ? join(folder, ...str(music.file).split(/[\\/]/)) : null
  return [
    ...(info && info.size >= state.samples * 8 ? [{ file: kept, startS: 0, offsetS: 0 }] : []),
    ...(planned && plainFile(planned, folder) ? [{ file: planned, startS: Math.max(0, num(music.start) ?? 0), offsetS: Math.max(0, num(music.fileOffset) ?? 0) }] : [])
  ]
}

interface State {
  mode: VideoMusicView['mode']
  reason: string | null
  blocked: string | null
  samples: number
  tracks: { voice: string; effects: string } | null
  cues: Raw
}

function stateOf(video: VideoEntry): State {
  const { folder } = video
  const project = tryReadProject(folder)
  const samples = samplesOf(folder)
  const raw = readJson(cuesPath(folder), TEXT_MAX, folder)
  const cues = record(raw)
  const state: State = { mode: 'plan', reason: null, blocked: null, samples: samples ?? 0, tracks: null, cues }
  if (!project) return { ...state, blocked: 'This video’s details can’t be read, so its music can’t be changed.' }
  if (!raw || !Object.keys(cues).length) return { ...state, blocked: 'The Sound phase hasn’t planned this video’s sound yet. Run it first; then you can change the music it picked.' }
  if (samples === null) return { ...state, blocked: 'The chapters have no lengths yet, so music can’t be fitted.' }
  const review = project.phases.review
  const final = plainFile(finalPath(folder), folder)
  if (!final || review?.status !== 'done') return state
  if (review.outOfDate) return { ...state, reason: 'Review has to run again anyway, and will use the music you pick.' }
  if (otherVoice.has(`${video.id}:${final.time}`)) return { ...state, mode: 'review', reason: 'The voice track Review kept isn’t the one in the finished video, so Review has to put the video together again.' }
  const tracks = keptTracks(folder, samples)
  if (!tracks) return { ...state, mode: 'review', reason: 'Review didn’t keep this video’s voice track by itself, so Review has to put the video together again.' }
  return { ...state, mode: 'remix', tracks }
}

const stem = (file: string): string => basename(file, extname(file)).toLowerCase()

/** Freesound's number for a sound, from its page's address or its file's name. */
const soundNumber = (text: string): string | null => /freesound\.org\/(?:.*\/)?(\d{3,})\/?$/.exec(text)?.[1] ?? /^(?:fs-)?(\d{4,})(?=[-_.]|$)/i.exec(text)?.[1] ?? null

/** The library track the video uses now: the one recorded with the person's pick, else the same file, else the same Freesound sound. */
function currentTrack(folder: string, cues: Raw, tracks: MusicTrack[]): string | null {
  const music = record(cues.music)
  const picked = str(music.libraryTrack)
  const file = str(music.file)
  if (!file) return null
  const same = tracks.find((track) => track.name === picked) ?? tracks.find((track) => stem(track.name) === stem(file))
  if (same) return same.name
  const number = soundNumber(musicCredits(readJson(creditsPath(folder), TEXT_MAX, folder))[0]?.source ?? '') ?? soundNumber(basename(file))
  return (number && tracks.find((track) => soundNumber(track.source) === number || soundNumber(track.name) === number)?.name) || null
}

function levelOf(cues: Raw): MusicLevel {
  const level = record(cues.music).userLevel
  return level === 'quieter' || level === 'louder' ? level : 'normal'
}

interface Back { title: string | null; at: string; finalTime: number; description: string | null }

function readBack(folder: string): Back | null {
  const home = join(folder, '.work', 'music', BACK)
  const info = record(readJson(join(home, 'info.json'), 64 * 1024, folder))
  const final = plainFile(finalPath(folder), folder)
  const finalTime = num(info.finalTime)
  // Review or a chapter made the video again since: the kept sound belongs to the old one.
  if (!final || finalTime === null || Math.abs(final.time - finalTime) > 1 || !plainFile(join(home, 'sound.m4a'), folder) || !plainFile(join(home, 'cues.json'), folder)) return null
  return { title: str(info.title) || null, at: str(info.at), finalTime, description: typeof info.description === 'string' ? info.description : null }
}

/** The way back from the last change is complete and belongs to the video as it is, but wasn't moved into its place. */
function backWaits(folder: string): boolean {
  const next = join(folder, '.work', 'music', `${BACK}-next`)
  const final = plainFile(finalPath(folder), folder)
  const finalTime = num(record(readJson(join(next, 'info.json'), TEXT_MAX, folder)).finalTime)
  return !!final && finalTime !== null && Math.abs(final.time - finalTime) <= 1 && !!plainFile(join(next, 'sound.m4a'), folder) && !!plainFile(join(next, 'cues.json'), folder)
}

/** Another program held it, or BridgeClip closed at that moment: it is moved in now. */
async function settleIfFree(video: VideoEntry): Promise<void> {
  if (backWaits(video.folder) && !voiceChanging(`video:${video.id}`)) await locked(video, () => settleBack(video.folder, realFolder(video, '.work', 'music')))
}

async function recoverIfFree(video: VideoEntry): Promise<void> {
  // Its queued phases wait for this (pump), so only one that runs is in the way.
  if (existsSync(swapPath(video.folder)) && !retries.has(video.folder) && !phaseRuns(video.id) && !voiceChanging(`video:${video.id}`)) await locked(video, () => recover(video))
}

/** For the page: a change that was cut short is put right first. */
export async function openVideoMusic(id: unknown): Promise<VideoMusicView> {
  const video = findVideo(id)
  await recoverIfFree(video)
  await settleIfFree(video).catch((error) => logger.warn('longform.music.no_way_back', errorSummary(error)))
  return videoMusicView(id)
}

export function videoMusicView(id: unknown): VideoMusicView {
  const video = findVideo(id)
  const state = stateOf(video)
  const library = soundLibraryView()
  const back = state.mode === 'remix' ? readBack(video.folder) : null
  return {
    mode: state.mode,
    reason: state.reason,
    blocked: state.blocked ?? (isVideoBusy(video.id) ? VIDEO_BUSY : voiceChanging(`video:${video.id}`) ? CHANGING : musicHalfDone(video.folder) ? MUSIC_HALF_DONE : null),
    current: currentTrack(video.folder, state.cues, library.music),
    level: levelOf(state.cues),
    hasMusic: Object.keys(record(state.cues.music)).length > 0,
    back: back ? { title: back.title, at: back.at } : null,
    heard: [...prepared].find(([, mix]) => mix.videoId === video.id && existsSync(join(mix.folder, 'master.wav')))?.[0] ?? null,
    tracks: library.music
  }
}

// ---- The engine --------------------------------------------------------------------------------------------

function checkedChoice(raw: unknown): MusicChoice {
  const value = record(raw)
  const level = value.level as MusicLevel
  if (!(typeof level === 'string' && Object.hasOwn(LEVELS, level))) throw new Error('Choose how loud the music should be.')
  if (value.track === null) return { track: null, level }
  if (typeof value.track !== 'string' || !value.track || value.track.length > 200) throw new Error('Choose a track from your music library.')
  return { track: value.track, level }
}

/** The person's track, by its name in the library only: a path never comes from the page. */
function libraryTrack(name: string): MusicTrack & { file: string } {
  const track = soundLibraryView().music.find((entry) => entry.name === name)
  if (!track) throw new Error('That track is no longer in your music library.')
  if (!track.file) throw new Error('That track’s file is missing from the music library.')
  return track as MusicTrack & { file: string }
}

async function engine(video: VideoEntry, command: 'mix' | 'track' | 'export', job: Raw, folder: string): Promise<Raw> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(runtimeEnvironment())) if (typeof value === 'string') env[key] = value
  // The script starts ffmpeg and ffprobe by name, so BridgeClip's own copies go first on PATH.
  const ffmpeg = resolveBinary('ffmpeg')
  if (isAbsolute(ffmpeg)) env.PATH = `${dirname(ffmpeg)}${env.PATH ? `${delimiter}${env.PATH}` : ''}`
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONDONTWRITEBYTECODE = '1'
  const python = resolvePythonPath(getEnginePath(), loadSettings().pythonPath)
  const file = join(folder, `${command}.json`)
  writeFileSync(file, JSON.stringify(job), 'utf8')

  const mine = new AbortController()
  running.get(video.id)?.abort()
  running.set(video.id, mine)
  try {
    const result = await runPython({
      python, args: [join(getEnginePath(), 'longform', 'change_music.py'), command, file], cwd: folder, env, signal: mine.signal,
      onJson: (line) => { if (typeof line.step === 'string') sendToWindow('longform:musicStep', { videoId: video.id, step: line.step.slice(0, 100) }) }
    })
    if (result.stopped) throw new Error('Stopped. Nothing was changed.')
    const last = result.json[result.json.length - 1]
    if (last?.ok === true) return last
    if (last?.code === 'voice') {
      const final = plainFile(finalPath(video.folder), video.folder)
      if (final) otherVoice.add(`${video.id}:${final.time}`)
      throw new Error('The voice track Review kept isn’t the one in the finished video, so BridgeClip can’t swap the music by itself. You can still pick a track: Review will put it in when it runs again.')
    }
    throw new Error(typeof last?.error === 'string' ? last.error.slice(0, 500) : `The music could not be mixed: ${lastError(result.stderr)}`)
  } finally {
    if (running.get(video.id) === mine) running.delete(video.id)
  }
}

export function stopMusic(id: unknown): void {
  running.get(findVideo(id).id)?.abort()
}

/** The page is left: a mix nobody will hear stops, and one that was heard goes (0.5 GB for 30 minutes). A change being saved goes on. */
export function leaveMusic(id: unknown): void {
  const video = findVideo(id)
  if (previewing.has(video.id)) running.get(video.id)?.abort()
  else if (!voiceChanging(`video:${video.id}`)) tidy(video)
}

/** Mixes left behind, and only those. */
function tidy(video: VideoEntry): void {
  const home = join(video.folder, '.work', 'music')
  try {
    if (lstatSync(home).isDirectory() && isWithinDirectory(home, video.folder)) clearPreviews(video, home)
  } catch { /* this video never had its music changed */ }
}

/** At start-up: a change BridgeClip was closed in the middle of is put right, and its scratch files go. */
export async function tidyVideoMusic(): Promise<void> {
  let videos: VideoEntry[]
  try { videos = loadRegistry() } catch { return }
  for (const video of videos) {
    try {
      await recoverIfFree(video)
      await settleIfFree(video)
      if (!voiceChanging(`video:${video.id}`)) tidy(video)
    } catch (error) {
      logger.warn('longform.music.tidy_failed', errorSummary(error))
    }
  }
}

/** The plan's music: where, how loud, with which gaps. "No music" keeps it aside, so a track picked later fits as well. */
const planOf = (cues: Raw): Raw => (Object.keys(record(cues.music)).length ? record(cues.music) : record(cues.musicBefore))

/** The levels the plan gives the music, before the person's quieter or louder. */
function plannedLevels(cues: Raw): { under: number; gaps: number } {
  const music = planOf(cues)
  const planned = record(music.planned)
  return {
    under: num(planned.underVoiceLufs) ?? num(music.underVoiceLufs) ?? DEFAULT_UNDER,
    gaps: num(planned.gapsLufs) ?? num(music.gapsLufs) ?? DEFAULT_GAPS
  }
}

const spans = (...lists: unknown[]): { from: number; to: number }[] => lists.flatMap((list) => (Array.isArray(list) ? list : [])).slice(0, 2000).flatMap((item) => {
  const from = num(record(item).from)
  const to = num(record(item).to)
  return from !== null && to !== null && to > from ? [{ from, to }] : []
})

function musicJob(cues: Raw, choice: MusicChoice, track: MusicTrack & { file: string }): Raw {
  const music = planOf(cues)
  const { under, gaps } = plannedLevels(cues)
  const shift = LEVELS[choice.level]
  const seconds = (value: unknown, fallback: number, max: number): number => Math.min(max, Math.max(0, num(value) ?? fallback))
  return {
    file: track.file,
    startS: seconds(music.start, 0, 3600 * 3),
    offsetS: 0,
    isLoop: /\bloop/i.test(`${track.name.replace(/[-_]+/g, ' ')} ${track.title} ${track.mood.join(' ')}`),
    underVoiceLufs: under + shift,
    gapsLufs: gaps + shift,
    fadeInS: seconds(music.fadeInS, 1, 10),
    fadeOutS: seconds(music.fadeOutS, 2, 10),
    gapFadeS: Math.max(0.05, seconds(music.gapFadeS, 0.3, 5)),
    gapSpans: spans(music.speechGaps, music.chapterGaps),
    dipSpans: spans(music.dips)
  }
}

/** What a mix was made from: a preview is only used while all of it is still the same. */
function choiceKey(video: VideoEntry, state: State, choice: MusicChoice, track: { file: string } | null): string {
  const stamp = (path: string): unknown => { try { const info = statSync(path); return [info.size, info.mtimeMs] } catch { return null } }
  return JSON.stringify([state.mode, choice.track, choice.level, state.samples, planOf(state.cues), state.cues.music ?? null, ...[finalPath(video.folder), state.tracks?.voice, state.tracks?.effects, track?.file].map((path) => (path ? stamp(path) : null))])
}

/** Old mixes of this video leave; the way back stays, also one that waits to be moved in. */
function clearPreviews(video: VideoEntry, home: string): void {
  for (const [id, entry] of prepared) if (entry.videoId === video.id) prepared.delete(id)
  const waits = backWaits(video.folder)
  for (const name of readdirSync(home)) {
    if (!PREVIEW_ID.test(name) && (name !== `${BACK}-next` || waits)) continue
    try { rmSync(join(home, name), { recursive: true, force: true }) } catch { /* still open in the player: the next one removes it */ }
  }
}

/** Mixes (or, for an unfinished video, only measures) the choice into its own folder. Changes nothing in the video. */
async function prepare(video: VideoEntry, state: State, choice: MusicChoice): Promise<{ id: string; entry: Prepared }> {
  const track = choice.track === null ? null : libraryTrack(choice.track)
  const key = choiceKey(video, state, choice, track)
  const home = realFolder(video, '.work', 'music')
  clearPreviews(video, home)
  const id = randomUUID()
  const folder = realFolder(video, '.work', 'music', id)
  const job: Raw = { work: folder, samples: state.samples, music: track ? musicJob(state.cues, choice, track) : null, bed: join(folder, 'bed.flac') }
  let result: Raw = {}
  try {
    if (state.mode === 'remix' && state.tracks) {
      result = await engine(video, 'mix', { ...job, ...state.tracks, kept: keptPath(video.folder), oldMusic: oldMusic(video.folder, state), video: finalPath(video.folder), master: join(folder, 'master.wav'), preview: join(folder, 'preview.m4a') }, folder)
    } else if (track) result = await engine(video, 'track', job, folder)
  } catch (error) {
    try { rmSync(folder, { recursive: true, force: true }) } catch { /* the next mix removes it */ }
    throw error
  }
  const facts = track ? record(result.music) as unknown as Facts : null
  if (facts && ![facts.fileLufs, facts.gainDbUnderVoice, facts.gainDbGaps, facts.startS].every((value) => num(value) !== null)) throw new Error('The music could not be measured.')
  const entry: Prepared = { videoId: video.id, key, folder, facts, lufs: num(result.lufs), kept: record(result.kept) }
  prepared.set(id, entry)
  return { id, entry }
}

function assertCanChange(video: VideoEntry, state: State): void {
  if (state.blocked) throw new Error(state.blocked)
  if (isVideoBusy(video.id)) throw new Error(VIDEO_BUSY)
}

/** The whole video's sound with the new music, to listen to before anything changes. */
export async function previewMusic(id: unknown, raw: unknown): Promise<MusicPreview> {
  const video = findVideo(id)
  const choice = checkedChoice(raw)
  const state = stateOf(video)
  assertCanChange(video, state)
  if (state.mode !== 'remix') throw new Error('This video has no finished sound to preview with yet.')
  // Locked, so no phase writes the files it reads.
  previewing.add(video.id)
  const made = await locked(video, () => prepare(video, state, choice)).finally(() => previewing.delete(video.id))
  return { id: made.id, file: authorizeAudio(join(made.entry.folder, 'preview.m4a'), video.folder), choice }
}

// ---- The plan, the credits and the description ----------------------------------------------------------------

/** Two files of the same size, compared piece by piece: a looped track can be hundreds of megabytes. */
async function sameBytes(one: string, other: string): Promise<boolean> {
  const [a, b] = await Promise.all([open(one), open(other)])
  try {
    const left = Buffer.alloc(1024 * 1024)
    const right = Buffer.alloc(left.length)
    for (;;) {
      const [x, y] = await Promise.all([a.read(left), b.read(right)])
      if (x.bytesRead !== y.bytesRead || !left.subarray(0, x.bytesRead).equals(right.subarray(0, y.bytesRead))) return false
      if (x.bytesRead === 0) return true
    }
  } finally {
    await Promise.all([a.close(), b.close()])
  }
}

/** A track's file in the video: letters, digits, dots and dashes, not the name of a link or of a different file already there. */
async function videoFileName(folder: string, name: string, extension: string, source: string): Promise<string> {
  const base = basename(name, extname(name)).normalize('NFKD').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'music'
  for (let n = 1; ; n++) {
    const file = `${base}${n > 1 ? `-${n}` : ''}${extension}`
    const there = join(folder, file)
    let info: ReturnType<typeof lstatSync>
    try { info = lstatSync(there) } catch { return file }
    if (info.isFile() && info.size === statSync(source).size && await sameBytes(there, source)) return file
  }
}

function newCues(cues: Raw, choice: MusicChoice, track: MusicTrack | null, file: string | null, facts: Facts | null, samples: number): Raw {
  if (!track || !facts || !file) return { ...cues, music: null, musicPickedBy: 'user', musicBefore: planOf(cues) }
  const { musicBefore: _before, ...others } = cues
  void _before
  // What the old track's plan said about that track only.
  const kept = Object.fromEntries(Object.entries(planOf(cues)).filter(([name]) => !['fileLufsBasis', 'why', 'fadeInWhy', 'notes', 'id', 'title'].includes(name)))
  const { under, gaps } = plannedLevels(cues)
  const shift = LEVELS[choice.level]
  return {
    ...others,
    musicPickedBy: 'user',
    music: {
      fadeInS: 1, fadeOutS: 2, fadeOutEndsAt: samples / 48000, dips: [], chapterGaps: [],
      ...kept,
      file, fileOffset: 0, start: facts.startS,
      fileLufs: facts.fileLufs, underVoiceLufs: under + shift, gapsLufs: gaps + shift,
      gainDbUnderVoice: facts.gainDbUnderVoice, gainDbGaps: facts.gainDbGaps,
      planned: { underVoiceLufs: under, gapsLufs: gaps }, userLevel: choice.level,
      pickedBy: 'user', libraryTrack: track.name,
      notes: `Picked by the user in BridgeClip on ${new Date().toISOString().slice(0, 10)}. Keep this track when Sound runs again.${facts.looped ? ' The file is the track repeated to the length of the video.' : ''}`
    }
  }
}

function newCredits(raw: unknown, track: MusicTrack | null, file: string | null, looped: boolean): unknown {
  const list = Array.isArray(raw) ? raw : Array.isArray(record(raw).files) ? record(raw).files as unknown[] : []
  const others = list.filter((item) => record(item).kind !== 'music')
  const next = track && file
    ? [...others, { kind: 'music', id: stem(track.name), file, title: track.title, author: track.author, source: track.source, license: track.license, edit: looped ? 'repeated to the length of the video, with fades' : 'fades, level set in the mix' }]
    : others
  return Array.isArray(raw) || !Object.keys(record(raw)).length ? next : { ...record(raw), files: next }
}

type Credit = Pick<MusicTrack, 'title' | 'author' | 'source'>

/**
 * The credit of a track the video uses already, at another level: the video's own details stay, and the library
 * only fills what they leave open (BUG-216). A library entry added by hand often has no author or link.
 */
export function keptCredit<T extends MusicTrack>(track: T, credits: Raw[]): T {
  const own = credits.find((credit) => soundNumber(str(credit.source)) !== null && soundNumber(str(credit.source)) === (soundNumber(track.source) ?? soundNumber(track.name))) ?? credits[0]
  if (!own) return track
  // "unknown" is what the library writes for a licence nobody filled in.
  const license = str(own.license).toLowerCase() === 'unknown' ? '' : str(own.license)
  return { ...track, title: str(own.title) || track.title, author: str(own.author) || track.author, source: str(own.source) || track.source, license: license || track.license }
}

const creditLine = (track: Credit): string => `Music: "${track.title}"${track.author ? ` by ${track.author}` : ''}${track.source ? `: ${track.source}` : ''}`

/** What a text says when it names a track: its title, its number on Freesound, its address. */
const marksOf = (tracks: { title: string; source: string }[]): string[] =>
  tracks.flatMap(({ title, source }) => [title.toLowerCase(), /\/(\d{3,})\/?$/.exec(source)?.[1] ?? '', source.toLowerCase()]).filter((mark) => mark.length >= 3)

const replacedPath = (folder: string): string => join(folder, '.work', 'music', 'replaced.json')

/** The music the video had before each change, the newest first. A video changed by an older BridgeClip has only the last. */
function replacedTracks(folder: string): Raw[] {
  const kept = [`${BACK}-next`, BACK].map((name) => join(folder, '.work', 'music', name, 'credits.json')).find((path) => plainFile(path, folder))
  return [...(kept ? musicEntries(readJson(kept, TEXT_MAX, folder)) : []), ...musicEntries(readJson(replacedPath(folder), TEXT_MAX, folder))]
}

/** Keeps the name of the music that is about to go: the description can still say it after several changes (BUG-266). */
function noteReplaced(folder: string): void {
  const seen = new Set<string>()
  const list = [...musicEntries(readJson(creditsPath(folder), TEXT_MAX, folder)), ...replacedTracks(folder)]
    .filter((item) => { const key = `${str(item.title)}|${str(item.source)}`; return !seen.has(key) && seen.add(key) })
  try { writeFileSync(replacedPath(folder), json(list.slice(0, 30))) } catch (error) { logger.warn('longform.music.not_noted', errorSummary(error)) }
}

/** Whether a text names a track. A title can be an ordinary word, so it counts only in a line that also speaks of music or of who made it. */
const namesTrack = (text: string, { title, author, source }: Credit): boolean => text.toLowerCase().split('\n').some((line) => {
  // A source can also be a word ("Pixabay"), which names no track.
  const strong = /^https?:\/\//i.test(source) && marksOf([{ title: '', source }]).some((mark) => line.includes(mark))
  const titled = title.length >= 3 && line.includes(title.toLowerCase())
  return strong || (titled && (/\b(?:music|song|track|soundtrack|audio)\b/.test(line) || (author.length >= 3 && line.includes(author.toLowerCase()))))
})

/** The same track, also when only one of the two credits says where it comes from. */
const isSame = (a: Credit, b: Credit): boolean => a.title === b.title && (a.source === b.source || !a.source || !b.source)

/** The earlier music the description still names, although the video no longer has it; null when there is none. */
function oldMusicNamed(folder: string, description: string): Credit | null {
  const [track] = musicCredits(readJson(creditsPath(folder), TEXT_MAX, folder))
  const rest = track ? description.split(creditLine(track)).join(' ') : description
  return musicCredits(replacedTracks(folder)).find((old) => !(track && isSame(old, track)) && namesTrack(rest, old)) ?? null
}

/**
 * What the description still says wrongly about the video's music, for the YouTube page (BUG-266): it names music
 * from before a change, or not the track the video has.
 */
export function musicCreditProblems(folder: string, description: string): string[] {
  const now = musicEntries(readJson(creditsPath(folder), TEXT_MAX, folder))
  const track = now[0] ? { title: str(now[0].title), author: str(now[0].author), source: str(now[0].source) } : null
  const problems: string[] = []
  const old = oldMusicNamed(folder, description)
  if (old) problems.push(`The description still names the old music, “${old.title || old.source}”. Take that line out before you upload.`)
  // Only some licences ask for a credit; the person's own music has none.
  const asks = /\bby\b|attribution/i.test(str(now[0]?.license))
  const credited = track && (namesTrack(description, track) || [track.title, track.author].some((name) => name.length >= 2 && description.toLowerCase().includes(name.toLowerCase())))
  if (track && track.title && asks && !credited) problems.push(`The description doesn’t credit the video’s music. Add this line: ${creditLine(track)}`)
  return problems
}

/**
 * The YouTube description with the new music credit in place of the old one: only when exactly one line is
 * a music credit that names the old track. Otherwise nothing changes, and `paste` is the line to add by hand.
 */
export function describeMusic(text: string, old: { title: string; source: string }[], track: Credit | null): { text: string; paste: string | null; stale: boolean } {
  const lines = text.split(/(?<=\n)/)
  const marks = marksOf(old)
  const found = lines.flatMap((line, index) => (/^\s*(?:[-*•]\s*)?(?:background\s+)?music\s*:/i.test(line) && marks.some((mark) => line.toLowerCase().includes(mark)) ? [index] : []))
  if (found.length !== 1) return { text, paste: track && !text.includes(creditLine(track)) ? creditLine(track) : null, stale: marks.some((mark) => text.toLowerCase().includes(mark)) }
  // The same track at another level: its line stays, with any words the person added.
  if (track && old.length === 1 && old[0].title === track.title && old[0].source === track.source) return { text, paste: null, stale: false }
  const [, bullet, end] = /^(\s*(?:[-*•]\s*)?).*?(\r?\n?)$/s.exec(lines[found[0]]) ?? ['', '', '\n']
  if (track) lines[found[0]] = `${bullet}${creditLine(track)}${end}`
  else lines.splice(found[0], 1)
  return { text: lines.join(''), paste: null, stale: false }
}

/** credits.json as read; one that isn't JSON stops the change, since the sound effects' credits would be lost. */
function parsedCredits(text: string | null): unknown {
  if (text === null) return null
  try { return JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new Error('This video’s sound credits (credits.json) can’t be read, so nothing was changed.') }
}

function musicEntries(raw: unknown): Raw[] {
  const list = Array.isArray(raw) ? raw : Array.isArray(record(raw).files) ? record(raw).files as unknown[] : []
  return list.map(record).filter((item) => item.kind === 'music')
}

function musicCredits(raw: unknown): Credit[] {
  return musicEntries(raw).map((item) => ({ title: str(item.title), author: str(item.author), source: str(item.source) }))
}

interface Stamp { size: number; time: number }
/** `text` is what a file held, `wrote` what the change puts there; `old` is the finished video the change started from. */
interface Swap { id: string; files: { path: string; text: string | null; wrote: string | null }[]; old: Stamp | null }

/**
 * Writes the text files and then puts the new video in place (`out`), or runs `last`. If anything fails, every
 * file goes back to what it was. What they were is on disk first, so a crash halfway is put right too (recover).
 */
async function together(video: VideoEntry, files: { path: string; text: string | null }[], out: string | null, last?: (id: string) => Promise<void>): Promise<void> {
  const { folder } = video
  const swap: Swap = { id: randomUUID(), files: files.map(({ path, text }) => ({ path: relative(folder, path), text: textOrNone(path, folder), wrote: text })), old: plainFile(finalPath(folder), folder) }
  await writeText(swapPath(folder), JSON.stringify(swap))
  finished.delete(folder)
  try {
    for (const file of files) await writeText(file.path, file.text)
    if (out) {
      await flushFileAsync(out)
      await moveOver(out, finalPath(folder), 'The video')
    }
    await last?.(swap.id)
  } catch (error) {
    await putBack(video, swap)
    throw error
  }
  finished.add(folder)
  await dropSwap(video)
}

/** Videos whose files couldn't be put back yet: tried again by itself, not each time the page is read. The video's phases wait for it. */
const retries = new Map<string, NodeJS.Timeout>()
const RETRY_MS = 15_000

function retryLater(video: VideoEntry): void {
  clearTimeout(retries.get(video.folder))
  const timer = setTimeout(() => {
    retries.delete(video.folder)
    void recoverIfFree(video).catch((error) => logger.warn('longform.music.tidy_failed', errorSummary(error)))
  }, RETRY_MS)
  timer.unref?.()
  retries.set(video.folder, timer)
}

/** Another program may hold the record for a moment. Failing here never fails the change. */
async function dropSwap(video: VideoEntry): Promise<void> {
  const { folder } = video
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      rmSync(swapPath(folder), { force: true })
      finished.delete(folder)
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  // It can't go, so it is emptied where that works: after a restart it must not undo the change either.
  try { writeFileSync(swapPath(folder), '{}') } catch { /* held completely */ }
  retryLater(video)
  logger.warn('longform.music.record_kept')
}

/** False when a file couldn't be put back: the record stays, and nothing new may be built on the mixed state. */
async function putBack(video: VideoEntry, swap: Pick<Swap, 'files'>): Promise<boolean> {
  const { folder } = video
  try {
    for (const { path, text, wrote } of swap.files) {
      // Only what this change wrote: a file made again since is newer than either.
      if (textOrNone(join(folder, path), folder) === wrote) await writeText(join(folder, path), text)
    }
  } catch (error) {
    // The record stays, and it is tried again in a while.
    retryLater(video)
    logger.error('longform.music.not_put_back', errorSummary(error))
    return false
  }
  finished.add(folder)
  await dropSwap(video)
  return true
}

/** A change BridgeClip was closed in the middle of: undone while the old video is still there. Any other video has it, or was made since. */
async function recover(video: VideoEntry): Promise<boolean> {
  const { folder } = video
  if (!existsSync(swapPath(folder))) return true
  const raw = record(readJson(swapPath(folder), TEXT_MAX * 16, folder))
  const allowed = [cuesPath(folder), creditsPath(folder), descriptionPath(folder)].map((path) => relative(folder, path))
  const files = Array.isArray(raw.files) ? raw.files.map(record) : []
  const text = (value: unknown): boolean => value === null || typeof value === 'string'
  // Cut short by a power cut, from another version, or already carried out: there is nothing to put back from it.
  if (finished.has(folder) || !files.length || !files.every((file) => allowed.includes(String(file.path)) && text(file.text) && text(file.wrote))) {
    finished.add(folder)
    await dropSwap(video)
    return true
  }
  const old = raw.old === null ? null : record(raw.old)
  const now = plainFile(finalPath(folder), folder)
  const same = old === null ? now === null : now !== null && now.size === old.size && Math.abs(now.time - (num(old.time) ?? 0)) < 1
  // Without a new video, project.json says whether the change was carried out: it holds the record's own id then.
  const id = typeof raw.id === 'string' ? raw.id : null
  const project = same && id ? tryReadProject(folder) : null
  if (same && id && !project) {
    retryLater(video)
    return false
  }
  const undo = same && !(id && project?.musicSwap === id)
  if (undo && !await putBack(video, { files: files as unknown as Swap['files'] })) return false
  if (!undo) {
    finished.add(folder)
    await dropSwap(video)
  }
  logger.info('longform.music.recovered')
  return true
}


const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

/** An empty folder for the new way back, beside the old one. */
function newBack(home: string): string {
  const next = join(home, `${BACK}-next`)
  try {
    rmSync(next, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    mkdirSync(next, { recursive: true })
  } catch {
    throw new Error('A file from the last music change is open in another program, so nothing was changed. Close it and try again.')
  }
  return next
}

/**
 * What the video has now, kept so the person can go back to it. `out`: the new video, not in its place yet. The way back
 * names it by its time, which moving doesn't change, so it is complete before anything is replaced.
 */
function keepBack(folder: string, next: string, title: string | null, description: string | null, out: string): void {
  noteReplaced(folder)
  copyFileSync(cuesPath(folder), join(next, 'cues.json'))
  if (plainFile(creditsPath(folder), folder)) copyFileSync(creditsPath(folder), join(next, 'credits.json'))
  if (plainFile(descriptionPath(folder), folder)) copyFileSync(descriptionPath(folder), join(next, 'description.md'))
  writeFileSync(join(next, 'info.json'), json({ title, at: new Date().toISOString(), finalTime: statSync(out).mtimeMs, description }))
}

/** Moves the new way back into its place. While another program holds a file of it, it stays where it is and is moved later. */
async function settleBack(folder: string, home: string): Promise<void> {
  if (!backWaits(folder)) return
  const next = join(home, `${BACK}-next`)
  const target = join(home, BACK)
  const old = join(home, `${BACK}-old`)
  try {
    rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    // Whole folders move, so the way back is never half of one change and half of another.
    if (existsSync(target)) await moveOver(target, old)
    await moveOver(next, target)
    rmSync(old, { recursive: true, force: true })
  } catch (error) {
    // The music is changed and right; only the way back isn't there yet.
    logger.warn('longform.music.no_way_back', errorSummary(error))
  }
}

/** Notes which sound the video has now and which kept tracks are in it, so the next change needn't find out by listening. */
async function keepProof(folder: string, kept: Raw, sound: unknown): Promise<void> {
  if (!str(sound) || !str(kept.voice) || !str(kept.effects)) return
  try {
    await writeText(keptPath(folder), json({ sound: str(sound), voice: str(kept.voice), effects: str(kept.effects) }))
  } catch (error) {
    logger.warn('longform.music.no_proof', errorSummary(error))
  }
}

/** The new sound's loudness and peak, for the Review page: logs/review.json still has the old sound's (review-view.ts). */
function keepNumbers(folder: string, made: Raw): void {
  try {
    writeFileSync(join(folder, '.work', 'music', 'numbers.json'), json({ ...plainFile(finalPath(folder), folder), lufs: num(made.lufs), truePeak: num(made.truePeak) }))
  } catch (error) {
    logger.warn('longform.music.no_numbers', errorSummary(error))
  }
}

const currentTitle = (video: VideoEntry, cues: Raw): string | null => {
  if (!Object.keys(record(cues.music)).length) return null
  return musicCredits(readJson(creditsPath(video.folder), TEXT_MAX, video.folder))[0]?.title || basename(str(record(cues.music).file)) || null
}

async function locked<T>(video: VideoEntry, work: () => Promise<T>): Promise<T> {
  if (voiceChanging(`video:${video.id}`)) throw new Error(CHANGING)
  return whileVoiceChanges(`video:${video.id}`, work)
}

/** Puts the chosen music in the video. With a preview of the same choice, that mix is used as it was heard. */
export async function changeMusic(id: unknown, raw: unknown, previewId: unknown): Promise<MusicChanged> {
  const video = findVideo(id)
  const { folder } = video
  const choice = checkedChoice(raw)
  assertCanChange(video, stateOf(video))
  const done = await locked(video, async () => {
    if (!await recover(video)) throw new Error(MUSIC_HALF_DONE)
    const state = stateOf(video)
    assertCanChange(video, state)
    const track = choice.track === null ? null : libraryTrack(choice.track)
    const sameTrack = track !== null && currentTrack(folder, state.cues, soundLibraryView().music) === track.name
    /** The files that will say so, worked out from what they hold at that moment: the person may edit the description while the music is mixed. */
    const texts = (file: string | null, mix: Prepared): { files: { path: string; text: string | null }[]; described: ReturnType<typeof describeMusic> | null } => {
      const credits = parsedCredits(textOrNone(creditsPath(folder), folder))
      const description = textOrNone(descriptionPath(folder), folder)
      const credited = track && sameTrack ? keptCredit(track, musicEntries(credits)) : track
      const described = description === null ? null : describeMusic(description, musicCredits(credits), credited)
      return {
        described,
        files: [
          { path: cuesPath(folder), text: json(newCues(state.cues, choice, track, file, mix.facts, state.samples)) },
          { path: creditsPath(folder), text: json(newCredits(credits, credited, file, mix.facts?.looped === true)) },
          ...(described && described.text !== description ? [{ path: descriptionPath(folder), text: described.text }] : [])
        ]
      }
    }
    // Read before the long part too: a file that can't be read could not be put back.
    parsedCredits(textOrNone(creditsPath(folder), folder))
    textOrNone(descriptionPath(folder), folder)
    const heard = typeof previewId === 'string' && PREVIEW_ID.test(previewId) ? prepared.get(previewId) : undefined
    const ready = heard && heard.videoId === video.id && heard.key === choiceKey(video, state, choice, track) && existsSync(join(heard.folder, 'master.wav')) ? heard : null
    const mix = ready ?? (await prepare(video, state, choice)).entry
    // The mix takes a while: what it was made from must still be the plan.
    if (choiceKey(video, stateOf(video), choice, track) !== mix.key) throw new Error('The sound plan changed in the meantime. Try again.')

    const home = realFolder(video, '.work', 'music')
    const musicFolder = realFolder(video, 'audio', 'music')
    let file: string | null = null
    let copied: string | null = null
    if (track) {
      const source = mix.facts?.looped && mix.facts.bed ? join(mix.folder, 'bed.flac') : track.file
      const name = mix.facts?.looped ? `${basename(track.name, extname(track.name))}-loop` : track.name
      const target = await videoFileName(musicFolder, name, extname(source).toLowerCase(), source)
      if (!existsSync(join(musicFolder, target))) {
        copied = join(musicFolder, target)
        copyFileSync(source, copied, constants.COPYFILE_EXCL)
      }
      file = `audio/music/${target}`
    }

    let described: ReturnType<typeof texts>['described'] = null
    try {
      if (state.mode === 'remix') {
        const next = newBack(home)
        const out = join(mix.folder, 'new.mp4')
        const made = await engine(video, 'export', { video: finalPath(folder), sound: join(mix.folder, 'master.wav'), lufs: mix.lufs, keepSound: join(next, 'sound.m4a'), out, samples: state.samples }, mix.folder)
        const now = texts(file, mix)
        described = now.described
        keepBack(folder, next, currentTitle(video, state.cues), described?.text ?? null, out)
        await together(video, now.files, out)
        await settleBack(folder, home)
        await keepProof(folder, mix.kept, made.sound)
        keepNumbers(folder, made)
      } else {
        const now = texts(file, mix)
        described = now.described
        noteReplaced(folder)
        await together(video, now.files, null, async (id) => {
          await updateProject(video, (project) => {
            if (isVideoBusy(video.id)) throw new Error(VIDEO_BUSY)
            project.musicSwap = id
            reviewForNewMusic(project, videoPhases(video, project, new Map()).defs)
          })
        })
      }
    } catch (error) {
      // The mix stays: it can be used again once whatever stopped this is out of the way.
      for (const path of [copied, join(mix.folder, 'new.mp4'), join(home, `${BACK}-next`)]) {
        try { if (path) rmSync(path, { recursive: true, force: true }) } catch { /* the next change removes it */ }
      }
      throw error
    }
    clearPreviews(video, home)
    logger.info('longform.music.changed', { mode: state.mode, none: track === null })
    sendToWindow('longform:videoChanged', { videoId: video.id })
    return { mode: state.mode, paste: described?.paste ?? null, stale: described !== null && (described.stale || oldMusicNamed(folder, described.text) !== null) }
  })
  return { ...done, music: videoMusicView(video.id) }
}

/** The sound, plan, credits and description from before the last change. What they replace becomes the new way back. */
export async function musicBack(id: unknown): Promise<MusicChanged> {
  const video = findVideo(id)
  const { folder } = video
  const done = await locked(video, async () => {
    if (!await recover(video)) throw new Error(MUSIC_HALF_DONE)
    const state = stateOf(video)
    assertCanChange(video, state)
    await settleBack(folder, realFolder(video, '.work', 'music'))
    const back = readBack(folder)
    if (!back || state.mode !== 'remix') throw new Error('There is no earlier music to go back to.')
    const home = realFolder(video, '.work', 'music')
    const old = join(home, BACK)
    const work = realFolder(video, '.work', 'music', randomUUID())
    const text = (name: string): string | null => readPlainText(join(old, name), TEXT_MAX, folder)
    const cues = text('cues.json')
    if (!cues) throw new Error('The earlier sound plan can’t be read, so nothing was changed.')
    const credits = text('credits.json')
    const description = text('description.md')
    // Read before the long part too: a file that can't be read could not be put back.
    parsedCredits(textOrNone(creditsPath(folder), folder))
    textOrNone(descriptionPath(folder), folder)
    const next = newBack(home)
    const out = join(work, 'new.mp4')
    let described: ReturnType<typeof describeMusic> | null = null
    try {
      const made = await engine(video, 'export', { video: finalPath(folder), sound: join(old, 'sound.m4a'), copySound: true, keepSound: join(next, 'sound.m4a'), out, samples: state.samples }, work)
      const now = textOrNone(descriptionPath(folder), folder)
      const newest = parsedCredits(textOrNone(creditsPath(folder), folder))
      // A description edited since the change keeps the person's words: only its music credit goes back.
      const untouched = description !== null && now !== null && (back.description === null || now === back.description)
      described = untouched || now === null ? null : describeMusic(now, musicCredits(newest), musicCredits(parsedCredits(credits))[0] ?? null)
      const after = described ? described.text : untouched ? description : now
      keepBack(folder, next, currentTitle(video, state.cues), after, out)
      await together(video, [
        { path: cuesPath(folder), text: cues },
        { path: creditsPath(folder), text: credits },
        ...(after !== now ? [{ path: descriptionPath(folder), text: after }] : [])
      ], out)
      await settleBack(folder, home)
      const proof = record(readJson(keptPath(folder), TEXT_MAX, folder))
      if (str(proof.sound) && proof.sound === made.was) await keepProof(folder, proof, made.sound)
      keepNumbers(folder, made)
    } finally {
      clearPreviews(video, home)
    }
    sendToWindow('longform:videoChanged', { videoId: video.id })
    return { paste: described?.paste ?? null, stale: described !== null && (described.stale || oldMusicNamed(folder, described.text) !== null) }
  })
  return { mode: 'remix', ...done, music: videoMusicView(video.id) }
}
