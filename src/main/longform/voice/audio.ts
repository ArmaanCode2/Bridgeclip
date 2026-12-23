import { randomUUID } from 'crypto'
import { spawn } from 'child_process'
import { closeSync, openSync, readSync, renameSync, rmSync, statSync } from 'fs'
import { flushFileAsync, writeFlushed } from '../../durable-file'
import { resolveBinary } from '../../tools'
import { easeOn } from '../pc-limit'

/**
 * Audio measuring and joining for the voice task, with BridgeClip's own ffmpeg: decode to float
 * samples, measure speech, pauses and peaks, trim and join paragraphs, and level the result.
 * Thresholds follow the sample's checks (`.work/vlib.py`): 20 ms frames, sound above −45 dB for
 * 60 ms starts speech, and a pause is quieter than −40 dB.
 */

const FRAME_SECONDS = 0.02
const SPEECH_DB = -45
const PAUSE_DB = -40
const CLIP_LEVEL = 0.999
const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000

export interface AudioMeasure {
  seconds: number
  /** Where speech starts and ends in the file. */
  speechStart: number
  speechEnd: number
  peakDbfs: number
  /** Samples at full scale. */
  clipped: number
  /** The longest pause between speechStart and speechEnd. */
  longestPause: number
}

/** Runs ffmpeg and returns stdout. Stops with the signal. */
export function runFfmpeg(args: string[], signal?: AbortSignal, binary: 'ffmpeg' | 'ffprobe' = 'ffmpeg'): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Stopped'))
    const child = spawn(resolveBinary(binary), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    easeOn(child)
    const chunks: Buffer[] = []
    let stderr = ''
    const stop = (): void => { child.kill() }
    const timer = setTimeout(stop, FFMPEG_TIMEOUT_MS)
    signal?.addEventListener('abort', stop, { once: true })
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-64 * 1024) })
    child.once('error', (error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) return reject(new Error('Stopped'))
      if (code !== 0) return reject(new Error(`${binary} failed: ${stderr.trim().split(/\r?\n/).slice(-3).join(' ')}`))
      resolve({ stdout: Buffer.concat(chunks), stderr })
    })
  })
}

/** Mono float samples at `rate`. */
export async function decode(file: string, rate: number, signal?: AbortSignal): Promise<Float32Array> {
  const { stdout } = await runFfmpeg(['-v', 'error', '-nostdin', '-i', file, '-f', 'f32le', '-ac', '1', '-ar', String(rate), '-'], signal)
  const samples = new Float32Array(Math.floor(stdout.length / 4))
  for (let i = 0; i < samples.length; i++) samples[i] = stdout.readFloatLE(i * 4)
  return samples
}

function frameDb(samples: Float32Array, rate: number): Float64Array {
  const size = Math.round(rate * FRAME_SECONDS)
  const count = Math.floor(samples.length / size)
  const db = new Float64Array(count)
  for (let f = 0; f < count; f++) {
    let sum = 0
    for (let i = f * size; i < (f + 1) * size; i++) sum += samples[i] * samples[i]
    db[f] = 20 * Math.log10(Math.sqrt(sum / size + 1e-12) + 1e-12)
  }
  return db
}

/** First and last 60 ms run of sound, so single clicks don't count as speech. */
function speechExtent(db: Float64Array): { start: number; end: number } | null {
  let first = -1
  let last = -1
  for (let f = 0; f + 2 < db.length; f++) {
    if (db[f] > SPEECH_DB && db[f + 1] > SPEECH_DB && db[f + 2] > SPEECH_DB) {
      if (first < 0) first = f
      last = f
    }
  }
  return first < 0 ? null : { start: first * FRAME_SECONDS, end: (last + 3) * FRAME_SECONDS }
}

function quietestRun(db: Float64Array, start: number, end: number): number {
  let longest = 0
  let run = 0
  for (let f = Math.max(0, Math.floor(start / FRAME_SECONDS)); f < Math.min(db.length, Math.floor(end / FRAME_SECONDS)); f++) {
    run = db[f] < PAUSE_DB ? run + 1 : 0
    if (run > longest) longest = run
  }
  return longest * FRAME_SECONDS
}

