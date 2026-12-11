import type { ZernioPlatform } from './zernio'
import type { ClipMediaInfo, TikTokCreatorInfo, TikTokPostOptions, YouTubeVisibility } from './zernio-posts'

/** TikTok clips require review before the scheduler can publish them. */
export const AUTOMATION_PLATFORMS = ['instagram', 'youtube', 'twitter', 'facebook', 'linkedin', 'threads', 'tiktok'] as const satisfies readonly ZernioPlatform[]

export interface AutomationTikTokApproval {
  caption: string
  options: TikTokPostOptions
  reviewedAt: string
  fileStamp: { size: number; mtimeMs: number; ino: number }
}

export interface AutomationTikTokReview {
  reviewId: string
  clipPath: string
  caption: string
  media: ClipMediaInfo
  creators: { info: TikTokCreatorInfo; businessConnection: boolean; handle: string }[]
}

export interface AutomationTikTokReviewUpdate {
  reviewId: string
  caption: string
  options: TikTokPostOptions
  previewConfirmed: boolean
}

export interface AutomationAccount {
  accountId: string
  platform: (typeof AUTOMATION_PLATFORMS)[number]
}

export type AutomationContentStatus = 'queued' | 'posting' | 'posted' | 'needs_review'

export interface GeneratedPlatformMetadata {
  platform: AutomationAccount['platform']
  caption: string
  /** YouTube, or Facebook when the clip is posted as a Reel. */
  title: string | null
  tags: string[]
  categoryId: string | null
  /** Threads only. Optional so older saved metadata remains readable. */
  topicTag?: string | null
}

export interface AutomationSourceContext {
  /** Opaque library identity for non-YouTube sources. */
  videoId?: string
  title: string
  description: string
  channel: string
  /** Canonical YouTube URL only; local paths and signed source URLs are never sent. */
  url: string | null
}

export interface MetadataResearch {
  scope?: 'source'
  reused?: boolean
  researchedAt?: string
  status: 'complete' | 'unavailable' | 'skipped'
  summary: string
  sources: { title: string; url: string }[]
}

export const MAX_ENHANCEMENT_GUIDANCE = 2000
/** Longest stored research citation URL, measured after URL normalization. */
export const MAX_RESEARCH_URL = 2048

export interface MetadataEnhancement {
  /** User context and editorial direction used to prepare this draft. */
  guidance?: string
  id: string
  createdAt: string
  platforms: AutomationAccount['platform'][]
  posts: GeneratedPlatformMetadata[]
  source: AutomationSourceContext | null
  research: MetadataResearch
}

export interface AutomationContent {
  /** Suppresses existing warning indicators without changing posting eligibility. */
  warningsAcknowledged?: boolean
  /** Dismisses only the current metadata failure; a new failure resets this. */
  metadataErrorAcknowledged?: boolean
  id: string
  /** Original authorized file, retained when a library clip is copied to the bank. */
  sourceClipPath?: string
  /** Changes only after a person reviews an uncertain post and returns the clip to the queue. */
  postingAttemptId?: string
  fileName: string
  title: string
  caption: string
  /** Speech recognized from this exact bank clip; never inferred from its filename. */
  transcript: string | null
  generatedMetadata: GeneratedPlatformMetadata[] | null
  metadataError?: string | null
  sourceContext?: AutomationSourceContext | null
  /** A pending draft holds this clip from posting until applied or discarded. */
  metadataDraft?: MetadataEnhancement | null
  metadataEnhancement?: MetadataEnhancement | null
  /** The exact TikTok caption and choices approved for this clip; absent in older banks. */
  tiktokApproval?: AutomationTikTokApproval | null
  /** Keeps the last reviewed copy when approval is revoked to reopen the editor. */
  tiktokDraftCaption?: string | null
  status: AutomationContentStatus
  addedAt: string
  postedAt: string | null
  postId: string | null
  error: string | null
}

export interface AutomationSourceGroup {
  sourceType: 'linked' | 'file'
  key: string
  title: string
  contentIds: string[]
}

