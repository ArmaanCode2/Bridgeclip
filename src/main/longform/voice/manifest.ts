import { join } from 'path'
import { readJson, writeJsonAtomic } from '../json-file'
import type { NarrationParagraphStatus } from '../../../shared/longform-content'

/**
 * audio/narration/manifest.json: what the voice task knows about each paragraph's take, so a
 * stopped run carries on from the next unfinished paragraph and never redoes one that passed.
 */

export interface TakeRecord {
  seed: number
  /** Length of the raw file. */
  seconds: number
  speechSeconds: number
  wps: number
  /** Share of words the transcript heard as written (difflib ratio), 0–1. */
  match: number | null
  /** The Whisper model the match comes from. */
  matchModel: string | null
  heard: string | null
  peakDbfs: number
  clipped: number
  longestPause: number
  /** Generation time and audio length speak.py reported, for the real-time factor. */
  tookSeconds: number
  audioSeconds: number
  /** Reasons for a retry; empty when the take passed. */
  problems: string[]
  /** Pace outside the band and other notes that are never a reason to retry. */
  notes: string[]
}

export interface ManifestEntry {
  /** Hash of the cleaned text the takes were made from. */
  hash: string
  status: NarrationParagraphStatus
  /** Seed of the take in audio/narration/pNN.wav. */
  seed: number | null
  /** Takes made so far (first take plus retries). */
  tries: number
  seconds: number | null
  wps: number | null
  match: number | null
  note: string | null
  takes: TakeRecord[]
  /** Takes there were when a new run was started over: that run may make MAX_TAKES more (BUG-211). */
  redoFrom?: number
  /** A take speak.py finished whose checks hadn't run when the task stopped; checked on the next run. */
  spoken: { seed: number; tookSeconds: number; audioSeconds: number } | null
}

export interface VoiceManifest {
  version: 1
  model: string | null
  /** Fingerprint of what shapes the voice (model, reference clip and words, language, instruct); a change speaks every paragraph again. */
  settings: string | null
  entries: Record<string, ManifestEntry>
}

export function manifestPath(videoFolder: string): string {
  return join(videoFolder, 'audio', 'narration', 'manifest.json')
}

const STATUSES: readonly NarrationParagraphStatus[] = ['todo', 'passed', 'noted', 'failed']

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function spokenTake(raw: unknown): ManifestEntry['spoken'] {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const seed = num(value.seed)
  return seed === null ? null : { seed, tookSeconds: num(value.tookSeconds) ?? 0, audioSeconds: num(value.audioSeconds) ?? 0 }
}

/** Never more than the takes that exist, so a damaged number can't hand out endless tries. */
function redoFrom(item: Record<string, unknown>): number {
  const from = num(item.redoFrom)
  return from !== null && Number.isInteger(from) && from > 0 && Array.isArray(item.takes) ? Math.min(from, item.takes.length) : 0
}

export const FIRST_SEED = 7
/** Tries a paragraph gets in one run: the first take and two retries. */
export const MAX_TAKES = 3

/** The seed of a paragraph's next take. Every take has its own, so a new try never repeats an old one. */
export const nextSeed = (entry: ManifestEntry): number => FIRST_SEED + entry.takes.length

/** Whether the paragraph's tries for this run are used up. */
export const triesUsed = (entry: ManifestEntry): boolean => entry.takes.length >= (entry.redoFrom ?? 0) + MAX_TAKES

/**
 * The person started Voice again: every paragraph that failed its checks gets new tries (BUG-211).
 * Its earlier takes stay, and the best of all of them is kept. Where the new tries begin is saved
 * with it, so Stop and Continue don't hand out more. Returns the ids.
 */
export function retryFailed(manifest: VoiceManifest): string[] {
  const again = Object.entries(manifest.entries).filter(([, entry]) => entry.status === 'failed')
  for (const [, entry] of again) Object.assign(entry, { status: 'todo', redoFrom: entry.takes.length, spoken: null, note: 'spoken again: Voice was started again' })
  return again.map(([id]) => id)
}

export function readManifest(videoFolder: string): VoiceManifest {
  const raw = readJson(manifestPath(videoFolder), undefined, videoFolder)
  const manifest: VoiceManifest = { version: 1, model: null, settings: null, entries: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return manifest
  const value = raw as Record<string, unknown>
  if (typeof value.model === 'string') manifest.model = value.model
  if (typeof value.settings === 'string') manifest.settings = value.settings
  const entries = value.entries && typeof value.entries === 'object' ? value.entries as Record<string, unknown> : {}
  for (const [id, entry] of Object.entries(entries)) {
    if (!/^p\d{2,3}$/.test(id) || !entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    if (typeof item.hash !== 'string' || !STATUSES.includes(item.status as NarrationParagraphStatus)) continue
    manifest.entries[id] = {
      hash: item.hash,
      status: item.status as NarrationParagraphStatus,
      seed: num(item.seed),
      tries: num(item.tries) ?? 0,
      seconds: num(item.seconds),
      wps: num(item.wps),
      match: num(item.match),
      note: typeof item.note === 'string' ? item.note : null,
      takes: Array.isArray(item.takes) ? item.takes.filter((take): take is TakeRecord => !!take && typeof take === 'object' && typeof (take as TakeRecord).seed === 'number') : [],
      ...(redoFrom(item) ? { redoFrom: redoFrom(item) } : {}),
      spoken: spokenTake(item.spoken)
    }
  }
  return manifest
}

export function writeManifest(videoFolder: string, manifest: VoiceManifest): void {
  writeJsonAtomic(manifestPath(videoFolder), manifest)
}