export function measureSamples(samples: Float32Array, rate: number): AudioMeasure {
  const seconds = samples.length / rate
  let peak = 0
  let clipped = 0
  for (const value of samples) {
    const level = Math.abs(value)
    if (level > peak) peak = level
    if (level >= CLIP_LEVEL) clipped++
  }
  const db = frameDb(samples, rate)
  const extent = speechExtent(db) ?? { start: 0, end: seconds }
  return {
    seconds,
    speechStart: extent.start,
    speechEnd: Math.min(seconds, extent.end),
    peakDbfs: peak > 0 ? 20 * Math.log10(peak) : -120,
    clipped,
    longestPause: quietestRun(db, extent.start, extent.end)
  }
}

/** The longest quiet stretch between two moments of the sound, in seconds. */
export function longestPause(samples: Float32Array, rate: number, start: number, end: number): number {
  return quietestRun(frameDb(samples, rate), start, end)
}

export async function measureFile(file: string, signal?: AbortSignal): Promise<AudioMeasure> {
  return measureSamples(await decode(file, 24000, signal), 24000)
}

/** A 16-bit mono PCM WAV, written atomically with non-finite samples coerced to 0. */
export function writeWav(file: string, samples: Float32Array, rate: number): void {
  const data = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i]
    const value = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0
    data.writeInt16LE(Math.round(value < 0 ? value * 32768 : value * 32767), i * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    writeFlushed(temp, Buffer.concat([header, data]))
    renameSync(temp, file)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

/**
 * Speech only, with `lead` seconds kept before and `tail` after, and short fades at both ends. Loudness
 * alone takes a stray sound or a hiss for speech, so `words` (where the words were found in the sound)
 * narrows it when it is known.
 */
export function trimSpeech(samples: Float32Array, rate: number, lead: number, tail: number, fade: number, words: { start: number; end: number } | null = null): Float32Array {
  const measure = measureSamples(samples, rate)
  const start = words ? Math.max(measure.speechStart, words.start) : measure.speechStart
  const end = words && words.end > start ? Math.min(measure.speechEnd, words.end) : measure.speechEnd
  const from = Math.max(0, Math.floor((start - lead) * rate))
  const to = Math.min(samples.length, Math.ceil((end + tail) * rate))
  const out = samples.slice(from, Math.max(from, to))
  const fadeSamples = Math.min(Math.floor(fade * rate), Math.floor(out.length / 2))
  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples
    out[i] *= gain
    out[out.length - 1 - i] *= gain
  }
  return out
}

export function joinSamples(parts: Float32Array[], gaps: number[], rate: number): { samples: Float32Array; offsets: number[] } {
  const gapSamples = gaps.map((gap) => Math.round(gap * rate))
  const total = parts.reduce((sum, part) => sum + part.length, 0) + gapSamples.reduce((sum, gap) => sum + gap, 0)
  const samples = new Float32Array(total)
  const offsets: number[] = []
  let at = 0
  parts.forEach((part, index) => {
    if (index > 0) at += gapSamples[index - 1] ?? 0
    offsets.push(at)
    samples.set(part, at)
    at += part.length
  })
  return { samples, offsets }
}

export interface Loudness {
  lufs: number
  truePeak: number
}

function loudnormJson(stderr: string): Record<string, unknown> {
  const start = stderr.lastIndexOf('{')
  const end = stderr.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('ffmpeg did not report the loudness.')
  const parsed: unknown = JSON.parse(stderr.slice(start, end + 1))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('ffmpeg returned invalid loudness data.')
  return parsed as Record<string, unknown>
}

function finiteLoudnormField(json: Record<string, unknown>, key: string): number {
  const value = json[key]
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return NaN
    if (/^-inf(?:inity)?$/i.test(trimmed)) return -Infinity
    if (/^\+?inf(?:inity)?$/i.test(trimmed)) return Infinity
    return Number(trimmed)
  }
  return NaN
}