export interface AutomationBatchResult {
  automations: Automation[]
  completed: number
  skipped: number
  errors: { contentId: string; message: string }[]
}

export interface AutomationReviewResult {
  automations: Automation[]
  outcome: 'queued' | 'submitted' | 'held'
  message: string
}

export interface Automation {
  sourceResearch?: { key: string; createdAt: string; source: AutomationSourceContext; research: MetadataResearch }[]
  id: string
  name: string
  enabled: boolean
  /** Exactly one Zernio profile owns this automation's selected accounts. */
  profileId: string | null
  /** Automations start with manual captions; AI metadata is opt-in. */
  metadataMode: 'ai' | 'manual'
  accounts: AutomationAccount[]
  /** Daily times in the configured IANA time zone, as HH:mm. */
  times: string[]
  timezone: string
  youtubeVisibility: YouTubeVisibility
  youtubeMadeForKids: boolean
  /** Time -> most recent local YYYY-MM-DD that was attempted. */
  lastSlots: Record<string, string>
  content: AutomationContent[]
  createdAt: string
  lastRunAt: string | null
  lastError: string | null
  lastErrorAcknowledged?: boolean
  /**
   * When the schedule took its present form: created, switched on, or given a new time or time zone.
   * A daily time before this moment was never this schedule's to run, so it is not "missed" (BUG-118).
   */
  scheduleSince?: string
  /**
   * Daily posts that did not go out at their time (the computer was asleep, BridgeClip was closed, or
   * the slot was otherwise not run), oldest first, until the warnings are acknowledged (BUG-118).
   */
  missed?: MissedSlot[]
}

/** One daily time on one local date, as the scheduler names it. */
export interface MissedSlot { time: string; date: string }

/** At most this many missed posts are kept per automation; older ones drop off. */
export const MAX_MISSED_SLOTS = 10

export function hasContentWarnings(item: AutomationContent): boolean {
  return !item.warningsAcknowledged && Boolean(item.error || (item.metadataError && !item.metadataErrorAcknowledged) || item.status === 'needs_review')
}

export function hasAutomationWarnings(automation: Automation): boolean {
  return Boolean(automation.lastError && !automation.lastErrorAcknowledged) || Boolean(automation.missed?.length) || automation.content.some(hasContentWarnings)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * The line shown for posts that did not go out. It states no cause: the time may have passed with the
 * computer asleep or BridgeClip closed, but also while a review was pending before a restart.
 */
export function missedText(missed: readonly MissedSlot[]): string {
  const day = ({ date }: MissedSlot): string => `${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1] ?? date.slice(5, 7)}`
  if (missed.length === 1) return `Missed: the ${missed[0].time} post on ${day(missed[0])} did not go out at its scheduled time.`
  return `Missed: ${missed.length} scheduled posts did not go out at their times (${missed.map((slot) => `${slot.time} on ${day(slot)}`).join(', ')}).`
}

export interface AutomationUpdate {
  name: string
  enabled: boolean
  profileId: string | null
  metadataMode: 'ai' | 'manual'
  accounts: AutomationAccount[]
  times: string[]
  timezone: string
  youtubeVisibility: YouTubeVisibility
  youtubeMadeForKids: boolean
}

export function needsTikTokReview(automation: Pick<Automation, 'accounts'>, item: AutomationContent): boolean {
  const targets = automation.accounts.filter((account) => account.platform === 'tiktok')
  return targets.length > 0 && (!item.tiktokApproval?.options.consent ||
    targets.some((target) => !item.tiktokApproval?.options.accounts[target.accountId]?.privacyLevel))
}

export function nextAutomationContent(automation: Pick<Automation, 'accounts' | 'content'>): AutomationContent | undefined {
  // A pending enhanced draft holds only its own clip until it is applied or discarded.
  const ready = automation.content.filter((item) => item.status === 'queued' && !item.metadataDraft && !needsTikTokReview(automation, item))
  // A clip whose last attempt failed waits behind clips that have not, so one
  // clip that cannot be prepared (for example, unverifiable AI metadata) does
  // not stop every later slot. It is retried once nothing else is ready.
  return ready.find((item) => !item.error) ?? ready[0]
}

export function canReorderContent(item: AutomationContent): boolean {
  return item.status === 'queued' && !item.postId
}

export function hasEnhancedMetadata(item: AutomationContent, platforms: readonly AutomationAccount['platform'][]): boolean {
  return Boolean(item.metadataEnhancement && platforms.every((platform) => item.generatedMetadata?.some((post) => post.platform === platform)))
}

/** Reorder only queued slots. Submitted and uncertain items retain their positions. */
export function reorderQueuedContent(content: AutomationContent[], id: string, beforeId: string | null): AutomationContent[] {
  const queue = content.filter(canReorderContent)
  const from = queue.findIndex((item) => item.id === id)
  if (from < 0 || (beforeId !== null && !queue.some((item) => item.id === beforeId))) throw new Error('Only unposted queued clips can be reordered. Refresh the queue and try again.')
  if (id === beforeId) return content
  const [item] = queue.splice(from, 1)
  queue.splice(beforeId === null ? queue.length : queue.findIndex((entry) => entry.id === beforeId), 0, item)
  let index = 0
  return content.map((entry) => canReorderContent(entry) ? queue[index++] : entry)
}

function wallClock(timezone: string): (instant: number) => { time: string; date: string } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23'
  })
  return (instant) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, part.value]))
    return { time: `${parts.hour}:${parts.minute}`, date: `${parts.year}-${parts.month}-${parts.day}` }
  }
}

