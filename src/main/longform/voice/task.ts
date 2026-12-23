import { createHash, randomUUID } from 'crypto'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { copyFile } from 'fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'path'
import { flushFile, writeFlushed } from '../../durable-file'
import { isWithinDirectory } from '../../security'
import { readJson, writeJsonAtomic, writeJsonAtomicAsync } from '../json-file'
import { loadLongformSettings } from '../settings'
import { checkQwen } from '../qwen'
import { STYLE_NAME } from '../videos'
import { landsInside } from '../style-versions'
import { videoVoice } from '../voices'
import { interruptedOutcome, outcome, taskEnvironment, type TaskContext, type TaskOutcome } from '../task-common'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../../pipeline-runner'
import { loadSettings } from '../../settings-store'
import { decode, joinSamples, level, longestPause, measureFile, measureSamples, runFfmpeg, trimSpeech, writeWav } from './audio'
import { chapterCuts, checkWords, tailSilenceFor, type ParagraphRange, type WordTime } from './chapters'
import { FIRST_SEED, nextSeed, readManifest, retryFailed, triesUsed, writeManifest, type TakeRecord, type VoiceManifest } from './manifest'
import { savedClipAdvice } from './clip-health'
import { lastError, lastLines, readCheckAnswer, readExtents, runPython } from './python'
import { parseScript, spokenWords, type VoiceParagraph, type VoiceScript } from './script-text'
import { writeVoiceLogs, type VoiceRunReport } from './logs'
import type { PhaseProgress } from '../../../shared/longform-videos'

/**
 * BridgeClip's own voice runner (tasks/voice.md): local Qwen3-TTS on the CPU through Qwen's
 * speak.py, checks with faster-whisper in the engine's Python, then the join, level, word timings
 * and frame-exact chapter cuts. No Claude, no agy, no network.
 */

const MATCH_PASS = 0.92
const MAX_PAUSE = 0.8
const PACE_LOW = 0.85
const PACE_HIGH = 1.35
const FALLBACK_PACE: [number, number] = [2.2, 3.3]
const GAP_IN_CHAPTER = 0.45
const GAP_BETWEEN_CHAPTERS = 1.0
const LEAD = 0.05
const TAIL = 0.12
const FADE = 0.012
const PIECE_GAP = 0.3
const TARGET_LUFS = -16
const CEILING_DBTP = -1.5
const DEFAULT_RTF = 13
/** Whisper checks share the CPU with Qwen while it speaks the next paragraph. */
const CHECK_THREADS = 2
const MODEL_LOAD_SECONDS = 20
/** Less than this around the words is the take's own silence, not a stray sound worth a line in the log. */
const STRAY_SECONDS = 0.15

/** The sample's narrator, for a project whose style names none. */
const SAMPLE_DESCRIPTION = 'A clear, warm adult narrator with steady diction and a natural conversational pace, like a curious teacher telling a gripping story to a friend. Expressive without exaggeration: gentle emphasis on key words, a slight lift on questions, never theatrical or announcer-like.'
const SAMPLE_REF_TEXT = 'Every good story starts with a simple question. What happened here, and why does it still matter? Let\'s take our time, look closely at the details, and follow the thread wherever it leads.'
const WHISPER_MISSING = 'Word timings need Whisper. Set it up in Clips Settings → Transcription.'

class Blocked extends Error {}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

const round = (value: number, places = 2): number => Math.round(value * 10 ** places) / 10 ** places

function minutesLeft(seconds: number): string {
  if (seconds < 60) return 'under a minute left'
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `about ${minutes} min left`
  return `about ${Math.floor(minutes / 60)} h ${minutes % 60} min left`
}

/** A model folder name inside the Qwen folder, or a full path; null when it has no config.json. */
export function modelFolder(qwenDir: string, name: string | null): string | null {
  if (!name || name.includes('\0')) return null
  const folder = isAbsolute(name) ? name : join(qwenDir, name)
  if (!isAbsolute(name) && (name.includes('..') || /[\\/]/.test(name))) return null
  return existsSync(join(folder, 'config.json')) ? folder : null
}

function readTextFile(file: string): string | null {
  try { return text(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return null }
}

/** The renderer may be playing the old file, which holds it open on Windows for a moment. */
async function copyWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await copyFile(from, to)
      return
    } catch (error) {
      if (attempt >= 8 || !['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await new Promise((done) => setTimeout(done, attempt * 150))
    }
  }
}

const RETRY_CODES = ['EBUSY', 'EPERM', 'EACCES']
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** Renames a finished temp file over its target; Windows refuses for a moment while something reads the target. */
async function moveIntoPlace(temp: string, target: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(temp, target)
      return
    } catch (error) {
      if (attempt >= 8 || !RETRY_CODES.includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await wait(attempt * 150)
    }
  }
}

/** A copy that is either the whole file or not there: written beside the target, then renamed over it. */
async function copyAtomic(from: string, to: string): Promise<void> {
  const temp = `${to}.${randomUUID()}.tmp`
  try {
    copyFileSync(from, temp)
    flushFile(temp)
    await moveIntoPlace(temp, to)
  } finally {
    rmSync(temp, { force: true })
  }
}

async function writeTextAtomic(to: string, value: string): Promise<void> {
  const temp = `${to}.${randomUUID()}.tmp`
  try {
    writeFlushed(temp, value)
    await moveIntoPlace(temp, to)
  } finally {
    rmSync(temp, { force: true })
  }
}