export async function measureLoudness(file: string, signal?: AbortSignal): Promise<Loudness> {
  const { stderr } = await runFfmpeg(['-hide_banner', '-nostdin', '-i', file, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'], signal)
  const json = loudnormJson(stderr)
  const lufsValue = finiteLoudnormField(json, 'input_i')
  const peakValue = finiteLoudnormField(json, 'input_tp')
  if (!Number.isFinite(lufsValue) || !Number.isFinite(peakValue)) {
    const infinite = lufsValue === Infinity || lufsValue === -Infinity || peakValue === Infinity || peakValue === -Infinity
    throw new Error(infinite
      ? 'The audio is silent, so BridgeClip couldn’t measure its loudness.'
      : 'ffmpeg returned invalid loudness data.')
  }
  return { lufs: lufsValue, truePeak: peakValue }
}

const RENAME_RETRY = new Set(['EBUSY', 'EPERM', 'EACCES'])

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (attempt >= 8 || !RENAME_RETRY.has((error as NodeJS.ErrnoException).code ?? '')) throw error
      await new Promise((resolve) => setTimeout(resolve, attempt * 100))
    }
  }
}

/** Two-pass loudnorm to `lufs` with a `truePeak` ceiling, written atomically as 48 kHz 16-bit mono. */
export async function level(input: string, output: string, lufs: number, truePeak: number, signal?: AbortSignal): Promise<Loudness> {
  const target = `I=${lufs}:TP=${truePeak}:LRA=11`
  const first = loudnormJson((await runFfmpeg(['-hide_banner', '-nostdin', '-i', input, '-af', `loudnorm=${target}:print_format=json`, '-f', 'null', '-'], signal)).stderr)
  const i = finiteLoudnormField(first, 'input_i')
  const tp = finiteLoudnormField(first, 'input_tp')
  const lra = finiteLoudnormField(first, 'input_lra')
  const thresh = finiteLoudnormField(first, 'input_thresh')
  const offset = finiteLoudnormField(first, 'target_offset')
  const fields = [i, tp, lra, thresh, offset]
  if (!fields.every(Number.isFinite)) {
    const infinite = fields.some((value) => value === Infinity || value === -Infinity)
    throw new Error(infinite
      ? 'The audio is silent, so BridgeClip couldn’t level it. Check the voice clip and try again.'
      : 'ffmpeg returned invalid loudness data.')
  }
  const measured = [
    `measured_I=${i}`, `measured_TP=${tp}`, `measured_LRA=${lra}`,
    `measured_thresh=${thresh}`, `offset=${offset}`, 'linear=true'
  ].join(':')
  const temp = `${output}.${randomUUID().slice(0, 8)}.tmp.wav`
  try {
    await runFfmpeg(['-hide_banner', '-nostdin', '-y', '-i', input, '-af', `loudnorm=${target}:${measured}`, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', temp], signal)
    const result = await measureLoudness(temp, signal)
    await flushFileAsync(temp)
    await renameWithRetry(temp, output)
    return result
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

/** Length of a PCM WAV from its header, without reading the samples. */
export function wavSeconds(file: string): number | null {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const header = Buffer.alloc(4096)
    const read = readSync(fd, header, 0, header.length, 0)
    if (read < 12 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') return null
    let at = 12
    let byteRate = 0
    while (at + 8 <= read) {
      const id = header.toString('ascii', at, at + 4)
      const size = header.readUInt32LE(at + 4)
      if (id === 'fmt ' && at + 16 <= read) byteRate = header.readUInt32LE(at + 16)
      if (id === 'data') {
        if (!byteRate) return null
        // A streamed WAV may leave the size unset; the file length is the next best thing.
        const bytes = size && size !== 0xffffffff ? size : statSync(file).size - at - 8
        return Math.round((bytes / byteRate) * 100) / 100
      }
      at += 8 + size + (size % 2)
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