const minuteOfDay = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
const timeOfMinute = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`

/** The local date and time of an instant in a time zone, as `YYYY-MM-DD/HH:mm`. These compare as text. */
export function localStamp(timezone: string, instant: number): string {
  const { time, date } = wallClock(timezone)(instant)
  return `${date}/${time}`
}

/**
 * Return due local slots, including a short grace period after wake/reopen.
 *
 * When the clocks go forward, the skipped hour's times never show on the wall clock (02:30 on that night
 * in New York). They are due at the first minute after the gap, so that day's post still goes out, once
 * (BUG-118). A jump of up to three hours between two neighbouring minutes is read as such a gap.
 */
export function dueSlots(times: readonly string[], timezone: string, now: number, graceMinutes = 5): { time: string; date: string }[] {
  const clock = wallClock(timezone)
  const wanted = new Set(times)
  const found = new Set<string>()
  const slots: { time: string; date: string }[] = []
  const due = (time: string, date: string): void => {
    const key = `${date}/${time}`
    if (wanted.has(time) && !found.has(key)) { found.add(key); slots.push({ time, date }) }
  }
  let before = clock(now - graceMinutes * 60_000)
  for (let minutesAgo = graceMinutes - 1; minutesAgo >= 0; minutesAgo--) {
    const current = clock(now - minutesAgo * 60_000)
    const from = minuteOfDay(before.time)
    const jump = (minuteOfDay(current.time) - from + 1440) % 1440
    if (jump > 1 && jump <= 180) {
      for (let step = 1; step < jump; step++) {
        const skipped = (from + step) % 1440
        // A skipped minute is on the day the clock landed on, unless the gap began before midnight.
        due(timeOfMinute(skipped), skipped <= minuteOfDay(current.time) ? current.date : before.date)
      }
    }
    due(current.time, current.date)
    before = current
  }
  return slots
}

/**
 * For each daily time, its most recent occurrence that is already past the grace period: today's when
 * the time is that far behind the clock, otherwise yesterday's. What the scheduler compares with the
 * record of what ran, to notice a time that passed with nobody running it (BUG-118).
 */
export function lastPastSlots(times: readonly string[], timezone: string, now: number, graceMinutes = 5): MissedSlot[] {
  const past = wallClock(timezone)(now - graceMinutes * 60_000)
  return times.map((time) => ({ time, date: time <= past.time ? past.date : dayBefore(past.date) }))
}

/** The calendar date before a `YYYY-MM-DD` date. */
export function dayBefore(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10)
}
