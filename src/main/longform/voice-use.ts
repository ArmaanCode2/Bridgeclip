import { randomUUID } from 'crypto'
import { copyFileSync, lstatSync, mkdirSync, rmSync } from 'fs'
import { join } from 'path'
import { readJson, writeJsonAtomic } from './json-file'
import { markOutOfDate, redoMarks } from './phases'
import { logRestarted } from './activity'
import { voiceChanging, whileVoiceChanges } from './qwen-turn'
import { getVideo, isVideoBusy } from './runner'
import { assertStyleWritable } from './style-busy'
import { styleFolder, styleLibrary } from './styles'
import { findVideo, revertWhereUnchanged, updateProject, videoPhases } from './videos'
import { wavSeconds } from './voice/audio'
import { VOICE_NAME, checkedTitle, createVoice, readWords, replaceFile, setVideoVoiceFiles, usableVoice, videoVoice, videoVoiceOutdated } from './voices'
import { VOICE_LIMITS, type SavedVoice } from '../../shared/longform-voices'
import type { StyleSummary } from '../../shared/longform-look'
import type { VideoDetail } from '../../shared/longform-videos'

/**
 * Where a saved voice is used (docs/LONGFORM_PLAN.md § 12): given to a style, copied from a style
 * into the list, or picked for one video. Each is a copy, so the list and its users never share files.
 */

const MAX_STYLE_BYTES = 5 * 1024 * 1024
const VIDEO_BUSY = 'A phase of this video is running, queued or waiting for a reset. Wait for it to finish, or stop it, then change the voice.'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function isPlainFile(path: string): boolean {
  try { return lstatSync(path).isFile() } catch { return false }
}

/**
 * Gives a style a saved voice: its clip and words go into `voice/`, and style.json records where it
 * came from. Videos already made keep their own copy of the style, so they are not changed. The
 * style is locked meanwhile, so a New video can't copy it halfway.
 */
export async function setStyleVoice(styleName: unknown, voiceName: unknown): Promise<StyleSummary[]> {
  const folder = styleFolder(styleName)
  // Not while the Style workspace is changing the style either: its reply would lose this, or fold it into its version.
  assertStyleWritable(styleName as string)
  const voice = usableVoice(voiceName)
  const styleFile = join(folder, 'style.json')
  const style = readJson(styleFile, MAX_STYLE_BYTES, folder)
  if (!style || typeof style !== 'object' || Array.isArray(style)) throw new Error('style.json couldn’t be read, so the voice wasn’t changed.')
  return whileVoiceChanges(`style:${styleName as string}`, async () => {
    const target = join(folder, 'voice')
    mkdirSync(target, { recursive: true })
    const wav = join(target, 'ref.wav')
    // The clip first: the page may hold it open, and a failure there changes nothing. If the words
    // then fail, the old clip goes back, so the clip and its words always belong together.
    const backup = isPlainFile(wav) ? `${wav}.${randomUUID()}.bak` : null
    try {
      if (backup) copyFileSync(wav, backup)
      await replaceFile(join(voice.folder, 'ref.wav'), wav)
      try {
        await replaceFile(join(voice.folder, 'ref.txt'), join(target, 'ref.txt'))
      } catch (error) {
        try {
          if (backup) await replaceFile(backup, wav)
          else rmSync(wav, { force: true })
        } catch { /* reported below */ }
        throw error
      }
    } finally {
      if (backup) rmSync(backup, { force: true })
    }
    const next: Record<string, unknown> = {
      ...record((style as Record<string, unknown>).voice),
      voice: 'voice/ref.wav',
      refText: voice.text,
      preset: voice.use.name,
      presetTitle: voice.use.title
    }
    // A copied voice has no description or seed; the old ones would describe someone else, as would the old length.
    if (voice.description) next.instruct = voice.description
    else delete next.instruct
    if (voice.seed !== null) next.seed = voice.seed
    else delete next.seed
    const seconds = wavSeconds(wav)
    if (seconds) next.refSeconds = seconds
    else delete next.refSeconds
    writeJsonAtomic(styleFile, { ...(style as Record<string, unknown>), voice: next })
    return styleLibrary()
  })
}

