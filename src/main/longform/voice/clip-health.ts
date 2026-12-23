import { closeSync, openSync, readSync, statSync } from 'fs'

/**
 * Whether a reference clip is good to clone. A clip that stops while the voice is still speaking, or
 * with a loud background, comes back as a stray sound and a hiss around every paragraph (seen in a
 * finished Short: about 4 s of it). Works on 20 ms steps of mono samples.
 */

const STEP_SECONDS = 0.02
/** A pause is this far under the usual level of the voice. */
const PAUSE_UNDER_SPEECH_DB = 14
/** Clean clips measured 55 dB or more between the voice and the room; the bad one 23. */
const CLEAN_ROOM_DB = 32
/** Under this there is no sound at all: silence a program added, not a quiet room. */
const NO_SOUND_DB = -95
/** The fade in front of such silence, which would hide where the voice was cut. */
const FADE_STEPS = 2
const MAX_CLIP_BYTES = 32 * 1024 * 1024

export interface ClipLevels {
  /** dB per 20 ms. */
  db: Float64Array
  /** The usual level of the voice. */
  speech: number
  /** The level of the quietest moments. */
  room: number
}

export function clipLevels(samples: Float32Array, rate: number): ClipLevels {
  const size = Math.max(1, Math.round(rate * STEP_SECONDS))
  const db = new Float64Array(Math.floor(samples.length / size))
  for (let step = 0; step < db.length; step++) {
    let sum = 0
    for (let i = step * size; i < (step + 1) * size; i++) sum += samples[i] * samples[i]
    db[step] = 10 * Math.log10(sum / size + 1e-10)
  }
  const sorted = Float64Array.from(db).sort()
  const at = (share: number): number => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] : -100)
  return { db, speech: at(0.75), room: at(0.05) }
}

/** The clip without the silence added around it (the Voice Lab adds a quarter of a second): that silence isn't the room. */
function recorded(samples: Float32Array, rate: number): Float32Array {
  const { db } = clipLevels(samples, rate)
  const size = Math.max(1, Math.round(rate * STEP_SECONDS))
  let first = 0
  let last = db.length
  while (first < last && db[first] <= NO_SOUND_DB) first++
  while (last > first && db[last - 1] <= NO_SOUND_DB) last--
  if (db.length - last >= 3) last = Math.max(first, last - FADE_STEPS)
  return samples.subarray(first * size, last === db.length ? samples.length : last * size)
}

/**
 * What is wrong with a clip, in plain words. Empty when it is fine. A clip that starts right on a word isn't
 * listed: a tight cut looks the same as one inside a word, and only the end was found in the made voices.
 */
export function clipProblems(samples: Float32Array, rate: number): string[] {
  const { db, speech, room } = clipLevels(recorded(samples, rate), rate)
  if (db.length < 50) return []
  const loud = speech - PAUSE_UNDER_SPEECH_DB
  const problems: string[] = []
  const last = db.subarray(db.length - 3)
  if (Math.max(...last) > loud) problems.push('The clip stops while the voice is still speaking.')
  if (speech - room < CLEAN_ROOM_DB) problems.push('There is music or noise behind the voice.')
  return problems
}

/** The advice shown beside a clip with problems. */
export function clipAdvice(problems: string[]): string | null {
  if (problems.length === 0) return null
  return `${problems.join(' ')} A narrator made from it can add a stray sound or a hiss to every paragraph. BridgeClip cuts what comes before and after the words; a clean clip that ends in a pause sounds better.`
}

/**
 * The pause nearest to `at` within `reach` seconds, as [start, end], or null. For moving a cut out of a word.
 */
export function pauseNear(levels: ClipLevels, at: number, reach: number, minimum = 0.12): { start: number; end: number } | null {
  const quiet = levels.speech - PAUSE_UNDER_SPEECH_DB
  let best: { start: number; end: number } | null = null
  let distance = Infinity
  for (let i = 0; i < levels.db.length;) {
    if (levels.db[i] >= quiet) { i++; continue }
    let j = i
    while (j < levels.db.length && levels.db[j] < quiet) j++
    const start = i * STEP_SECONDS
    const end = j * STEP_SECONDS
    i = j
    if (end - start < minimum) continue
    const away = at < start ? start - at : at > end ? at - end : 0
    if (away <= reach && away < distance) {
      best = { start, end }
      distance = away
    }
  }
  return best
}

/** Mono samples of a 16-bit PCM WAV (every clip BridgeClip saves is one), or null for anything else. */
export function readPcmWav(file: string): { samples: Float32Array; rate: number } | null {
  let fd: number | undefined
  try {
    const size = statSync(file).size
    if (size < 44 || size > MAX_CLIP_BYTES) return null
    fd = openSync(file, 'r')
    const data = Buffer.alloc(size)
    const read = readSync(fd, data, 0, size, 0)
    if (data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') return null
    let format = 0
    let channels = 0
    let rate = 0
    let bits = 0
    for (let at = 12; at + 8 <= read;) {
      const id = data.toString('ascii', at, at + 4)
      const length = data.readUInt32LE(at + 4)
      const body = at + 8
      if (id === 'fmt ' && body + 16 <= read) {
        format = data.readUInt16LE(body)
        channels = data.readUInt16LE(body + 2)
        rate = data.readUInt32LE(body + 4)
        bits = data.readUInt16LE(body + 14)
      } else if (id === 'data') {
        if ((format !== 1 && format !== 0xfffe) || bits !== 16 || channels < 1 || channels > 8 || rate < 8000) return null
        const frames = Math.floor(Math.min(length, read - body) / (2 * channels))
        const samples = new Float32Array(frames)
        for (let frame = 0; frame < frames; frame++) {
          let sum = 0
          for (let channel = 0; channel < channels; channel++) sum += data.readInt16LE(body + (frame * channels + channel) * 2)
          samples[frame] = sum / channels / 32768
        }
        return { samples, rate }
      }
      at = body + length + (length % 2)
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const known = new Map<string, { key: string; advice: string | null }>()

/** The advice for a saved clip, remembered until the file changes. Null when it is fine or can't be read. */
export function savedClipAdvice(file: string): string | null {
  let key: string
  try {
    const info = statSync(file)
    key = `${info.size}:${info.mtimeMs}`
  } catch {
    return null
  }
  const before = known.get(file)
  if (before?.key === key) return before.advice
  const clip = readPcmWav(file)
  const advice = clip ? clipAdvice(clipProblems(clip.samples, clip.rate)) : null
  if (known.size > 400) known.clear()
  known.set(file, { key, advice })
  return advice
}
