import { LONGFORM_TASK_INFO, type LongformTaskChoice, type LongformTaskId } from '../../shared/longform'
import { LANDSCAPE_LENGTHS, SHORT_LENGTHS, type NewVideoRequest, type RunMode, type VideoFormat } from '../../shared/longform-videos'

/** Each frame's lengths, and the one chosen when the frame is picked. */
export const LENGTHS: Record<VideoFormat, { values: string[]; start: string }> = {
  landscape: { values: LANDSCAPE_LENGTHS.map(String), start: '7' },
  vertical: { values: SHORT_LENGTHS.map(String), start: '1' }
}

/** Everything chosen on the New video page before the video exists. */
export interface NewVideoDraft {
  topic: string
  format: VideoFormat
  captions: boolean
  minutes: string
  audience: string
  angle: string
  notes: string
  /** Null: the first style in the list. */
  style: string | null
  newStyleName: string
  /** Null: the style's own voice. */
  voice: string | null
  research: NewVideoRequest['researchMode']
  youtube: boolean
  runMode: RunMode
  autonomous: boolean
  /** Models changed for this video only. */
  models: Partial<Record<LongformTaskId, LongformTaskChoice>>
}

export const EMPTY_VIDEO: NewVideoDraft = {
  topic: '', format: 'landscape', captions: true, minutes: LENGTHS.landscape.start, audience: '', angle: '', notes: '', style: null,
  newStyleName: '', voice: null, research: 'auto', youtube: false, runMode: 'phases', autonomous: false, models: {}
}

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => allowed.find((entry) => entry === value) ?? fallback

/** A kept form, field by field: anything that isn't what this version of the page can show falls back to empty. */
export function videoDraft(raw: unknown): NewVideoDraft {
  if (!raw || typeof raw !== 'object') return EMPTY_VIDEO
  const value = raw as Record<string, unknown>
  const text = (key: 'topic' | 'audience' | 'angle' | 'notes' | 'newStyleName'): string => (typeof value[key] === 'string' ? value[key] : '')
  const flag = (key: 'captions' | 'youtube' | 'autonomous'): boolean => (typeof value[key] === 'boolean' ? value[key] : EMPTY_VIDEO[key])
  const format = pick(value.format, ['landscape', 'vertical'] as const, 'landscape')
  const models: NewVideoDraft['models'] = {}
  for (const { id } of LONGFORM_TASK_INFO) {
    const choice = (value.models as Record<string, unknown> | undefined)?.[id] as LongformTaskChoice | undefined
    if (choice && typeof choice === 'object' && [choice.provider, choice.model, choice.effort].every((part) => typeof part === 'string')) models[id] = choice
  }
  return {
    topic: text('topic'), audience: text('audience'), angle: text('angle'), notes: text('notes'), newStyleName: text('newStyleName'),
    format, minutes: pick(value.minutes, LENGTHS[format].values, LENGTHS[format].start),
    captions: flag('captions'), youtube: flag('youtube'), autonomous: flag('autonomous'),
    style: typeof value.style === 'string' ? value.style : null, voice: typeof value.voice === 'string' ? value.voice : null,
    research: pick(value.research, ['auto', 'imported', 'both'] as const, 'auto'), runMode: pick(value.runMode, ['one-go', 'phases'] as const, 'phases'), models
  }
}

/** Both through videoDraft, so the order of the fields is the same. */
export const isEmptyVideo = (draft: NewVideoDraft): boolean => JSON.stringify(videoDraft(draft)) === JSON.stringify(videoDraft({}))