/** Copies a style's own voice into the list, so other styles and videos can use it. */
export async function saveStyleVoice(styleName: unknown, title: unknown): Promise<SavedVoice[]> {
  const folder = styleFolder(styleName)
  const clean = checkedTitle(title)
  const clip = join(folder, 'voice', 'ref.wav')
  const text = readWords(join(folder, 'voice', 'ref.txt'), folder)
  if (!isPlainFile(clip) || !text) throw new Error('This style has no voice clip with its words yet (voice/ref.wav and voice/ref.txt). Its first Voice phase makes them.')
  if (voiceChanging(`style:${styleName as string}`)) throw new Error('This style’s voice is being changed. Try again in a moment.')
  const voice = record(record(readJson(join(folder, 'style.json'), MAX_STYLE_BYTES, folder)).voice)
  const description = typeof voice.instruct === 'string' && voice.instruct.trim() ? voice.instruct.trim().slice(0, VOICE_LIMITS.description) : null
  const saved = await createVoice({ title: clean, kind: description ? 'designed' : 'copied', clip, text, description, seed: null, sourceName: null, preview: null })
  return saved.list
}

/**
 * Picks a saved voice for one video, or goes back to the style's voice (null). Refused while the
 * video runs, and the video is locked while its files are copied, so no phase starts on half a
 * voice. A finished Voice phase and every finished phase after it become out of date; the next
 * Voice run speaks every paragraph again, since its takes record the clip and words they used.
 */
export async function setVideoVoice(id: unknown, voiceName: unknown): Promise<VideoDetail> {
  const video = findVideo(id)
  if (voiceName !== null && (typeof voiceName !== 'string' || !VOICE_NAME.test(voiceName))) throw new Error('Invalid voice')
  if (isVideoBusy(video.id)) throw new Error(VIDEO_BUSY)
  const current = videoVoice(video.folder)
  // An unfinished change is never "the same voice": picking it again finishes the copy. Nor is one made again under its name.
  if (voiceName === null ? !current : current?.name === voiceName && !current.broken && !videoVoiceOutdated(current, video.folder)) return getVideo(video.id)
  await whileVoiceChanges(`video:${video.id}`, async () => {
    if (isVideoBusy(video.id)) throw new Error(VIDEO_BUSY)
    // project.json first, then the files (BUG-093): if project.json can't be updated nothing changes, and
    // if the files can't be copied it goes back. A copy that fails part-way reads as unfinished, and
    // choosing the voice again finishes it.
    const use = voiceName === null ? null : usableVoice(voiceName).use
    let restarted: string[] = []
    let labels = new Map<string, string>()
    let before: Record<string, unknown> | null = null
    let after: Record<string, unknown> | null = null
    await updateProject(video, (project) => {
      before = structuredClone({ voice: project.voice, phases: project.phases, approvals: project.approvals, tasks: project.tasks })
      restarted = []
      project.voice = {
        ...record(project.voice),
        voice: use ? 'voice/ref.wav' : 'style/voice/ref.wav',
        preset: use?.name ?? null,
        presetTitle: use?.title ?? null
      }
      const saved = project.phases.voice
      if (saved?.status === 'done') {
        // Later phases are marked, and part-way ones start again, as after a redo (BUG-085).
        const defs = videoPhases(video, project, new Map()).defs
        restarted = redoMarks(project, defs, 'voice')
        labels = new Map(defs.map((def) => [def.id, def.label]))
        markOutOfDate(saved)
      }
      after = structuredClone({ voice: project.voice, phases: project.phases, approvals: project.approvals, tasks: project.tasks })
    })
    try {
      await setVideoVoiceFiles(video.folder, voiceName as string | null)
    } catch (error) {
      // Files that already match the choice (going back to the style's voice got past removing ref.wav)
      // keep the record that says so; otherwise what this change set goes back.
      const now = videoVoice(video.folder)
      const filesMatch = voiceName === null ? !now : now?.name === voiceName && !now.broken && !videoVoiceOutdated(now, video.folder)
      const was = before as Record<string, unknown> | null
      const set = after as Record<string, unknown> | null
      if (!filesMatch && was && set) await updateProject(video, (project) => { revertWhereUnchanged(project as unknown as Record<string, unknown>, was, set) }).catch(() => {})
      throw error
    }
    logRestarted(video, restarted, labels, 'The video’s voice changed')
  })
  return getVideo(video.id)
}
