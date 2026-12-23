import type { ApplyStylePreview } from '../../shared/longform-style-chat'

/** What "Check what changes" was asked about. */
export interface ApplyQuestion { style: string; videoId: string }

/** An answer that belongs to one question. Only it says what Apply changes, never what is picked now (BUG-214). */
export interface AnsweredPreview extends ApplyQuestion { preview: ApplyStylePreview }

/** The answer with its question, or null when another style or video was picked while it was being worked out. */
export function answerFor(asked: ApplyQuestion, now: ApplyQuestion, preview: ApplyStylePreview): AnsweredPreview | null {
  return asked.style === now.style && asked.videoId === now.videoId ? { ...asked, preview } : null
}