interface Setup {
  python: string
  speakScript: string
  enginePython: string
  voiceTools: string
  baseModel: string | null
  designModel: string | null
  /** The model that speaks every paragraph. */
  narrator: string
  /** True when no Base model is installed and VoiceDesign speaks every paragraph. */
  designOnly: boolean
  instruct: string
  language: string
  speed: number
  whisper: { small: string; medium: string; language: string }
  refWav: string
  refTxt: string
  styleName: string | null
}

export async function runVoiceTask(context: TaskContext, onProgress: (progress: PhaseProgress) => void): Promise<TaskOutcome> {
  // Every path handed to Qwen is absolute: speak.py runs in the work folder, and a relative `out` would be lost.
  const folder = resolve(context.videoFolder)
  const work = join(folder, '.work', 'voice')
  const takesFolder = join(work, 'takes')
  const temp = join(folder, '.work', 'tmp')
  const startedAt = new Date().toISOString()
  const report: VoiceRunReport = {
    startedAt, status: 'blocked', reason: null, setup: null, refNote: null, designed: null, notes: [],
    paragraphs: [], strays: [], join: null, words: null, chapters: null, targetSeconds: null, rtf: null, outputs: []
  }
  const signal = context.signal
  const stopped = (): boolean => signal.aborted

  const blocked = (reason: string): TaskOutcome => {
    report.status = 'blocked'
    report.reason = reason
    try { writeVoiceLogs(folder, report) } catch { /* the outcome still says why */ }
    return outcome('blocked', reason)
  }

  try {
    for (const dir of [work, takesFolder, temp, join(folder, 'audio', 'narration'), join(folder, 'logs'), join(folder, 'video')]) {
      if (!landsInside(dir, folder)) return blocked(`The video’s ${relative(folder, dir).split(sep)[0]} folder, or one inside it, is a link. The voice is only written inside the video’s own folder: make it a plain folder, then try again.`)
      mkdirSync(dir, { recursive: true })
    }
    // Saved before anything can end this run: a redo that never got to speak still counts when it is continued (BUG-211).
    const redone: string[] = []
    if (context.startedOver) {
      const saved = readManifest(folder)
      redone.push(...retryFailed(saved))
      if (redone.length) writeManifest(folder, saved)
    }

    // ---- Inputs ----------------------------------------------------------------------------------
    const project = record(readJson(join(folder, 'project.json')))
    const projectVoice = record(project.voice)
    const style = record(record(readJson(join(folder, 'style', 'style.json'), undefined, folder)).voice)
    const scriptFile = join(folder, 'script', 'script.md')
    if (!existsSync(scriptFile)) return blocked('The script is missing (script/script.md). Finish the Script phase first.')
    if (!isWithinDirectory(scriptFile, folder)) return blocked('script/script.md is reached through a link to outside the video folder. Put the file itself there, then try again.')
    const script: VoiceScript = parseScript(readFileSync(scriptFile, 'utf8'))
    for (const skipped of script.skipped) report.notes.push(`Left out of the narration: ${skipped}.`)
    if (script.unsourced.length) {
      return blocked(`The script still has [NEEDS SOURCE] in ${script.unsourced.join(', ')}: a fact there has no source yet. Open the script, give the fact a source or take the sentence and its mark out, then start Voice again.`)
    }
    if (!script.paragraphs.length) return blocked('The script has no narration paragraphs (<!-- p01 --> markers).')
    const empty = script.chapters.find((chapter) => !chapter.paragraphs.length)
    if (empty) return blocked(`The chapter “${empty.title}” has no narration paragraph, so it can’t be cut. Add one or remove the heading.`)
    const target = typeof project.targetMinutes === 'number' && project.targetMinutes > 0 ? project.targetMinutes * 60 : null
    report.targetSeconds = target

    // ---- Engines -------------------------------------------------------------------------------------
    const settings = loadLongformSettings()
    const qwen = checkQwen(settings.qwen)
    if (!qwen.ok || !qwen.python) return blocked(`Qwen3-TTS isn’t ready: ${qwen.detail} Set it up in Long-form Settings → Voice.`)
    const baseName = text(projectVoice.model) ?? text(style.model) ?? settings.qwen.baseModel
    const designName = text(projectVoice.designModel) ?? text(style.designModel) ?? settings.qwen.designModel
    const baseModel = modelFolder(qwen.dir, baseName)
    const designModel = modelFolder(qwen.dir, designName)
    // A saved voice picked for this video (docs/LONGFORM_PLAN.md § 12) is cloned instead of the style's.
    const savedVoice = videoVoice(folder)
    const refWav = savedVoice ? savedVoice.wav : join(folder, 'style', 'voice', 'ref.wav')
    const refTxt = savedVoice ? savedVoice.txt : join(folder, 'style', 'voice', 'ref.txt')
    if (!baseModel && !designModel) return blocked(`Neither Qwen model was found in ${qwen.dir} (${baseName}, ${designName}).`)
    if (savedVoice?.broken) return blocked(`The saved voice “${savedVoice.title}” picked for this video is incomplete: a change of voice didn’t finish. Pick it again in Narration → Change voice.`)
    if (savedVoice && !baseModel) return blocked(`This video uses the saved voice “${savedVoice.title}”, which only the Base model can clone, and the Base model (${baseName}) isn’t installed in ${qwen.dir}.`)
    if (!existsSync(refWav) && baseModel && !designModel) return blocked(`style/voice/ref.wav is missing and the VoiceDesign model (${designName}) isn’t installed to make it.`)
    const language = text(project.language) ?? text(style.language) ?? 'English'
    const english = /^(english|en)$/i.test(language)
    const speedValue = typeof projectVoice.speed === 'number' ? projectVoice.speed : typeof style.speed === 'number' ? style.speed : 1
    const enginePython = resolvePythonPath(getEnginePath(), loadSettings().pythonPath)
    const voiceTools = join(getEnginePath(), 'longform', 'voice_tools.py')
    const styleName = typeof project.style === 'string' && STYLE_NAME.test(project.style) ? project.style : null
    const setup: Setup = {
      python: qwen.python,
      speakScript: join(qwen.dir, 'speak.py'),
      enginePython,
      voiceTools,
      baseModel: baseModel ? baseName : null,
      designModel: designModel ? designName : null,
      narrator: baseModel ? baseName : designName,
      designOnly: !baseModel,
      instruct: text(style.instruct) ?? text(projectVoice.voiceDescription) ?? SAMPLE_DESCRIPTION,
      language,
      speed: speedValue,
      whisper: english ? { small: 'small.en', medium: 'medium.en', language: 'en' } : { small: 'small', medium: 'medium', language: 'auto' },
      refWav,
      refTxt,
      styleName
    }
    report.setup = {
      narrator: setup.narrator, baseModel: setup.baseModel, designModel: setup.designModel, designOnly: setup.designOnly,
      language, speed: speedValue, whisper: setup.whisper.small, whisperDoubt: setup.whisper.medium, python: setup.python,
      reference: savedVoice ? 'voice/ref.wav' : 'style/voice/ref.wav'
    }
    if (savedVoice) report.notes.push(`Cloned the saved voice “${savedVoice.title}” picked for this video (voice/ref.wav), not the style’s voice.`)
    if (setup.designOnly) report.notes.push(`No Base model is installed (${baseName}), so VoiceDesign spoke every paragraph from the description. The voice can drift between paragraphs.`)
    if (speedValue !== 1) report.notes.push(`The voice speed is set to ${speedValue}, but speak.py has no speed setting, so every paragraph was spoken at Qwen’s natural pace (1.0). Nothing was stretched afterwards.`)
    if (!english) report.notes.push(`The language is ${language}, so the checks used Whisper's multilingual ${setup.whisper.small} model; digits are mapped back to English words only.`)

    const pathValue = process.env.PATH ?? process.env.Path ?? ''
    const qwenEnv = taskEnvironment(pathValue, context)
    const whisperEnv: Record<string, string> = {}
    for (const [key, value] of Object.entries(runtimeEnvironment())) if (typeof value === 'string') whisperEnv[key] = value
    Object.assign(whisperEnv, { TEMP: temp, TMP: temp, TMPDIR: temp, PYTHONIOENCODING: 'utf-8', PYTHONPYCACHEPREFIX: join(folder, '.work', 'pycache') })

    if (!existsSync(voiceTools)) return blocked(`BridgeClip's voice tools are missing (${voiceTools}). Reinstall BridgeClip.`)
    onProgress({ done: 0, total: script.paragraphs.length, label: 'Checking Whisper' })
    const probe = await runPython({ python: enginePython, args: [voiceTools, 'probe', '--model', setup.whisper.small], cwd: work, env: whisperEnv, signal })
    if (probe.stopped) return interruptedOutcome(context)
    if (probe.code !== 0 || probe.json[0]?.ok !== true) {
      const detail = text(probe.json[0]?.error) ?? lastError(probe.stderr)
      return blocked(`${WHISPER_MISSING} (${detail})`)
    }

    // ---- Whisper check on one file -------------------------------------------------------------------------
    const whisperCheck = async (wav: string, spoken: string, model: string): Promise<{ match: number; heard: string; speech: { start: number; end: number } | null } | null> => {
      const textFile = join(work, `${basename(wav)}.txt`)
      writeFileSync(textFile, spoken, 'utf8')
      const args = [voiceTools, 'check', wav, textFile, '--model', model, '--language', setup.whisper.language, '--threads', String(CHECK_THREADS)]
      const result = await runPython({ python: enginePython, args, cwd: work, env: whisperEnv, signal })
      if (result.stopped) throw new Error('Stopped')
      const line = result.json[0]
      const answer = readCheckAnswer(result.code, line)
      if (answer.kind === 'not-comparable') {
        // Said once for the run, not per paragraph: each take is also marked "not checked by Whisper".
        const note = 'Whisper could not compare some paragraphs with the script: the word check reads Latin letters only. Those takes are marked "not checked by Whisper".'
        if (!report.notes.includes(note)) report.notes.push(note)
        return null
      }
      if (answer.kind === 'failed') {
        report.notes.push(`Whisper ${model} could not check ${basename(wav)}: ${text(line?.error) ?? lastError(result.stderr)}`)
        return null
      }
      return { match: answer.match, heard: answer.heard ?? '', speech: answer.speech }
    }

    // Qwen 1.7B needs about 7–8 GB in float32. When Windows can't give it that (the commit limit, often
    // with Whisper or other apps loaded beside it), it continues in bfloat16: half the memory, usually slower.
    let lowMemory = false
    const dtypeArgs = (): string[] => (lowMemory ? ['--dtype', 'bfloat16'] : [])
    const switchToLowMemory = (stderr: string): boolean => {
      if (lowMemory || !/not enough memory|DefaultCPUAllocator|MemoryError|out of memory/i.test(stderr)) return false
      lowMemory = true
      report.notes.push('Qwen ran out of memory in float32, so it carried on in bfloat16 (half the memory, usually slower on a CPU). Closing other apps lets it use float32 again.')
      return true
    }

    // ---- 1. The narrator's reference clip (only when missing) ---------------------------------------------------
    // A saved voice's words are only in its own ref.txt; the style's words belong to another clip.
    let refText = readTextFile(refTxt) ?? (savedVoice ? null : text(style.refText))
    if (!existsSync(refWav) && !setup.designOnly) {
      refText ??= SAMPLE_REF_TEXT
      onProgress({ done: 0, total: script.paragraphs.length, label: 'Designing the narrator’s voice (VoiceDesign, about 5 min)' })
      mkdirSync(join(folder, 'style', 'voice'), { recursive: true })
      const designOut = join(work, 'ref-design.wav')
      const jobs = join(work, 'jobs-ref.json')
      writeJsonAtomic(jobs, { model: setup.designModel, language, instruct: setup.instruct, seed: FIRST_SEED, items: [{ text: refText, out: designOut }] })
      const design = (): ReturnType<typeof runPython> => runPython({ python: setup.python, args: [setup.speakScript, '--jobs', jobs, ...dtypeArgs()], cwd: work, env: qwenEnv, signal })
      let result = await design()
      if (!result.stopped && result.code !== 0 && switchToLowMemory(result.stderr)) result = await design()
      if (result.stopped) return interruptedOutcome(context)
      if (result.code !== 0 || !existsSync(designOut)) return blocked(`VoiceDesign could not make the reference clip: ${lastError(result.stderr)}`)
      // The words first: a stop between the two leaves a missing clip, which the next run makes again.
      if (!existsSync(refTxt)) await writeTextAtomic(refTxt, `${refText}\n`)
      await copyAtomic(designOut, refWav)
      const measure = await measureFile(refWav, signal)
      const heard = await whisperCheck(refWav, refText, setup.whisper.small)
      report.designed = {
        seconds: round(measure.seconds), seed: FIRST_SEED, match: heard?.match ?? null, copiedTo: null,
        description: setup.instruct
      }
      if (measure.seconds < 10 || measure.seconds > 15.5) report.notes.push(`The designed reference clip is ${round(measure.seconds, 1)} s; 10–15 s is best for cloning.`)
      // Later videos in this style reuse the same voice.
      // Never over a voice another video put there: both copies refuse to overwrite, the words go first.
      if (styleName && context.storageFolder) {
        const library = join(context.storageFolder, 'styles', styleName)
        const libraryVoice = join(library, 'voice')
        const libraryTxt = join(libraryVoice, 'ref.txt')
        const libraryWav = join(libraryVoice, 'ref.wav')
        if (existsSync(library) && !existsSync(libraryWav) && !existsSync(libraryTxt)) {
          mkdirSync(libraryVoice, { recursive: true })
          let wroteTxt = false
          try {
            copyFileSync(refTxt, libraryTxt, constants.COPYFILE_EXCL)
            wroteTxt = true
            copyFileSync(refWav, libraryWav, constants.COPYFILE_EXCL)
            report.designed.copiedTo = libraryVoice
          } catch (error) {
            // Another video got there first (EEXIST): its voice stays. Anything else is only a note.
            if (wroteTxt) rmSync(libraryTxt, { force: true })
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') report.notes.push(`The new voice could not be copied to the style library: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }
    if (!setup.designOnly && !refText) return blocked(`${savedVoice ? 'voice/ref.txt' : 'style/voice/ref.txt'} is missing: the Base model needs the exact words spoken in ref.wav.`)

    // Pace band from the reference clip.
    let paceBand = FALLBACK_PACE
    const advice = setup.designOnly || !existsSync(refWav) ? null : savedClipAdvice(refWav)
    if (advice) report.notes.push(`The narrator’s clip (${savedVoice ? 'voice/ref.wav' : 'style/voice/ref.wav'}): ${advice}`)
    if (existsSync(refWav) && refText) {
      const measure = await measureFile(refWav, signal)
      const refWords = spokenWords(refText).length
      const speech = measure.speechEnd - measure.speechStart
      if (speech > 1 && refWords > 0) {
        const refWps = refWords / speech
        paceBand = [round(refWps * PACE_LOW), round(refWps * PACE_HIGH)]
        report.refNote = { seconds: round(measure.seconds), wps: round(refWps), band: paceBand }
      }
    }

    // ---- 2–3. One file per paragraph, with checks ------------------------------------------------------------
    const manifest: VoiceManifest = readManifest(folder)
    // Everything that shapes the voice besides the paragraph text, which each entry's hash covers.
    const fingerprint = createHash('sha256').update(JSON.stringify({
      model: setup.narrator,
      language,
      refClip: !setup.designOnly && existsSync(refWav) ? createHash('sha256').update(readFileSync(refWav)).digest('hex') : null,
      refText: setup.designOnly ? null : refText,
      instruct: setup.designOnly ? setup.instruct : null
    })).digest('hex').slice(0, 16)
    // A manifest from before the fingerprint existed is judged by its model name alone.
    const voiceChanged = manifest.settings !== null ? manifest.settings !== fingerprint : manifest.model !== null && manifest.model !== setup.narrator
    if (voiceChanged && Object.keys(manifest.entries).length) {
      manifest.entries = {}
      report.notes.push('The Base model, reference clip, reference words, language or voice description changed since the earlier takes, so every paragraph is spoken again.')
    }
    manifest.model = setup.narrator
    manifest.settings = fingerprint
    const narrationFile = (id: string): string => join(folder, 'audio', 'narration', `${id}.wav`)
    for (const paragraph of script.paragraphs) {
      const entry = manifest.entries[paragraph.id]
      // An edited paragraph, or a passed one whose file is gone, is spoken again from the first take.
      if (!entry || entry.hash !== paragraph.hash || (entry.status !== 'todo' && !existsSync(narrationFile(paragraph.id)))) {
        manifest.entries[paragraph.id] = { hash: paragraph.hash, status: 'todo', seed: null, tries: 0, seconds: null, wps: null, match: null, note: null, takes: [], spoken: null }
      }
    }
    for (const id of Object.keys(manifest.entries)) if (!script.paragraphs.some((paragraph) => paragraph.id === id)) delete manifest.entries[id]
    const again = redone.filter((id) => manifest.entries[id]?.redoFrom)
    if (again.length) report.notes.push(`Spoken again because Voice was started again: ${again.join(', ')}. The best of all takes is kept.`)
    writeManifest(folder, manifest)

    const total = script.paragraphs.length
    const settled = (): number => script.paragraphs.filter((paragraph) => manifest.entries[paragraph.id].status !== 'todo').length
    const needsTake = (paragraph: VoiceParagraph): boolean => {
      const entry = manifest.entries[paragraph.id]
      return entry.status === 'todo' && !triesUsed(entry)
    }
    const takeCount = (): number => Object.values(manifest.entries).reduce((sum, entry) => sum + entry.takes.length, 0)
    /** Generation time over audio length across every take; null before any. */
    const measuredRtf = (): number | null => {
      const takes = Object.values(manifest.entries).flatMap((entry) => entry.takes)
      const audio = takes.reduce((sum, take) => sum + (take.audioSeconds || 0), 0)
      const took = takes.reduce((sum, take) => sum + (take.tookSeconds || 0), 0)
      return audio > 0 && took > 0 ? took / audio : null
    }
    const realtimeFactor = (): number => measuredRtf() ?? DEFAULT_RTF
    const timeLeft = (): string => {
      const takes = Object.values(manifest.entries).flatMap((entry) => entry.takes)
      const wps = takes.length ? takes.reduce((sum, take) => sum + take.wps, 0) / takes.length : (report.refNote?.wps ?? 2.8)
      const words = script.paragraphs.filter(needsTake).reduce((sum, paragraph) => sum + paragraph.words.length, 0)
      return minutesLeft((words / Math.max(1, wps)) * realtimeFactor() + MODEL_LOAD_SECONDS)
    }
    const progress = (label: string): void => onProgress({ done: settled(), total, label })

    /**
     * The manifest after a take. A rename that fails for a moment (antivirus, a reader) is tried again;
     * if it never goes through, the run carries on with a note, and the next save writes everything.
     */
    let manifestWarned = false
    const saveManifest = async (): Promise<void> => {
      for (let attempt = 1; ; attempt++) {
        try {
          writeManifest(folder, manifest)
          return
        } catch (error) {
          if (attempt < 5) {
            await wait(attempt * 200)
            continue
          }
          if (!manifestWarned) {
            manifestWarned = true
            report.notes.push(`manifest.json could not be saved (${error instanceof Error ? error.message : String(error)}); the run carried on and saved it again with the next paragraph.`)
          }
          return
        }
      }
    }

    const score = (take: TakeRecord): number => take.problems.length * 10 - (take.match ?? 0)

    /** Measures one take, keeps the better take in audio/narration/pNN.wav, and settles the paragraph. */
    const checkTake = async (paragraph: VoiceParagraph, seed: number, wav: string, took: number, audio: number): Promise<void> => {
      const entry = manifest.entries[paragraph.id]
      const samples = await decode(wav, 24000, signal)
      const measure = measureSamples(samples, 24000)
      let check = await whisperCheck(wav, paragraph.text, setup.whisper.small)
      let matchModel = check ? setup.whisper.small : null
      // The small model misspells names; the medium one settles a doubt before a retry.
      if (check && check.match < MATCH_PASS) {
        const second = await whisperCheck(wav, paragraph.text, setup.whisper.medium)
        if (second && second.match > check.match) {
          check = second
          matchModel = setup.whisper.medium
        }
      }
      // Between the words, when they were found: a stray sound before them made a good take look slow.
      const speech = Math.max(0.1, check?.speech ? check.speech.end - check.speech.start : measure.speechEnd - measure.speechStart)
      const wps = paragraph.words.length / speech
      // The pause too: the join cuts a stray sound and the quiet after it away (BUG-259).
      const pause = check?.speech ? longestPause(samples, 24000, check.speech.start, check.speech.end) : measure.longestPause
      const problems: string[] = []
      const notes: string[] = []
      if (measure.clipped > 0) problems.push(`clips (${measure.clipped} samples at full scale)`)
      if (pause > MAX_PAUSE) problems.push(`a ${round(pause)} s pause inside`)
      if (check && check.match < MATCH_PASS) problems.push(`Whisper heard ${Math.round(check.match * 100)}% of the words as written`)
      if (!check) notes.push('not checked by Whisper')
      if (wps < paceBand[0] || wps > paceBand[1]) notes.push(`pace ${round(wps)} words/s, outside ${paceBand[0]}–${paceBand[1]}`)
      const take: TakeRecord = {
        seed, seconds: round(measure.seconds), speechSeconds: round(speech), wps: round(wps), match: check ? round(check.match, 3) : null,
        matchModel, heard: check?.heard ?? null, peakDbfs: round(measure.peakDbfs, 1), clipped: measure.clipped,
        longestPause: round(pause), tookSeconds: took, audioSeconds: audio, problems, notes
      }
      entry.takes.push(take)
      entry.tries = entry.takes.length
      entry.spoken = null
      const best = entry.takes.reduce((winner, candidate) => (score(candidate) < score(winner) ? candidate : winner))
      if (best === take) await copyWithRetry(wav, narrationFile(paragraph.id))
      Object.assign(entry, { seed: best.seed, seconds: best.seconds, wps: best.wps, match: best.match })
      const keptNote = best !== take ? `kept the take with seed ${best.seed}` : null
      if (!best.problems.length) {
        entry.status = best.notes.length ? 'noted' : 'passed'
        entry.note = [...best.notes, keptNote].filter(Boolean).join('; ') || null
      } else if (triesUsed(entry)) {
        entry.status = 'failed'
        entry.note = `still ${best.problems.join(', ')} after ${entry.takes.length - 1} retries; kept seed ${best.seed}`
      } else {
        entry.status = 'todo'
        entry.note = `retry ${entry.takes.length} next: ${problems.join(', ')}`
      }
      await saveManifest()
      const tryLabel = entry.takes.length > 1 ? ` retry ${entry.takes.length - 1}` : ''
      const verdict = entry.status === 'todo' ? ` needs a retry (${problems.join(', ')})` : ' done'
      progress(`${paragraph.id}${tryLabel}${verdict}, ${settled()} of ${total} · ${timeLeft()}`)
    }

    /** One speak.py process for every paragraph that needs a take with this seed; the model loads once. */
    const speakRound = async (seed: number, group: VoiceParagraph[]): Promise<{ completed: number; stderr: string }> => {
      const items: { text: string; out: string }[] = []
      const pieceOwner = new Map<string, { paragraph: VoiceParagraph; index: number }>()
      for (const paragraph of group) {
        paragraph.pieces.forEach((piece, index) => {
          const out = resolve(takesFolder, paragraph.pieces.length > 1 ? `${paragraph.id}-s${seed}-${index + 1}.wav` : `${paragraph.id}-s${seed}.wav`)
          rmSync(out, { force: true })
          items.push({ text: piece, out })
          pieceOwner.set(out.toLowerCase(), { paragraph, index })
        })
      }
      const job: Record<string, unknown> = { model: setup.narrator, language, seed, items }
      if (setup.designOnly) job.instruct = setup.instruct
      else Object.assign(job, { ref_audio: resolve(refWav), ref_text: refText })
      const jobsFile = join(work, `jobs-s${seed}.json`)
      writeJsonAtomic(jobsFile, job)
      progress(`Loading ${setup.narrator} for ${group.length === 1 ? group[0].id : `${group.length} paragraphs`}${seed > FIRST_SEED ? ` (retry, seed ${seed})` : ''}, ${settled()} of ${total} · ${timeLeft()}`)

      const finished = new Map<string, { took: number; audio: number; parts: number }>()
      let checks: Promise<void> = Promise.resolve()
      let checkError: unknown = null
      let completed = 0
      const result = await runPython({
        python: setup.python,
        args: [setup.speakScript, '--jobs', jobsFile, ...dtypeArgs()],
        cwd: work,
        env: qwenEnv,
        signal,
        onStderr: (line) => {
          const match = line.match(/^\[(\d+)\/(\d+)\]\s+(p\d{2,3})-s\d+/)
          if (match) progress(`Speaking ${match[3]}${seed > FIRST_SEED ? ` (retry, seed ${seed})` : ''}, ${settled()} of ${total} done · ${timeLeft()}`)
        },
        onJson: (line) => {
          if (typeof line.out !== 'string') return
          // A relative path in speak.py's answer is relative to the folder it ran in.
          const owner = pieceOwner.get(resolve(work, line.out).toLowerCase())
          if (!owner) return
          completed++
          const { paragraph } = owner
          const sofar = finished.get(paragraph.id) ?? { took: 0, audio: 0, parts: 0 }
          sofar.took += typeof line.tookSeconds === 'number' ? line.tookSeconds : 0
          sofar.audio += typeof line.audioSeconds === 'number' ? line.audioSeconds : 0
          sofar.parts += 1
          finished.set(paragraph.id, sofar)
          if (sofar.parts < paragraph.pieces.length) return
          // Saved at once: a stop during the checks keeps the take, and the next run checks it.
          // A failed save never stops the check from being queued.
          manifest.entries[paragraph.id].spoken = { seed, tookSeconds: round(sofar.took, 1), audioSeconds: round(sofar.audio, 2) }
          void saveManifest()
          checks = checks.then(async () => {
            if (checkError || stopped()) return
            try {
              const wav = await joinPieces(paragraph, seed)
              await checkTake(paragraph, seed, wav, round(sofar.took, 1), round(sofar.audio, 2))
            } catch (error) {
              checkError = error
            }
          })
        }
      })
      await checks
      if (result.stopped || stopped()) throw new Error('Stopped')
      if (checkError) throw checkError
      if (result.code !== 0 && completed === 0 && switchToLowMemory(result.stderr)) return speakRound(seed, group)
      if (result.code !== 0 && completed === 0) throw new Blocked(`speak.py stopped with an error: ${lastError(result.stderr)}`)
      return { completed, stderr: result.stderr }
    }

    /** A paragraph spoken in pieces becomes one raw file: each piece trimmed, 0.3 s between them. */
    const joinPieces = async (paragraph: VoiceParagraph, seed: number): Promise<string> => {
      const single = join(takesFolder, `${paragraph.id}-s${seed}.wav`)
      if (paragraph.pieces.length === 1) return single
      const parts: Float32Array[] = []
      for (let index = 0; index < paragraph.pieces.length; index++) {
        const samples = await decode(join(takesFolder, `${paragraph.id}-s${seed}-${index + 1}.wav`), 24000, signal)
        parts.push(trimSpeech(samples, 24000, index === 0 ? 0.3 : LEAD, index === paragraph.pieces.length - 1 ? 0.3 : TAIL, FADE))
      }
      const { samples } = joinSamples(parts, parts.slice(1).map(() => PIECE_GAP), 24000)
      writeWav(single, samples, 24000)
      return single
    }

    if (settled() < total) progress(`${settled()} of ${total} paragraphs done · ${timeLeft()}`)
    // Takes the last run finished speaking but stopped before checking.
    for (const paragraph of script.paragraphs) {
      const entry = manifest.entries[paragraph.id]
      const spoken = entry.spoken
      if (!spoken || entry.status !== 'todo' || spoken.seed !== nextSeed(entry)) continue
      const pieces = paragraph.pieces.length === 1
        ? [join(takesFolder, `${paragraph.id}-s${spoken.seed}.wav`)]
        : paragraph.pieces.map((_, index) => join(takesFolder, `${paragraph.id}-s${spoken.seed}-${index + 1}.wav`))
      if (pieces.every((file) => existsSync(file))) await checkTake(paragraph, spoken.seed, await joinPieces(paragraph, spoken.seed), spoken.tookSeconds, spoken.audioSeconds)
      else entry.spoken = null
    }
    while (script.paragraphs.some(needsTake)) {
      const pending = script.paragraphs.filter(needsTake)
      const seed = Math.min(...pending.map((paragraph) => nextSeed(manifest.entries[paragraph.id])))
      const group = pending.filter((paragraph) => nextSeed(manifest.entries[paragraph.id]) === seed)
      const before = takeCount()
      const spoke = await speakRound(seed, group)
      // A round that adds no take (a path speak.py did not report, a paragraph that crashed) would repeat for ever.
      if (takeCount() === before) {
        throw new Blocked(`Qwen3-TTS finished without making a usable take for ${group.map((paragraph) => paragraph.id).join(', ')}. Its last output: ${lastLines(spoke.stderr)}`)
      }
    }
    const rtf = measuredRtf()
    report.rtf = rtf === null ? null : round(rtf, 1)
    report.paragraphs = script.paragraphs.map((paragraph) => ({ paragraph, entry: manifest.entries[paragraph.id] }))

    // ---- 4. Join --------------------------------------------------------------------------------------------
    progress('Finding the first and last word of every paragraph')
    const takesList = join(work, 'extent-input.json')
    writeJsonAtomic(takesList, script.paragraphs.map((paragraph) => ({ id: paragraph.id, wav: narrationFile(paragraph.id), words: paragraph.written })))
    const extent = await runPython({
      python: enginePython,
      args: [voiceTools, 'extent', takesList, '--model', setup.whisper.small, '--language', setup.whisper.language],
      cwd: work, env: whisperEnv, signal
    })
    if (extent.stopped) return interruptedOutcome(context)
    const spoken = readExtents(extent.json[0])
    const unfound = script.paragraphs.filter((paragraph) => !spoken.has(paragraph.id)).map((paragraph) => paragraph.id)
    if (extent.code !== 0) report.notes.push(`Finding the first and last words stopped early: ${lastError(extent.stderr)}`)
    if (unfound.length) report.notes.push(`The words of ${unfound.join(', ')} could not be found in the sound for certain, so ${unfound.length === 1 ? 'it was' : 'they were'} trimmed by loudness alone. Listen for a stray sound at the start.`)

    progress('Joining the paragraphs')
    const rate = 48000
    const parts: Float32Array[] = []
    const gaps: number[] = []
    for (const [index, paragraph] of script.paragraphs.entries()) {
      const samples = await decode(narrationFile(paragraph.id), rate, signal)
      const byWords = trimSpeech(samples, rate, LEAD, TAIL, FADE, spoken.get(paragraph.id) ?? null)
      const stray = (trimSpeech(samples, rate, LEAD, TAIL, FADE).length - byWords.length) / rate
      if (stray >= STRAY_SECONDS) report.strays.push({ id: paragraph.id, seconds: round(stray) })
      parts.push(byWords)
      const next = script.paragraphs[index + 1]
      if (next) gaps.push(next.chapterIndex === paragraph.chapterIndex ? GAP_IN_CHAPTER : GAP_BETWEEN_CHAPTERS)
    }
    const joined = joinSamples(parts, gaps, rate)
    const ranges: ParagraphRange[] = script.paragraphs.map((paragraph, index) => ({
      id: paragraph.id,
      chapter: paragraph.chapter,
      start: round(joined.offsets[index] / rate),
      end: round((joined.offsets[index] + parts[index].length) / rate)
    }))
    const pre = join(work, 'narration-pre.wav')
    writeWav(pre, joined.samples, rate)

    // ---- 6. Level (before the word times, which are read from the final file) -----------------------------------
    progress('Levelling the narration to −16 LUFS')
    const levelled = join(work, 'narration-level.wav')
    const loudness = await level(pre, levelled, TARGET_LUFS, CEILING_DBTP, signal)
    const narrationWav = join(folder, 'audio', 'narration.wav')
    // The old word times and chapter cuts belong to the old narration: gone before it is replaced, so a
    // later step that blocks never leaves them behind.
    rmSync(join(folder, 'audio', 'words.json'), { force: true })
    rmSync(join(folder, 'video', 'chapters.json'), { force: true })
    await moveIntoPlace(levelled, narrationWav)
    await writeJsonAtomicAsync(join(folder, 'audio', 'paragraphs.json'), ranges)
    const probeOut = await runFfmpeg(['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', narrationWav], signal, 'ffprobe')
    const narrationSeconds = Number(probeOut.stdout.toString('utf8').trim()) || joined.samples.length / rate
    report.join = { seconds: round(narrationSeconds), lufs: loudness.lufs, truePeak: loudness.truePeak, gapInChapter: GAP_IN_CHAPTER, gapBetweenChapters: GAP_BETWEEN_CHAPTERS, lead: LEAD, tail: TAIL }

    // ---- 5. Word timings ------------------------------------------------------------------------------------
    progress('Word timings: transcribing the narration with Whisper')
    const alignInput = join(work, 'align-input.json')
    writeJsonAtomic(alignInput, script.paragraphs.map((paragraph, index) => ({ id: paragraph.id, start: ranges[index].start, end: ranges[index].end, words: paragraph.words })))
    const wordsOut = join(work, 'words.json')
    rmSync(wordsOut, { force: true })
    const aligned = await runPython({
      python: enginePython,
      args: [voiceTools, 'align', narrationWav, alignInput, wordsOut, '--model', setup.whisper.small, '--language', setup.whisper.language],
      cwd: work, env: whisperEnv, signal
    })
    if (aligned.stopped) return interruptedOutcome(context)
    const summary = aligned.json[0]
    if (aligned.code !== 0 || !summary || typeof summary.words !== 'number') {
      return blocked(`Word timings failed: ${text(summary?.error) ?? lastError(aligned.stderr)}`)
    }
    const words = readJson(wordsOut, 16 * 1024 * 1024)
    const wordProblems = checkWords(words, script.paragraphs, ranges)
    if (wordProblems.length) return blocked(`The word timings didn’t line up with the script: ${wordProblems.join('; ')}.`)
    await copyAtomic(wordsOut, join(folder, 'audio', 'words.json'))
    const wordList = words as WordTime[]
    const byTranscript = Array.isArray(summary.fromTranscript) ? summary.fromTranscript.filter((id): id is string => typeof id === 'string') : []
    const unmatchedShare = typeof summary.unmatchedShare === 'number' ? summary.unmatchedShare : 0
    report.words = {
      total: wordList.length,
      exact: typeof summary.exact === 'number' ? summary.exact : null,
      fuzzy: typeof summary.fuzzy === 'number' ? summary.fuzzy : null,
      placed: typeof summary.placed === 'number' ? summary.placed : 0,
      unmatched: typeof summary.unmatched === 'number' ? summary.unmatched : null,
      unmatchedShare,
      fuzzyWords: Array.isArray(summary.fuzzyWords) ? summary.fuzzyWords as string[][] : [],
      missed: Array.isArray(summary.missed) ? summary.missed as string[][] : [],
      lastWordEnd: wordList.length ? wordList[wordList.length - 1].end : null,
      byTranscript
    }
    if (unmatchedShare > 0.03) report.notes.push(`${Math.round(unmatchedShare * 1000) / 10}% of the script's words could not be matched to the transcript; their times are shared out between their neighbours.`)
    const lastEnd = report.words.lastWordEnd ?? 0
    if (narrationSeconds - lastEnd > 0.5) report.notes.push(`The last word ends ${round(narrationSeconds - lastEnd)} s before the end of narration.wav (more than 0.5 s).`)

    // ---- 7. Chapter cuts ------------------------------------------------------------------------------------
    progress('Cutting chapters on whole frames')
    // A vertical short ends 0.5 s after its last word; every other video 2 s, as before (shorts plan D2).
    const cuts = chapterCuts(script.chapters, wordList, narrationSeconds, tailSilenceFor(project.format))
    if (cuts.problems.length) return blocked(`The chapter cuts didn’t check out: ${cuts.problems.join('; ')}.`)
    await writeJsonAtomicAsync(join(folder, 'video', 'chapters.json'), cuts.file)
    report.chapters = cuts.file

    if (target) {
      const off = (narrationSeconds - target) / target
      // A short's lengths are said in seconds ("45 s", not "0.8 min"); a 16:9 video's note is unchanged.
      const length = (seconds: number): string => (project.format === 'vertical' ? `${Math.round(seconds)} s` : `${round(seconds / 60, 1)} min`)
      if (Math.abs(off) > 0.1) report.notes.push(`The narration is ${length(narrationSeconds)} against a ${length(target)} target (${off > 0 ? '+' : ''}${Math.round(off * 100)}%). Nothing was padded or retried; the script may need trimming.`)
    }
    report.status = 'done'
    report.outputs = [
      ...script.paragraphs.map((paragraph) => `audio/narration/${paragraph.id}.wav`),
      'audio/narration/manifest.json', 'audio/narration.wav', 'audio/paragraphs.json', 'audio/words.json', 'video/chapters.json',
      ...(report.designed ? ['style/voice/ref.wav', 'style/voice/ref.txt'] : []),
      'logs/voice.json', 'logs/voice.md'
    ]
    writeVoiceLogs(folder, report)
    const failed = script.paragraphs.filter((paragraph) => manifest.entries[paragraph.id].status === 'failed').length
    // Round the whole length first, so 299.6 s reads 5:00, never 4:60.
    const wholeSeconds = Math.round(narrationSeconds)
    onProgress({ done: total, total, label: `Narration ready: ${Math.floor(wholeSeconds / 60)}:${String(wholeSeconds % 60).padStart(2, '0')}${failed ? ` · ${failed} paragraph${failed === 1 ? '' : 's'} still failing checks` : ''}` })
    return outcome('done')
  } catch (error) {
    if (stopped()) return interruptedOutcome(context)
    if (error instanceof Blocked) return blocked(error.message)
    const message = error instanceof Error ? error.message : String(error)
    return blocked(`The voice task failed: ${message.slice(0, 400)}`)
  }
}
