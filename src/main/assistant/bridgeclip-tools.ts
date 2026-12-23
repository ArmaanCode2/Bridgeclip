import { createHash } from 'crypto'
import { lstatSync, readFileSync } from 'fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'path'
import { dialog, shell, type BrowserWindow } from 'electron'
import { CAPTION_PRESETS, CAPTION_PRESET_IDS, DEFAULT_CAPTION_PRESET } from '../../shared/caption-presets'
import { DURATION_IDS, DURATION_OPTIONS, VIDEO_SPEED_OPTIONS, CLIP_REQUEST_MAX_CHARS } from '../../shared/job-contract'
import type { ClipJobRequest, JobSnapshot } from '../../shared/jobs'
import { isActiveJobStatus } from '../../shared/jobs'
import { parseJobOutput, type JobOutput } from '../../shared/job-output'
import type { Automation, AutomationContent, AutomationUpdate } from '../../shared/automations'
import { AUTOMATION_PLATFORMS, nextAutomationContent, reorderQueuedContent } from '../../shared/automations'
import type { CandidateEdit } from '../../shared/clip-editor'
import { defaultCaption, defaultFacebookFormat, isValidTimeZone, scheduleError, youtubeTitleFor, type PostClipRequest, type PostRecord } from '../../shared/zernio-posts'
import { parsePostClipRequest } from '../zernio/posts-payload'
import { isPostableAccount, ZERNIO_PLATFORM_NAMES, type ZernioAccount, type ZernioPlatform } from '../../shared/zernio'
import { DEFAULT_OUTPUT_DIRECTORY, loadSettings, publicSettings, savePublicSettings, vocabularyTerms } from '../settings-store'
import { assertLibraryFolder, clipsInRun, getJobHistory, getJobOutput } from '../file-manager'
import { cancelTrackedJob, getJob, listJobs, liveJobIds, onJobUpdate } from '../job-manager'
import { startClipJobRequest } from '../job-start'
import { setupInputFromSettings } from '../job-gates'
import { AI_PROVIDER_LABELS, GEMINI_DECISION_MODELS, setupGaps } from '../../shared/providers'
import { authorizeMedia, isWebUrl } from '../security'
import { getYouTubePreview } from '../youtube-preview'
import { resolveBinary } from '../tools'
import { findYouTubeVideos, ytDlpRunner } from './youtube-discovery'
import { deleteLibraryClips, deleteLibraryRun, setLibraryFavorite, setLibraryPosted } from '../library-management'
import { libraryPostingStatus } from '../library-posting'
import { inspectEdits } from '../edit-inspector'
import { openEditor, runEditor, saveEditor } from '../clip-editor'
import {
  addLibraryClipsToAutomation,
  createAutomation,
  deleteAutomation,
  listAutomations,
  removeAutomationContent,
  reorderAutomationContent,
  runAutomation,
  automationBusy,
  updateAutomation,
  updateAutomationContent
} from '../automations'
import { getZernioOverview, readCachedOverview } from '../zernio/service'
import { cancelPost, listPosts, probeClipForPosting, publishClip, refreshPosts, releaseAttempt, reschedulePost, retryPost } from '../zernio/posts'
import { logger } from '../logger'
import { AssistantToolError, type AssistantToolSpec } from './tool-types'

/** How the Gemini Decision review runs, in words: alone in Automatic runs with Jev off, after the AI review otherwise. */
function decisionReviewLabel(model: string, jev: boolean): string {
  const name = model === 'both' ? 'Gemini Decision 2 (Decision 1 when its day is used, none once both are)'
    : GEMINI_DECISION_MODELS.find((option) => option.id === model)?.label ?? 'Gemini Decision'
  return jev ? `${name} after the AI review` : `${name}: the only review in Automatic runs, after the AI review in Review & edit`
}
export type DataScope = 'library' | 'automations' | 'posts' | 'settings' | 'accounts'
export type AppPage = 'clip' | 'library' | 'jobs' | 'accounts' | 'posts' | 'automations' | 'settings'

export interface ToolHost {
  getMainWindow: () => BrowserWindow | null
  /** Tell the window that main-side data changed, so open pages reload it. */
  dataChanged: (scope: DataScope) => void
  /** Show a page (and optionally a Library run) in the window. */
  navigate: (page: AppPage, runDir?: string) => void
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ID_PATTERN = '^[A-Za-z0-9_-]{1,64}$'

const runIdProperty = { type: 'string', description: 'A Library run id: the runId from list_library_runs, or a jobId (they are the same).', pattern: UUID.source }
const clipIndexProperty = { type: 'integer', minimum: 0, maximum: 999, description: 'clipIndex from get_library_run.' }

function object(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false }
}

function seconds(ms: number | null | undefined): number | null {
  return typeof ms === 'number' && Number.isFinite(ms) ? Math.round(ms / 100) / 10 : null
}

function libraryPath(runId: unknown): string {
  if (typeof runId !== 'string' || !UUID.test(runId)) throw new AssistantToolError('runId must be a run id from list_library_runs.')
  return join(loadSettings().outputDirectory, runId)
}

/** Source shown to the agent: links as-is, local files by name only. */
function sourceLabel(source: string): string {
  return isWebUrl(source) ? source : basename(source)
}

function jobView(job: JobSnapshot): Record<string, unknown> {
  return {
    jobId: job.id,
    runId: job.id,
    status: job.status,
    active: isActiveJobStatus(job.status),
    percent: Math.round(job.percent),
    step: job.step,
    source: sourceLabel(job.request.videoUrl),
    workflow: job.request.workflow ?? 'automatic',
    clipsDone: job.clipsDone,
    clipsTotal: job.clipsTotal,
    error: job.error,
    errorHint: job.errorHint,
    queuedAt: job.queuedAt,
    finishedAt: job.finishedAt,
    ...(job.output ? { videoTitle: job.output.source_video_title, clipCount: job.output.total_clips } : {})
  }
}

function clipView(clip: JobOutput['clips'][number]): Record<string, unknown> {
  return {
    clipIndex: clip.clip_index,
    title: clip.summary || `Clip ${clip.clip_index + 1}`,
    durationSeconds: seconds(clip.duration_ms),
    sourceStartSeconds: seconds(clip.start_time_ms),
    sourceEndSeconds: seconds(clip.end_time_ms),
    viralityScore: clip.virality_score,
    tags: clip.tags,
    layout: clip.layout_type
  }
}

async function runOutput(runId: unknown): Promise<{ path: string; output: JobOutput }> {
  const path = libraryPath(runId)
  const output = await getJobOutput(path, loadSettings().outputDirectory)
  if (!output) throw new AssistantToolError('That run has no finished clips in the Library (it may have failed, been deleted, or still be running).')
  return { path, output }
}

function clipFile(clip: JobOutput['clips'][number]): string {
  return clip.s3_url.startsWith('file://') ? clip.s3_url.slice('file://'.length) : clip.s3_url
}

function automationView(automation: Automation, includeContent = true): Record<string, unknown> {
  const counts = { queued: 0, posting: 0, posted: 0, needs_review: 0 }
  for (const item of automation.content) counts[item.status] += 1
  return {
    automationId: automation.id,
    name: automation.name,
    enabled: automation.enabled,
    profileId: automation.profileId,
    metadataMode: automation.metadataMode,
    accounts: automation.accounts,
    times: automation.times,
    timezone: automation.timezone,
    youtubeVisibility: automation.youtubeVisibility,
    youtubeMadeForKids: automation.youtubeMadeForKids,
    counts,
    lastRunAt: automation.lastRunAt,
    lastError: automation.lastError,
    ...(includeContent ? {
      content: automation.content.slice(0, 60).map((item) => ({
        contentId: item.id,
        title: item.title,
        caption: item.caption.length > 300 ? `${item.caption.slice(0, 299)}…` : item.caption,
        status: item.status,
        addedAt: item.addedAt,
        postedAt: item.postedAt,
        error: item.error,
        hasPendingDraft: Boolean(item.metadataDraft)
      })),
      ...(automation.content.length > 60 ? { contentNote: `Showing the first 60 of ${automation.content.length} clips.` } : {})
    } : {})
  }
}

/** runAutomation returns without posting while another task holds the automation, which may be its own scheduled post (BUG-075). */
const AUTOMATION_BUSY = 'This automation is busy with another task, which may be its scheduled post. Nothing was posted by this request; check the automation, and try again when it has finished.'

function findAutomation(id: unknown): Automation {
  const automation = listAutomations().find((item) => item.id === id)
  if (!automation) throw new AssistantToolError('No automation with that automationId. Call list_automations.')
  return automation
}

function postView(post: PostRecord): Record<string, unknown> {
  return {
    postId: post.id,
    clipTitle: post.clipTitle,
    status: post.status,
    scheduledFor: post.scheduledFor,
    timezone: post.timezone,
    createdAt: post.createdAt,
    error: post.error,
    targets: post.targets.map((target) => ({ platform: target.platform, handle: target.handle, status: target.status, url: target.url, error: target.error }))
  }
}

async function socialAccounts(): Promise<ZernioAccount[]> {
  if (!loadSettings().zernioApiKey) throw new AssistantToolError('No Zernio key is saved. The user can connect social accounts in Accounts (Zernio key in Settings).')
  try {
    return (await getZernioOverview()).accounts
  } catch (error) {
    const cached = readCachedOverview()
    if (cached) return cached.accounts
    throw error
  }
}

function accountLabel(account: ZernioAccount): string {
  const name = account.username ? `@${account.username.replace(/^@/, '')}` : account.displayName ?? account.id
  return `${ZERNIO_PLATFORM_NAMES[account.platform as ZernioPlatform] ?? account.platform} ${name}`
}

/**
 * One posting attempt per clip and set of accounts, not per call (BUG-014). Zernio's double-post
 * guard is tied to the attempt: a repeat after a post Zernio didn't confirm replays the same request,
 * or is refused with "check your Zernio dashboard", instead of uploading and posting a second time.
 */
function postAttemptId(clipPath: string, targets: readonly { accountId: string }[]): string {
  const key = JSON.stringify([clipPath, targets.map((target) => target.accountId).sort()])
  return `assistant-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`
}

/** A time a card can show, or an error saying what the tool was given instead. */
function checkedSchedule(scheduleAt: unknown, timezone: unknown, uploadedAt?: number): { scheduledFor: string; timezone: string } {
  const zone = typeof timezone === 'string' ? timezone : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const at = Date.parse(String(scheduleAt))
  if (!Number.isFinite(at)) {
    throw new AssistantToolError(`“${String(scheduleAt)}” isn’t a date and time BridgeClip can read. Use ISO 8601, e.g. 2026-10-02T09:00:00-04:00.`)
  }
  if (!isValidTimeZone(zone)) throw new AssistantToolError(`“${zone}” isn’t a time zone. Use an IANA name such as America/New_York.`)
  // The window the post itself enforces, checked before a card asks about a time it would refuse.
  const outside = scheduleError(at, Date.now(), uploadedAt)
  if (outside) throw new AssistantToolError(outside)
  return { scheduledFor: String(scheduleAt), timezone: zone }
}

/** A scheduled time in its own zone, and on this computer when the clock differs. */
function scheduleText(scheduledFor: string, timezone: string): string {
  const at = new Date(Date.parse(scheduledFor))
  const format = (zone?: string): string => at.toLocaleString('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  const zoned = format(timezone)
  const local = format()
  return zoned === local ? `${zoned} (${timezone})` : `${zoned} (${timezone}), ${local} on this computer`
}

interface PreparedPost {
  request: PostClipRequest
  title: string
  accountLabels: string[]
  /** How the Facebook format was settled: given in the call, measured from the clip, or a fallback when the clip couldn't be measured. */
  facebookChoice: 'given' | 'measured' | 'unmeasured' | null
}

/**
 * The request each post_clip card was built from, kept for the post: what goes out is exactly what
 * the card showed, and the card's fingerprint guards what it was built from (BUG-074).
 */
const preparedPosts = new WeakMap<Record<string, unknown>, PreparedPost>()

/**
 * The request post_clip sends, built the same way for its approval card and for the post, so the
 * card lists exactly what goes out (BUG-074). The card rests on postFingerprint: what this reads
 * can't change between the card and the post without voiding the Allow.
 */
async function preparePost(input: Record<string, unknown>): Promise<PreparedPost> {
  const { output } = await runOutput(input.runId)
  const clip = output.clips.find((item) => item.clip_index === input.clipIndex)
  if (!clip) throw new AssistantToolError('No clip with that clipIndex in this run.')
  const accounts = await socialAccounts()
  const chosen = (input.accountIds as string[]).map((id) => {
    const account = accounts.find((item) => item.id === id)
    if (!account) throw new AssistantToolError(`No connected account ${id}. Call list_social_accounts.`)
    if (account.platform === 'tiktok') throw new AssistantToolError('TikTok posts need the user to confirm TikTok’s settings in the app. Ask them to use Post in the Library for TikTok.')
    if (!isPostableAccount(account)) throw new AssistantToolError(`${accountLabel(account)} can’t post right now (it may need reconnecting in Accounts).`)
    return account
  })
  const targets = chosen.map((account) => ({ platform: account.platform as ZernioPlatform, accountId: account.id }))
  const timing: PostClipRequest['timing'] = input.scheduleAt ? { mode: 'schedule', ...checkedSchedule(input.scheduleAt, input.timezone) } : { mode: 'now' }
  const title = clip.summary || `Clip ${clip.clip_index + 1}`
  const clipPath = clipFile(clip)
  const platforms = new Set(targets.map((target) => target.platform))
  let facebookFormat = input.facebookFormat as 'feed' | 'reel' | undefined
  let facebookChoice: PreparedPost['facebookChoice'] = platforms.has('facebook') ? 'given' : null
  if (platforms.has('facebook') && !facebookFormat) {
    const media = await probeClipForPosting(clipPath, clip.duration_ms).catch(() => null)
    const measured = Boolean(media && media.durationMs != null && media.width != null && media.height != null)
    facebookFormat = measured && media ? defaultFacebookFormat(media) : 'feed'
    facebookChoice = measured ? 'measured' : 'unmeasured'
  }
  const built: PostClipRequest = {
    attemptId: postAttemptId(clipPath, targets),
    clipPath,
    clipTitle: title,
    durationMs: clip.duration_ms,
    caption: (input.caption as string | undefined) ?? defaultCaption(title, clip.tags),
    targets,
    timing,
    options: {
      ...(platforms.has('youtube') ? { youtube: { title: (input.youtubeTitle as string | undefined) ?? (youtubeTitleFor(title) || 'Untitled clip'), visibility: (input.youtubeVisibility as 'public' | 'unlisted' | 'private' | undefined) ?? 'public', madeForKids: input.youtubeMadeForKids === true, ...(clip.tags.length ? { tags: clip.tags.slice(0, 15) } : {}) } } : {}),
      ...(platforms.has('instagram') ? { instagram: { shareToFeed: input.instagramShareToFeed !== false } } : {}),
      ...(platforms.has('facebook') ? { facebook: { format: facebookFormat ?? 'feed' } } : {}),
      ...(platforms.has('threads') ? { threads: typeof input.threadsTopicTag === 'string' && input.threadsTopicTag.trim() ? { topicTag: input.threadsTopicTag.trim() } : {} } : {})
    }
  }
  // The card shows the request as the post will read it, after the same checks and clean-up.
  let request: PostClipRequest
  try { request = parsePostClipRequest(built) } catch (error) { throw new AssistantToolError(error instanceof Error ? error.message : 'The post request isn’t valid.') }
  return { title, accountLabels: chosen.map(accountLabel), facebookChoice, request }
}

/**
 * The caption as card lines: its size first, then every line marked, so a line inside the caption
 * can't pose as a card line, and runs of empty lines are counted instead of hiding what follows.
 */
function captionBlock(caption: string): string[] {
  if (!caption) return ['Caption: (none)']
  const lines = caption.replace(/\r\n?/g, '\n').split('\n')
  const block = [`Caption (${[...caption].length.toLocaleString('en-US')} characters, ${lines.length.toLocaleString('en-US')} line${lines.length === 1 ? '' : 's'}):`]
  let empty = 0
  const flush = (): void => {
    if (empty === 1) block.push('│ ')
    else if (empty > 1) block.push(`│ (${empty} empty lines)`)
    empty = 0
  }
  for (const line of lines) {
    if (!line.trim()) { empty++; continue }
    flush()
    block.push(`│ ${line}`)
  }
  flush()
  return block
}

/**
 * Every line of a post_clip card. The options and the new-post warning come before the caption, so a
 * long caption can't push them out of sight; the caption comes last, whole (BUG-074).
 */
function postCardLines({ request, title, accountLabels, facebookChoice }: PreparedPost, newPost: boolean): string[] {
  const { youtube, instagram, facebook, threads } = request.options
  const facebookFormat = facebook?.format === 'reel' ? 'a Reel' : 'a feed video'
  return [
    `${request.timing.mode === 'schedule' ? `Schedule for ${scheduleText(request.timing.scheduledFor, request.timing.timezone)}` : 'Publish now'}: “${title}”`,
    `To: ${accountLabels.join(', ')}`,
    ...(youtube ? [`YouTube: “${youtube.title}”, ${youtube.visibility}, ${youtube.madeForKids ? 'made for kids' : 'not made for kids'}${youtube.tags?.length ? `, ${youtube.tags.length} tag${youtube.tags.length === 1 ? '' : 's'}` : ''}`] : []),
    ...(instagram ? [instagram.shareToFeed ? 'Instagram: a Reel, also shared to the feed' : 'Instagram: Reels only, not shared to the feed'] : []),
    ...(facebook ? [facebookChoice === 'unmeasured' ? 'Facebook: a feed video, because BridgeClip couldn’t measure the clip'
      : `Facebook: ${facebookFormat}${facebookChoice === 'measured' ? ' (chosen from the clip)' : ''}`] : []),
    ...(threads?.topicTag ? [`Threads topic: ${threads.topicTag}`] : []),
    ...(newPost ? ['A new post: the earlier one Zernio didn’t confirm is not replayed. Allow only if your Zernio dashboard shows it didn’t go out.'] : []),
    ...captionBlock(request.caption)
  ]
}

const MAX_FINGERPRINT_OUTPUT_BYTES = 20 * 1024 * 1024

/** `file` is inside `directory` by its path alone: nothing is opened or resolved, so no share or link is reached. */
function pathInside(file: string, directory: string): boolean {
  const rel = relative(resolve(directory), resolve(file))
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

/**
 * What a post_clip card rests on: the call, the run's result file and the clip file. Editing the
 * clip in the Library while the card is open changes the post, so it voids the Allow (BUG-074).
 */
function postFingerprint(input: Record<string, unknown>): string {
  let entry: unknown = null
  let clip: unknown = null
  try {
    const library = loadSettings().outputDirectory
    const outputPath = join(libraryPath(input.runId), 'job_output.json')
    const file = lstatSync(outputPath)
    // Only a regular file of a sane size is read; anything else is stamped as it stands.
    if (!file.isFile() || file.size > MAX_FINGERPRINT_OUTPUT_BYTES) entry = [file.isFile(), file.size, file.mtimeMs, file.ino]
    else {
      // This clip's own entry: a change to another clip of the run leaves the card standing.
      const parsed = parseJobOutput(JSON.parse(readFileSync(outputPath, 'utf8')))
      const found = parsed && clipsInRun(parsed, libraryPath(input.runId)).clips.find((item) => item.clip_index === input.clipIndex)
      if (found) {
        entry = found
        const path = clipFile(found)
        if (pathInside(path, library)) {
          const media = lstatSync(path)
          clip = media.isFile() ? [media.size, media.mtimeMs, media.ino] : 'not a file'
        }
      }
    }
  } catch { /* The card's own lookup explains a missing run or clip. */ }
  return JSON.stringify([input, entry, clip])
}

/** update_automation fields that change where, when or how an automation publishes. */
const PUBLISHING_FIELDS = ['accountIds', 'profileId', 'times', 'timezone', 'metadataMode', 'youtubeVisibility', 'youtubeMadeForKids'] as const

/**
 * Where, when and how an automation publishes, plus what a card adds (a caption, the queue order).
 * An approval card about the automation rests on it: a change while the card is open voids the Allow.
 */
function automationFingerprint(id: unknown, extra: unknown = null): string {
  const automation = findAutomation(id)
  return JSON.stringify([automation.enabled, automation.profileId, automation.accounts, automation.times, automation.timezone,
    automation.metadataMode, automation.youtubeVisibility, automation.youtubeMadeForKids, extra])
}

/** The accounts an automation posts to, named when Zernio can say. */
async function automationTargets(automation: Automation): Promise<string> {
  const accounts = await socialAccounts().catch(() => [] as ZernioAccount[])
  return automation.accounts.map((target) => {
    const account = accounts.find((item) => item.id === target.accountId)
    return account ? accountLabel(account) : target.platform
  }).join(', ') || 'no accounts'
}

/**
 * The caption a queued clip goes out with. AI captions replace it on each platform they are written
 * for, and TikTok posts the caption approved in its review.
 */
function captionLine(automation: Pick<Automation, 'metadataMode' | 'accounts'>, item: AutomationContent): string {
  const base = automation.metadataMode === 'ai'
    ? `Caption: AI writes one for each platform when it posts; otherwise “${item.caption}”`
    : `Caption: ${item.caption || '(none)'}`
  const tiktok = automation.accounts.some((account) => account.platform === 'tiktok') ? item.tiktokApproval?.caption : undefined
  return tiktok ? `${base} (TikTok: “${tiktok}”)` : base
}

/** The next clip's identity and words, for fingerprints: what a card about the automation showed. */
function nextShown(automation: Automation): unknown {
  const next = nextAutomationContent(automation)
  return next ? [next.id, next.title, next.caption, next.tiktokApproval?.caption ?? null] : null
}

function waitForJob(jobId: string, timeoutMs: number, signal: AbortSignal): Promise<JobSnapshot | null> {
  return new Promise((resolve) => {
    const current = getJob(jobId)
    // An abort listener never fires for a signal that is already aborted (BUG-015).
    if (!current || !isActiveJobStatus(current.status) || signal.aborted) return resolve(current)
    let unsubscribe = (): void => {}
    const finish = (): void => {
      clearTimeout(timer)
      unsubscribe()
      signal.removeEventListener('abort', finish)
      resolve(getJob(jobId))
    }
    const timer = setTimeout(finish, timeoutMs)
    signal.addEventListener('abort', finish, { once: true })
    unsubscribe = onJobUpdate((snapshot) => {
      if (snapshot.id === jobId && !isActiveJobStatus(snapshot.status)) finish()
    })
  })
}

/** The full Create-page request for start_clip_job's input, with the Create page's defaults. */
/**
 * The part of the video a clip job uses and pays for, always on its card (BUG-292). `whole`: with a review, setup and
 * payoff are looked for anywhere, so the engine transcribes all of it and the part is only where clips are preferred.
 */
export function clipRangeLine(start: unknown, end: unknown, whole = false): string {
  const at = (value: unknown): string => {
    const seconds = Math.max(0, Math.round(Number(value)))
    const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`
  }
  const from = typeof start === 'number' && start > 0, to = typeof end === 'number'
  if (!from && !to) return 'Part: the whole video'
  const part = `${from ? at(start) : 'the start'} to ${to ? at(end) : 'the end'}`
  return whole ? `Preferred part: ${part}. The whole video is transcribed.` : `Part: ${part}`
}

export function clipJobRequestFromInput(input: Record<string, unknown>): ClipJobRequest {
  const mode = (input.mode as 'quality' | 'economy' | undefined) ?? 'quality'
  const aspectRatio = (input.aspectRatio as string | undefined) ?? '9:16'
  const layout = (input.layout as string | undefined) ?? 'auto'
  return {
    videoUrl: String(input.source).trim(),
    workflow: (input.workflow as 'automatic' | 'review' | undefined) ?? 'automatic',
    clippingMode: mode,
    ...(typeof input.clipRequest === 'string' && input.clipRequest.trim() ? { clipRequest: input.clipRequest.trim() } : {}),
    maxClips: typeof input.maxClips === 'number' ? input.maxClips : null,
    autoClipCount: typeof input.maxClips !== 'number',
    durationRanges: (input.durations as string[] | undefined) ?? ['short'],
    aspectRatio,
    layoutStyle: layout,
    layoutVision: mode !== 'economy' && aspectRatio === '9:16' && layout === 'auto',
    pacing: (input.pacing as string | undefined) ?? 'tight',
    videoSpeed: (input.speed as number | undefined) ?? 1,
    includeCaptions: input.captions !== false,
    captionPreset: (input.captionStyle as string | undefined) ?? DEFAULT_CAPTION_PRESET,
    includeTitle: input.titleCard !== false,
    startTimeSeconds: (input.startSeconds as number | undefined) ?? null,
    endTimeSeconds: (input.endSeconds as number | undefined) ?? null,
    bannerPlatform: null,
    bannerChannelUrl: null
  }
}

const termKey = (term: string): string => term.replace(/\s+/g, ' ').trim().toLocaleLowerCase()

/**
 * The vocabulary after update_settings (BUG-247). Adding a word keeps the others: the tool once took only a
 * whole list, so "add this word" could wipe it. A term that can't be kept is an error, not a silent loss.
 */
export function vocabularyChange(current: string, input: Record<string, unknown>): string {
  const removed = new Set(((input.removeVocabulary as string[] | undefined) ?? []).map(termKey))
  const base = vocabularyTerms(typeof input.replaceVocabulary === 'string' ? input.replaceVocabulary : current)
    .filter((term) => !removed.has(termKey(term)))
  const added = ((input.addVocabulary as string[] | undefined) ?? []).map((term) => term.trim())
  const next = vocabularyTerms([...base, ...added].join('\n'))
  const kept = new Set(next.map(termKey))
  const refused = added.filter((term) => !kept.has(termKey(term)))
  if (refused.length) throw new AssistantToolError(`Not saved: ${refused.join(', ')}. A term has at most five words and 49 characters, without commas, and the list holds 200.`)
  return next.join('\n')
}

function lostTerms(before: string, after: string): string[] {
  const kept = new Set(vocabularyTerms(after).map(termKey))
  return vocabularyTerms(before).filter((term) => !kept.has(termKey(term)))
}

/** Background review-project exports: the tool returns at once and reports progress later. */
const editorRuns = new Map<string, { action: string; startedAt: string; finishedAt: string | null; error: string | null }>()

export function createBridgeClipTools(host: ToolHost): AssistantToolSpec[] {
  const tools: AssistantToolSpec[] = [
    // ── Overview and options ──────────────────────────────────────────────
    {
      name: 'get_overview',
      title: 'Checked BridgeClip status',
      description: 'Current state of BridgeClip: which AI provider and transcription are chosen and whether clips can be made yet (stillNeeded lists what is missing), whether the Zernio key (needed to post) and the OpenRouter key (needed for OpenRouter clipping, cloud transcription and web research) are set, running and queued jobs, Library size and automations. Call this first when you need context.',
      inputSchema: object({}),
      readOnly: true,
      run: async () => {
        const settings = loadSettings()
        const jobs = listJobs()
        let missing: string | null = null
        try { assertLibraryFolder(settings.outputDirectory, DEFAULT_OUTPUT_DIRECTORY) } catch (error) { missing = error instanceof Error ? error.message : 'The output folder can’t be found.' }
        const history = missing ? [] : await getJobHistory(settings.outputDirectory, liveJobIds()).catch(() => [])
        // Automations belong to a Zernio workspace, so there are none to list without a key.
        let automations: Automation[] | null = null
        try { automations = settings.zernioApiKey ? listAutomations() : null } catch { automations = null }
        const gaps = setupGaps(setupInputFromSettings(settings))
        return {
          aiProvider: AI_PROVIDER_LABELS[settings.aiProvider],
          transcription: settings.transcriptionSource === 'local' ? `Local Whisper (${settings.localWhisperMode === 'server' ? 'server' : settings.localWhisperModel})`
            : settings.transcriptionSource === 'endpoint' ? `Your endpoint (${settings.transcriptionEndpointModel || 'no model set'})`
              : settings.transcriptionSource === 'gemini' ? `Gemini (${settings.geminiTranscriptionModel})` : 'Cloud (OpenRouter)',
          finalReview: settings.geminiDecisionReview === 'on' ? decisionReviewLabel(settings.geminiDecisionModel, settings.jevEnabled === 'on') : 'off',
          readyToMakeClips: gaps.length === 0,
          stillNeeded: gaps.map((gap) => gap.message),
          openrouterKeySaved: Boolean(settings.openrouterApiKey),
          zernioKeySaved: Boolean(settings.zernioApiKey),
          libraryFolder: settings.outputDirectory,
          jobs: {
            running: jobs.filter((job) => isActiveJobStatus(job.status) && job.status !== 'queued').length,
            queued: jobs.filter((job) => job.status === 'queued').length,
            finishedThisSession: jobs.filter((job) => !isActiveJobStatus(job.status)).length
          },
          library: missing ? { problem: missing } : {
            runs: history.length,
            completedRuns: history.filter((entry) => entry.status === 'completed').length,
            clips: history.reduce((sum, entry) => sum + (entry.clipCount || 0), 0)
          },
          automations: automations
            ? { total: automations.length, enabled: automations.filter((item) => item.enabled).length }
            : { total: 0, enabled: 0, note: 'Automations need a Zernio key (Settings) and connected accounts.' },
          now: new Date().toISOString(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
        }
      }
    },
    {
      name: 'get_clip_options',
      title: 'Read clip options',
      description: 'Valid options for start_clip_job: caption styles, clip length ranges, speeds, aspect ratios, workflows and modes, with what each means.',
      inputSchema: object({}),
      readOnly: true,
      run: async () => ({
        captionStyles: CAPTION_PRESETS,
        defaultCaptionStyle: DEFAULT_CAPTION_PRESET,
        durations: DURATION_OPTIONS,
        speeds: VIDEO_SPEED_OPTIONS,
        aspectRatios: ['9:16 (vertical, for TikTok/Reels/Shorts)', '16:9 (horizontal)'],
        workflows: {
          automatic: 'Finds, checks and exports clips with no further input. Best default.',
          review: 'Builds a review project of candidate clips; nothing is exported until clips are marked ready and exported (see get_review_project).'
        },
        modes: { quality: 'Best results (default).', economy: 'Cheaper planning model, no paid vision checks.' },
        layouts: { auto: 'Smart per-shot framing (default for 9:16).', fill: 'Always crop to fill the frame.', fit: 'Letterbox the full frame.' },
        pacing: { tight: 'Cut dead air and filler words (default).', natural: 'Keep original timing.' }
      })
    },
    {
      name: 'preview_video',
      title: 'Looked up a video',
      description: 'Title, channel, duration, views and upload date for a YouTube link, without downloading it.',
      inputSchema: object({ url: { type: 'string', maxLength: 2048 } }, ['url']),
      readOnly: true,
      run: async (input) => getYouTubePreview(input.url, true)
    },
    {
      name: 'find_youtube_videos',
      title: 'Looked on YouTube',
      description: 'Find YouTube videos and their links. With channel (an @handle, a channel link, or a channel name such as "BridgeMind"), lists that channel\'s newest uploads and live streams, newest first; a name is matched to YouTube\'s best channel and the runners-up are returned too. With query, searches YouTube (sort "relevance" or "newest"). Returns each video\'s title, link, channel, approximate publish date, duration, views and live status. Use this whenever the user names a channel or video without giving a link; never guess a link. Streams that are "live now", "upcoming" or "processing" can\'t be clipped yet.',
      inputSchema: object({
        channel: { type: 'string', minLength: 1, maxLength: 200, description: 'An @handle, channel link, or channel name.' },
        query: { type: 'string', minLength: 1, maxLength: 200, description: 'Words to search YouTube for, when not listing a channel.' },
        sort: { type: 'string', enum: ['newest', 'relevance'], description: 'For query searches. Default relevance.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'How many videos. Default 8.' }
      }),
      readOnly: true,
      describe: (input) => input.channel ? `Looked up ${String(input.channel).slice(0, 60)} on YouTube` : `Searched YouTube for “${String(input.query ?? '').slice(0, 60)}”`,
      run: async (input) => findYouTubeVideos(input, ytDlpRunner(resolveBinary('yt-dlp')))
    },
    {
      name: 'pick_local_video',
      title: 'Asked you to choose a video file',
      description: 'Opens a file picker so the user can choose a video on their computer. Returns its path for start_clip_job. Only files the user picks here can be clipped.',
      inputSchema: object({}),
      run: async () => {
        const window = host.getMainWindow()
        if (!window || window.isDestroyed()) throw new AssistantToolError('Open the BridgeClip window first.')
        window.focus()
        const result = await dialog.showOpenDialog(window, {
          properties: ['openFile'],
          title: 'Choose a video to clip',
          filters: [{ name: 'Video Files', extensions: ['mp4', 'm4v', 'mkv', 'webm', 'avi', 'mov', 'flv'] }]
        })
        if (result.canceled || !result.filePaths.length) return { picked: false, summary: 'No file chosen' }
        const path = authorizeMedia(result.filePaths[0])
        return { picked: true, path, name: basename(path), summary: basename(path) }
      }
    },

    // ── Clipping jobs ─────────────────────────────────────────────────────
    {
      name: 'start_clip_job',
      title: 'Start a clipping job',
      description: 'Turn a video into short clips. source is a public video URL (YouTube, Twitch VOD, direct link) or a path from pick_local_video. All other fields are optional with good defaults. Uses the user\'s chosen AI provider and transcription (OpenRouter credit, a Gemini or custom-endpoint key, or local Whisper), so the app asks them to approve it. With a provider other than OpenRouter, mode economy runs as quality and advanced is unavailable; workflow review works with every provider. Returns a jobId; use wait_for_job to follow it.',
      inputSchema: object({
        source: { type: 'string', minLength: 1, maxLength: 8192, description: 'Video URL, or a path returned by pick_local_video.' },
        workflow: { type: 'string', enum: ['automatic', 'review'], description: 'Default automatic.' },
        mode: { type: 'string', enum: ['quality', 'economy'], description: 'Default quality.' },
        aspectRatio: { type: 'string', enum: ['9:16', '16:9'], description: 'Default 9:16.' },
        captions: { type: 'boolean', description: 'Burn in captions. Default true.' },
        captionStyle: { type: 'string', enum: CAPTION_PRESET_IDS, description: 'Default pop.' },
        titleCard: { type: 'boolean', description: 'Title card at the top of Automatic clips. Default true.' },
        durations: { type: 'array', items: { type: 'string', enum: DURATION_IDS }, minItems: 1, maxItems: DURATION_IDS.length, description: 'Clip length ranges. Default ["short"] (30–60s).' },
        maxClips: { type: 'integer', minimum: 1, maximum: 100, description: 'Exact number of clips. Omit to let BridgeClip decide.' },
        speed: { type: 'number', enum: [...VIDEO_SPEED_OPTIONS], description: 'Playback speed for every clip. Default 1.' },
        pacing: { type: 'string', enum: ['tight', 'natural'] },
        layout: { type: 'string', enum: ['auto', 'fill', 'fit'] },
        startSeconds: { type: 'number', minimum: 0, description: 'Only use the source from this time.' },
        endSeconds: { type: 'number', minimum: 0, description: 'Only use the source up to this time.' },
        clipRequest: { type: 'string', maxLength: CLIP_REQUEST_MAX_CHARS, description: 'What to clip, in the user\'s words (topics, moments, people). Omit for the best moments.' }
      }, ['source']),
      describe: () => 'Start a clipping job',
      confirm: async (input) => {
        const source = String(input.source)
        let label = sourceLabel(source)
        if (isWebUrl(source)) {
          try {
            const preview = await getYouTubePreview(source, false)
            if (preview.title) label = `${preview.title}${preview.channel ? ` (${preview.channel})` : ''}`
          } catch { /* not YouTube, or offline: show the link */ }
        }
        const durations = ((input.durations as string[] | undefined) ?? ['short']).map((id) => {
          const option = DURATION_OPTIONS.find((item) => item.id === id)
          return option ? `${option.label} ${option.range}` : id
        })
        const preset = CAPTION_PRESETS.find((item) => item.id === (input.captionStyle ?? DEFAULT_CAPTION_PRESET))
        const chosen = loadSettings()
        const transcriptionUse = chosen.transcriptionSource === 'endpoint' ? 'Transcription uses your own endpoint.'
          : chosen.transcriptionSource === 'gemini' ? 'Transcription uses your Gemini account.' : 'Transcription runs on this computer.'
        const usage = chosen.aiProvider === 'openrouter'
          ? (chosen.transcriptionSource === 'cloud' ? 'Uses your OpenRouter credit for transcription and planning.' : `Uses your OpenRouter credit for planning. ${transcriptionUse}`)
          : `Uses your ${chosen.aiProvider === 'claude-plan' ? 'Claude plan' : chosen.aiProvider === 'agy-plan' ? 'Google plan' : `${AI_PROVIDER_LABELS[chosen.aiProvider]} account`} for planning. ${chosen.transcriptionSource === 'cloud' ? 'Transcription uses your OpenRouter credit.' : transcriptionUse}`
        return [
          `Video: ${label}`,
          clipRangeLine(input.startSeconds, input.endSeconds, input.workflow === 'review' || chosen.jevEnabled === 'on'),
          `${input.workflow === 'review' ? 'Review & edit' : 'Automatic'} · ${input.mode === 'economy' ? 'Economy' : 'Quality'} · ${input.aspectRatio ?? '9:16'}${input.speed && input.speed !== 1 ? ` · ${input.speed}×` : ''}`,
          `${typeof input.maxClips === 'number' ? `${input.maxClips} clips` : 'BridgeClip picks the number of clips'} · ${durations.join(', ')}`,
          input.captions === false ? 'No captions' : `Captions: ${preset?.name ?? 'Pop'}`,
          // Only what isn't the default: the card stays short (BUG-292).
          ...(input.layout === 'fill' ? ['Layout: always full frame'] : input.layout === 'fit' ? ['Layout: the whole picture, fitted in'] : []),
          ...(input.pacing === 'natural' ? ['Pacing: natural, pauses stay in'] : []),
          ...(input.titleCard === false && input.workflow !== 'review' ? ['No title card'] : []),
          ...(input.clipRequest ? [`Focus: “${String(input.clipRequest).slice(0, 200)}”`] : []),
          usage
        ]
      },
      run: async (input) => {
        const request = clipJobRequestFromInput(input)
        const result = await startClipJobRequest(request)
        if ('error' in result) throw new AssistantToolError(result.error)
        return { ...jobView(result.job), queued: result.queued, summary: result.queued ? 'Queued' : 'Started' }
      }
    },
    {
      name: 'list_jobs',
      title: 'Checked jobs',
      description: 'Clipping jobs from this app session (queued, running and finished), newest first. Older runs are in list_library_runs.',
      inputSchema: object({}),
      readOnly: true,
      run: async () => ({ jobs: listJobs().slice(0, 30).map(jobView) })
    },
    {
      name: 'get_job',
      title: 'Checked a job',
      description: 'Progress and result of one clipping job.',
      inputSchema: object({ jobId: { type: 'string', pattern: UUID.source } }, ['jobId']),
      readOnly: true,
      run: async (input) => {
        const job = getJob(String(input.jobId))
        if (!job) throw new AssistantToolError('No job with that id in this session. Finished runs from earlier sessions are in list_library_runs.')
        return jobView(job)
      }
    },
    {
      name: 'wait_for_job',
      title: 'Waited for a job',
      description: 'Wait until a job finishes (or the timeout passes) and return its state. Clipping usually takes several minutes; call again if it is still running.',
      inputSchema: object({
        jobId: { type: 'string', pattern: UUID.source },
        timeoutSeconds: { type: 'integer', minimum: 5, maximum: 600, description: 'Default 240.' }
      }, ['jobId']),
      readOnly: true,
      describe: () => 'Waiting for the job',
      run: async (input, context) => {
        const job = await waitForJob(String(input.jobId), ((input.timeoutSeconds as number | undefined) ?? 240) * 1000, context.signal)
        if (!job) throw new AssistantToolError('No job with that id in this session.')
        const view = jobView(job)
        return { ...view, finished: !isActiveJobStatus(job.status), summary: `${job.status}${isActiveJobStatus(job.status) ? ` · ${Math.round(job.percent)}%` : ''}` }
      }
    },
    {
      name: 'cancel_job',
      title: 'Cancel a job',
      description: 'Cancel a queued or running clipping job. Work done so far is discarded.',
      inputSchema: object({ jobId: { type: 'string', pattern: UUID.source } }, ['jobId']),
      confirm: (input) => {
        const job = getJob(String(input.jobId))
        return [`Cancel the job for ${job ? sourceLabel(job.request.videoUrl) : 'this video'}${job ? ` (${job.status}, ${Math.round(job.percent)}%)` : ''}.`, 'Progress so far is discarded.']
      },
      run: async (input) => {
        if (!cancelTrackedJob(String(input.jobId))) throw new AssistantToolError('That job is not queued or running.')
        return { cancelled: true, summary: 'Cancelled' }
      }
    },

    // ── Library ───────────────────────────────────────────────────────────
    {
      name: 'list_library_runs',
      title: 'Browsed the Library',
      description: 'Clipping runs in the Library, newest first, with clip counts. Filter by text in the video title or by status.',
      inputSchema: object({
        search: { type: 'string', maxLength: 200 },
        status: { type: 'string', enum: ['completed', 'failed', 'cancelled', 'running', 'interrupted', 'incomplete'] },
        bookmarkedOnly: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20.' },
        offset: { type: 'integer', minimum: 0 }
      }),
      readOnly: true,
      run: async (input) => {
        assertLibraryFolder(loadSettings().outputDirectory, DEFAULT_OUTPUT_DIRECTORY)
        const history = await getJobHistory(loadSettings().outputDirectory, liveJobIds())
        const search = typeof input.search === 'string' ? input.search.toLowerCase() : ''
        const matching = history.filter((entry) =>
          (!search || entry.videoTitle.toLowerCase().includes(search)) &&
          (!input.status || entry.status === input.status) &&
          (!input.bookmarkedOnly || entry.favorite))
        const offset = (input.offset as number | undefined) ?? 0
        const limit = (input.limit as number | undefined) ?? 20
        return {
          total: matching.length,
          runs: matching.slice(offset, offset + limit).map((entry) => ({
            runId: entry.jobId,
            title: entry.videoTitle,
            date: entry.date,
            status: entry.status,
            clipCount: entry.clipCount,
            bookmarked: Boolean(entry.favorite),
            reviewProject: Boolean(entry.editorProject),
            ...(entry.editorProject ? { candidateCount: entry.candidateCount ?? null } : {}),
            costUsd: entry.totalCostUsd,
            error: entry.errorMessage
          }))
        }
      }
    },
    {
      name: 'get_library_run',
      title: 'Opened a Library run',
      description: 'The clips in one Library run: titles, lengths, timecodes in the source, virality scores, tags and whether each has been posted.',
      inputSchema: object({ runId: runIdProperty }, ['runId']),
      readOnly: true,
      run: async (input) => {
        const { path, output } = await runOutput(input.runId)
        const statuses = await libraryPostingStatus(path).catch(() => [])
        return {
          runId: output.job_id,
          videoTitle: output.source_video_title,
          channel: output.source_video_channel ?? null,
          source: sourceLabel(output.source_video_url),
          sourceDurationSeconds: output.source_video_duration_seconds,
          reviewProject: Boolean(output.editor_project),
          clips: output.clips.map((clip) => {
            const status = statuses.find((item) => item.clipIndex === clip.clip_index)
            return { ...clipView(clip), posting: status ? { state: status.state, platforms: status.platforms, markedPostedByHand: Boolean(status.manuallyPosted) } : null }
          }),
          ...(output.editor_project ? { note: 'This is a Review & edit run. Use get_review_project to see candidates and export them.' } : {})
        }
      }
    },
    {
      name: 'get_run_transcript',
      title: 'Read a transcript',
      description: 'The saved transcript of a run\'s source video with timecodes. Use a time window or maxChars for long videos.',
      inputSchema: object({
        runId: runIdProperty,
        startSeconds: { type: 'number', minimum: 0 },
        endSeconds: { type: 'number', minimum: 0 },
        maxChars: { type: 'integer', minimum: 500, maximum: 50000, description: 'Default 20000.' }
      }, ['runId']),
      readOnly: true,
      run: async (input) => {
        const audit = await inspectEdits(libraryPath(input.runId), loadSettings().outputDirectory)
        const start = ((input.startSeconds as number | undefined) ?? 0) * 1000
        const end = typeof input.endSeconds === 'number' ? input.endSeconds * 1000 : Infinity
        const maxChars = (input.maxChars as number | undefined) ?? 20000
        const stamp = (ms: number): string => {
          const total = Math.floor(ms / 1000)
          const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60
          return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`
        }
        let text = ''
        let truncated = false
        for (const segment of audit.transcript) {
          if (segment.end_ms < start || segment.start_ms > end) continue
          const line = `[${stamp(segment.start_ms)}]${segment.speaker ? ` ${segment.speaker}:` : ''} ${segment.text.trim()}\n`
          if (text.length + line.length > maxChars) { truncated = true; break }
          text += line
        }
        return { title: audit.title, durationSeconds: seconds(audit.duration_ms), transcript: text, truncated }
      }
    },
    {
      name: 'bookmark_run',
      title: 'Updated a bookmark',
      description: 'Bookmark or unbookmark a Library run.',
      inputSchema: object({ runId: runIdProperty, bookmarked: { type: 'boolean' } }, ['runId', 'bookmarked']),
      run: async (input) => {
        await setLibraryFavorite(libraryPath(input.runId), input.bookmarked)
        host.dataChanged('library')
        return { bookmarked: input.bookmarked, summary: input.bookmarked ? 'Bookmarked' : 'Bookmark removed' }
      }
    },
    {
      name: 'mark_clips_posted',
      title: 'Marked clips as posted',
      description: 'Mark clips as posted (or not) in the Library, for clips the user published themselves. Only changes local Library status.',
      inputSchema: object({ runId: runIdProperty, clipIndices: { type: 'array', items: clipIndexProperty, minItems: 1, maxItems: 100 }, posted: { type: 'boolean' } }, ['runId', 'clipIndices', 'posted']),
      run: async (input) => {
        const path = libraryPath(input.runId)
        for (const index of input.clipIndices as number[]) await setLibraryPosted(path, index, input.posted)
        host.dataChanged('library')
        return { updated: (input.clipIndices as number[]).length, summary: `${(input.clipIndices as number[]).length} clip(s) marked ${input.posted ? 'posted' : 'not posted'}` }
      }
    },
    {
      name: 'delete_library_run',
      title: 'Delete a Library run',
      description: 'Permanently delete a run folder with all its clips and files. Published posts are not affected.',
      inputSchema: object({ runId: runIdProperty }, ['runId']),
      destructive: true,
      confirm: async (input) => {
        const { output } = await runOutput(input.runId)
        return [`Permanently delete “${output.source_video_title}” and its ${output.total_clips} clip(s) from your computer.`, 'This can’t be undone. Posts already published stay up.']
      },
      run: async (input) => {
        await deleteLibraryRun(libraryPath(input.runId))
        host.dataChanged('library')
        return { deleted: true, summary: 'Run deleted' }
      }
    },
    {
      name: 'delete_clips',
      title: 'Delete clips',
      description: 'Permanently delete specific clips from a Library run. The source footage and other clips stay.',
      inputSchema: object({ runId: runIdProperty, clipIndices: { type: 'array', items: clipIndexProperty, minItems: 1, maxItems: 100 } }, ['runId', 'clipIndices']),
      destructive: true,
      confirm: async (input) => {
        const { output } = await runOutput(input.runId)
        const indices = input.clipIndices as number[]
        const titles = output.clips.filter((clip) => indices.includes(clip.clip_index)).map((clip) => `• ${clip.summary || `Clip ${clip.clip_index + 1}`}`)
        return [`Permanently delete ${indices.length} clip(s) from “${output.source_video_title}”:`, ...titles.slice(0, 12), 'This can’t be undone.']
      },
      run: async (input) => {
        const output = await deleteLibraryClips(libraryPath(input.runId), input.clipIndices)
        host.dataChanged('library')
        return { remainingClips: output.total_clips, summary: `${(input.clipIndices as number[]).length} clip(s) deleted` }
      }
    },
    {
      name: 'show_in_bridgeclip',
      title: 'Show a page in BridgeClip',
      description: 'Show a page in the BridgeClip window, e.g. a Library run after it finishes, or Automations after editing one.',
      inputSchema: object({
        page: { type: 'string', enum: ['clip', 'library', 'jobs', 'accounts', 'posts', 'automations', 'settings'], description: 'clip is the Create page.' },
        runId: { ...runIdProperty, description: 'With page "library": open this run.' }
      }, ['page']),
      run: async (input) => {
        const page = input.page as AppPage
        host.navigate(page, page === 'library' && input.runId ? libraryPath(input.runId) : undefined)
        // The window doesn't move while a dialog is open there, such as a post in progress (BUG-072).
        return { requested: page, note: 'BridgeClip shows it unless a dialog is open in the app, such as a post in progress; then it stays where it is.', summary: `Asked to open ${page === 'clip' ? 'Create' : page}` }
      }
    },
    {
      name: 'reveal_in_folder',
      title: 'Revealed files',
      description: 'Show a Library run folder (or one of its clips) in Finder / File Explorer.',
      inputSchema: object({ runId: runIdProperty, clipIndex: clipIndexProperty }, ['runId']),
      run: async (input) => {
        const { path, output } = await runOutput(input.runId)
        const clip = typeof input.clipIndex === 'number' ? output.clips.find((item) => item.clip_index === input.clipIndex) : null
        if (typeof input.clipIndex === 'number' && !clip) throw new AssistantToolError('No clip with that clipIndex in this run.')
        shell.showItemInFolder(clip ? clipFile(clip) : path)
        return { shown: true, summary: 'Shown in folder' }
      }
    },

    // ── Review & edit projects ────────────────────────────────────────────
    {
      name: 'get_review_project',
      title: 'Opened a review project',
      description: 'Candidates in a Review & edit run: id, title, status (refining, ready, baked = exported, discarded), score, why it was picked, length and caption settings. Also reports a running or finished export.',
      inputSchema: object({ runId: runIdProperty }, ['runId']),
      readOnly: true,
      run: async (input) => {
        const path = libraryPath(input.runId)
        const session = await openEditor(path)
        const project = session.project
        return {
          title: project.title,
          revision: project.revision,
          mediaFreed: Boolean(project.media_freed),
          operation: session.operation ? { action: session.operation, batch: session.batch ?? null } : null,
          lastExport: editorRuns.get(path) ?? null,
          candidates: project.candidates.map((candidate) => ({
            candidateId: candidate.id,
            title: candidate.title,
            status: candidate.status,
            score: candidate.score,
            reason: candidate.reason,
            lengthSeconds: seconds(candidate.ranges.reduce((sum, [a, b]) => sum + (b - a), 0)),
            sourceStartSeconds: seconds(candidate.ranges[0]?.[0]),
            captions: candidate.captions,
            captionStyle: candidate.caption_preset,
            speed: candidate.video_speed,
            exports: candidate.exports.length
          }))
        }
      }
    },
    {
      name: 'update_review_candidates',
      title: 'Updated review candidates',
      description: 'Rename candidates, mark them ready or discarded, or change their captions. Changing an exported (baked) candidate marks it ready to export again.',
      inputSchema: object({
        runId: runIdProperty,
        changes: {
          type: 'array',
          minItems: 1,
          maxItems: 120,
          items: object({
            candidateId: { type: 'string', pattern: ID_PATTERN },
            title: { type: 'string', minLength: 1, maxLength: 200 },
            status: { type: 'string', enum: ['refining', 'ready', 'discarded'] },
            captions: { type: 'boolean' },
            captionStyle: { type: 'string', enum: CAPTION_PRESET_IDS }
          }, ['candidateId'])
        }
      }, ['runId', 'changes']),
      run: async (input) => {
        const path = libraryPath(input.runId)
        const session = await openEditor(path)
        const changes = input.changes as { candidateId: string; title?: string; status?: CandidateEdit['status']; captions?: boolean; captionStyle?: string }[]
        for (const change of changes) {
          if (!session.project.candidates.some((candidate) => candidate.id === change.candidateId)) throw new AssistantToolError(`No candidate ${change.candidateId}. Call get_review_project.`)
        }
        const edits = session.project.candidates.map((candidate) => {
          const change = changes.find((item) => item.candidateId === candidate.id)
          if (!change) return candidate
          const next: CandidateEdit = { ...candidate }
          if (change.title !== undefined) next.title = change.title
          if (change.captions !== undefined) next.captions = change.captions
          if (change.captionStyle !== undefined) next.caption_preset = change.captionStyle
          if (change.status !== undefined) next.status = change.status
          else if (candidate.status === 'baked' && (change.title !== undefined || change.captions !== undefined || change.captionStyle !== undefined)) next.status = 'ready'
          return next
        })
        const saved = await saveEditor(path, session.project.revision, edits)
        host.dataChanged('library')
        return { revision: saved.project.revision, updated: changes.length, summary: `${changes.length} candidate(s) updated` }
      }
    },
    {
      name: 'export_review_clips',
      title: 'Exported review clips',
      description: 'Render clips from a Review & edit run: one candidate (must be ready) or every ready candidate. Runs in the background on this computer; check progress with get_review_project.',
      inputSchema: object({ runId: runIdProperty, candidateId: { type: 'string', pattern: ID_PATTERN, description: 'Omit to export every ready candidate.' } }, ['runId']),
      run: async (input) => {
        const path = libraryPath(input.runId)
        const session = await openEditor(path)
        const action = input.candidateId ? 'export' : 'export-all'
        const record = { action, startedAt: new Date().toISOString(), finishedAt: null as string | null, error: null as string | null }
        editorRuns.set(path, record)
        void runEditor(path, session.project.revision, input.candidateId ?? null, action).then(
          () => { record.finishedAt = new Date().toISOString(); host.dataChanged('library') },
          (error: unknown) => {
            record.finishedAt = new Date().toISOString()
            record.error = error instanceof Error ? error.message : 'Export failed'
            logger.warn('assistant.editorExport.failed')
          })
        // Surface immediate refusals (nothing ready, another operation running).
        await new Promise((resolve) => setTimeout(resolve, 300))
        if (record.error) throw new AssistantToolError(record.error)
        return { started: true, summary: 'Export started' }
      }
    },

    // ── Automations ───────────────────────────────────────────────────────
    {
      name: 'list_automations',
      title: 'Checked automations',
      description: 'Automations (scheduled posting queues): accounts, daily posting times, time zone, and the clips in each queue with their status.',
      inputSchema: object({ automationId: { type: 'string', pattern: ID_PATTERN, description: 'Only this automation.' } }),
      readOnly: true,
      run: async (input) => {
        const automations = listAutomations()
        if (input.automationId) return automationView(findAutomation(input.automationId))
        return { automations: automations.map((automation) => automationView(automation, automations.length <= 3)) }
      }
    },
    {
      name: 'create_automation',
      title: 'Created an automation',
      description: 'Create a new automation (off, with no accounts or times). Configure it with update_automation and fill it with add_clips_to_automation.',
      inputSchema: object({ name: { type: 'string', minLength: 1, maxLength: 80 } }, ['name']),
      run: async (input) => {
        const before = new Set(listAutomations().map((item) => item.id))
        const created = createAutomation(input.name).find((item) => !before.has(item.id))
        host.dataChanged('automations')
        return { ...(created ? automationView(created, false) : {}), summary: `Created “${String(input.name)}”` }
      }
    },
    {
      name: 'update_automation',
      title: 'Update an automation',
      description: 'Change an automation: name, on/off, the Zernio profile and accounts it posts to (all accounts must belong to that profile; get them from list_social_accounts), daily posting times (HH:mm, 24-hour) and time zone (IANA, e.g. America/New_York), AI or manual captions, and YouTube visibility. Omitted fields stay the same. Turning posting on, or changing where, when or how an enabled automation posts, needs the user\'s approval.',
      inputSchema: object({
        automationId: { type: 'string', pattern: ID_PATTERN },
        name: { type: 'string', minLength: 1, maxLength: 80 },
        enabled: { type: 'boolean' },
        profileId: { type: 'string', pattern: ID_PATTERN },
        accountIds: { type: 'array', items: { type: 'string', pattern: ID_PATTERN }, maxItems: 20 },
        times: { type: 'array', items: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }, maxItems: 24 },
        timezone: { type: 'string', maxLength: 64 },
        metadataMode: { type: 'string', enum: ['ai', 'manual'] },
        youtubeVisibility: { type: 'string', enum: ['public', 'unlisted', 'private'] },
        youtubeMadeForKids: { type: 'boolean' }
      }, ['automationId']),
      describe: (input) => input.enabled === true ? 'Turn on an automation' : 'Update an automation',
      confirm: async (input) => {
        const automation = findAutomation(input.automationId)
        const enabled = (input.enabled as boolean | undefined) ?? automation.enabled
        // Anything that changes where, when or how an enabled automation publishes asks (BUG-012).
        const publishing = PUBLISHING_FIELDS.some((key) => input[key] !== undefined)
        if (!enabled || (!(input.enabled === true && !automation.enabled) && !publishing)) return null
        const accounts = await socialAccounts().catch(() => [] as ZernioAccount[])
        const ids = (input.accountIds as string[] | undefined) ?? automation.accounts.map((account) => account.accountId)
        const labels = ids.map((id) => { const account = accounts.find((item) => item.id === id); return account ? accountLabel(account) : id })
        const times = (input.times as string[] | undefined) ?? automation.times
        const platformOf = (id: string): string | undefined => accounts.find((item) => item.id === id)?.platform ?? automation.accounts.find((item) => item.accountId === id)?.platform
        const youtube = input.youtubeVisibility !== undefined || input.youtubeMadeForKids !== undefined || ids.some((id) => platformOf(id) === 'youtube')
        const visibility = (input.youtubeVisibility as string | undefined) ?? automation.youtubeVisibility
        const madeForKids = (input.youtubeMadeForKids as boolean | undefined) ?? automation.youtubeMadeForKids
        const mode = (input.metadataMode as 'ai' | 'manual' | undefined) ?? automation.metadataMode
        // What will go out first, under the new accounts and caption mode: the queue may have been
        // filled while the automation was off, with no card (BUG-012).
        const after = { metadataMode: mode, accounts: ids.map((id) => ({ accountId: id, platform: (platformOf(id) ?? '') as AutomationUpdate['accounts'][number]['platform'] })) }
        const next = nextAutomationContent({ accounts: after.accounts, content: automation.content })
        const queued = automation.content.filter((item) => item.status === 'queued').length
        return [
          `${automation.enabled ? 'Change scheduled posting for' : 'Turn on scheduled posting for'} “${automation.name}”.`,
          `Posts the next queued clip publicly to: ${labels.join(', ') || 'no accounts yet'}`,
          `Every day at ${times.join(', ') || 'no times yet'} (${(input.timezone as string | undefined) ?? automation.timezone})`,
          `Captions: ${mode === 'ai' ? 'written by AI for each platform' : 'each clip’s own caption'}`,
          ...(youtube ? [`YouTube: ${visibility}, ${madeForKids ? 'made for kids' : 'not made for kids'}`] : []),
          `Queue: ${queued} ${queued === 1 ? 'clip' : 'clips'}. Next to post: ${next ? `“${next.title}”` : 'nothing is ready to post'}`,
          ...(next ? [captionLine(after, next)] : [])
        ]
      },
      fingerprint: (input) => automationFingerprint(input.automationId, nextShown(findAutomation(input.automationId))),
      run: async (input) => {
        const automation = findAutomation(input.automationId)
        let accounts = automation.accounts
        if (input.accountIds !== undefined) {
          const known = await socialAccounts()
          accounts = (input.accountIds as string[]).map((id) => {
            const account = known.find((item) => item.id === id)
            // An account already in the automation may stay after it was disconnected, so removing a
            // different one still works; switching on checks every account (BUG-018).
            const saved = automation.accounts.find((item) => item.accountId === id)
            if (!account && saved) return saved
            if (!account) throw new AssistantToolError(`No connected account ${id}. Call list_social_accounts.`)
            if (!(AUTOMATION_PLATFORMS as readonly string[]).includes(account.platform)) throw new AssistantToolError(`${account.platform} can’t be used in automations.`)
            return { accountId: id, platform: account.platform as AutomationUpdate['accounts'][number]['platform'] }
          })
        }
        const update: AutomationUpdate = {
          name: (input.name as string | undefined) ?? automation.name,
          enabled: (input.enabled as boolean | undefined) ?? automation.enabled,
          profileId: (input.profileId as string | undefined) ?? automation.profileId,
          metadataMode: (input.metadataMode as 'ai' | 'manual' | undefined) ?? automation.metadataMode,
          accounts,
          times: (input.times as string[] | undefined) ?? automation.times,
          timezone: (input.timezone as string | undefined) ?? automation.timezone,
          youtubeVisibility: (input.youtubeVisibility as AutomationUpdate['youtubeVisibility'] | undefined) ?? automation.youtubeVisibility,
          youtubeMadeForKids: (input.youtubeMadeForKids as boolean | undefined) ?? automation.youtubeMadeForKids
        }
        const saved = (await updateAutomation(automation.id, update)).find((item) => item.id === automation.id)
        host.dataChanged('automations')
        return { ...(saved ? automationView(saved, false) : {}), summary: `Saved “${update.name}”` }
      }
    },
    {
      name: 'delete_automation',
      title: 'Delete an automation',
      description: 'Delete an automation and its queue of copied clips. Library clips and published posts are not affected.',
      inputSchema: object({ automationId: { type: 'string', pattern: ID_PATTERN } }, ['automationId']),
      destructive: true,
      confirm: (input) => {
        const automation = findAutomation(input.automationId)
        return [`Delete the automation “${automation.name}” and its ${automation.content.length} queued or posted clip copies.`, 'Library clips and published posts stay.']
      },
      run: async (input) => {
        deleteAutomation(input.automationId)
        host.dataChanged('automations')
        return { deleted: true, summary: 'Automation deleted' }
      }
    },
    {
      name: 'add_clips_to_automation',
      title: 'Added clips to an automation',
      description: 'Copy Library clips into an automation\'s posting queue (up to 30 at a time). When the automation is switched on, the user approves first, since the clips will post publicly.',
      inputSchema: object({
        automationId: { type: 'string', pattern: ID_PATTERN },
        runId: runIdProperty,
        clipIndices: { type: 'array', items: clipIndexProperty, minItems: 1, maxItems: 30 }
      }, ['automationId', 'runId', 'clipIndices']),
      // A switched-on automation publishes whatever is queued at its next time (BUG-012).
      confirm: async (input) => {
        const automation = findAutomation(input.automationId)
        if (!automation.enabled) return null
        const indices = input.clipIndices as number[]
        const titles = await runOutput(input.runId).then(({ output }) =>
          indices.map((index) => output.clips.find((clip) => clip.clip_index === index)?.summary || `Clip ${index + 1}`), () => null)
        return [
          `Add ${indices.length} ${indices.length === 1 ? 'clip' : 'clips'} to “${automation.name}”, which is switched on.`,
          ...(titles ? [`Clips: ${titles.map((title) => `“${title}”`).join(', ')}`] : []),
          `They post publicly, one at each scheduled time, to: ${await automationTargets(automation)}`,
          `Every day at ${automation.times.join(', ') || 'no times yet'} (${automation.timezone})`
        ]
      },
      fingerprint: (input) => automationFingerprint(input.automationId),
      run: async (input) => {
        const automations = await addLibraryClipsToAutomation(input.automationId, libraryPath(input.runId), input.clipIndices)
        host.dataChanged('automations')
        const automation = automations.find((item) => item.id === input.automationId)
        return { queued: automation?.content.filter((item) => item.status === 'queued').length ?? null, summary: `${(input.clipIndices as number[]).length} clip(s) added` }
      }
    },
    {
      name: 'edit_automation_clip',
      title: 'Edited a queued clip',
      description: 'Change the title and caption of a clip in an automation queue. When the automation is switched on, the user approves first.',
      inputSchema: object({
        automationId: { type: 'string', pattern: ID_PATTERN },
        contentId: { type: 'string', pattern: ID_PATTERN },
        title: { type: 'string', minLength: 1, maxLength: 500 },
        caption: { type: 'string', maxLength: 63206 }
      }, ['automationId', 'contentId']),
      // The scheduler posts the queued title and caption as they are (BUG-012).
      confirm: async (input) => {
        const automation = findAutomation(input.automationId)
        const item = automation.content.find((content) => content.id === input.contentId)
        if (!automation.enabled || !item) return null
        const edited = { ...item, title: (input.title as string | undefined) ?? item.title, caption: (input.caption as string | undefined) ?? item.caption }
        return [
          `Change “${item.title}” in “${automation.name}”, which is switched on.`,
          `Title: ${edited.title}`,
          captionLine(automation, edited),
          `It posts publicly to: ${await automationTargets(automation)}`
        ]
      },
      fingerprint: (input) => {
        const item = findAutomation(input.automationId).content.find((content) => content.id === input.contentId)
        return automationFingerprint(input.automationId, item ? [item.title, item.caption] : null)
      },
      run: async (input) => {
        const item = findAutomation(input.automationId).content.find((content) => content.id === input.contentId)
        if (!item) throw new AssistantToolError('No clip with that contentId in this automation.')
        updateAutomationContent(input.automationId, input.contentId, { title: (input.title as string | undefined) ?? item.title, caption: (input.caption as string | undefined) ?? item.caption })
        host.dataChanged('automations')
        return { saved: true, summary: 'Clip details saved' }
      }
    },
    {
      name: 'move_automation_clip',
      title: 'Reordered a queue',
      description: 'Move a queued clip before another queued clip, or to the end when beforeContentId is omitted. When the automation is switched on, the user approves first.',
      inputSchema: object({
        automationId: { type: 'string', pattern: ID_PATTERN },
        contentId: { type: 'string', pattern: ID_PATTERN },
        beforeContentId: { type: 'string', pattern: ID_PATTERN }
      }, ['automationId', 'contentId']),
      // The order decides which clip a switched-on automation publishes next (BUG-012).
      confirm: (input) => {
        const automation = findAutomation(input.automationId)
        if (!automation.enabled) return null
        let content: AutomationContent[]
        // An impossible move changes nothing; run reports why.
        try { content = reorderQueuedContent(automation.content, String(input.contentId), (input.beforeContentId as string | undefined) ?? null) } catch { return null }
        const item = automation.content.find((entry) => entry.id === input.contentId)
        const before = automation.content.find((entry) => entry.id === input.beforeContentId)
        const next = nextAutomationContent({ ...automation, content })
        return [
          `Reorder the queue of “${automation.name}”, which is switched on.`,
          `Move “${item?.title ?? 'this clip'}” ${before ? `before “${before.title}”` : 'to the end'}.`,
          `Next to post: ${next ? `“${next.title}”` : 'nothing is ready to post'}`
        ]
      },
      fingerprint: (input) => automationFingerprint(input.automationId, findAutomation(input.automationId).content.map((entry) => [entry.id, entry.status])),
      run: async (input) => {
        reorderAutomationContent(input.automationId, input.contentId, input.beforeContentId ?? null)
        host.dataChanged('automations')
        return { moved: true, summary: 'Queue reordered' }
      }
    },
    {
      name: 'remove_automation_clip',
      title: 'Remove a clip from a queue',
      description: 'Remove a clip from an automation queue. The original Library clip stays.',
      inputSchema: object({ automationId: { type: 'string', pattern: ID_PATTERN }, contentId: { type: 'string', pattern: ID_PATTERN } }, ['automationId', 'contentId']),
      destructive: true,
      confirm: (input) => {
        const automation = findAutomation(input.automationId)
        const item = automation.content.find((content) => content.id === input.contentId)
        return [`Remove “${item?.title ?? 'this clip'}” from “${automation.name}”.`, 'The Library clip stays.']
      },
      run: async (input) => {
        removeAutomationContent(input.automationId, input.contentId)
        host.dataChanged('automations')
        return { removed: true, summary: 'Removed from queue' }
      }
    },
    {
      name: 'run_automation_now',
      title: 'Post the next clip now',
      description: 'Publish the next queued clip of an automation right now, instead of waiting for its next scheduled time.',
      inputSchema: object({ automationId: { type: 'string', pattern: ID_PATTERN } }, ['automationId']),
      // The card names the clip the queue would post, chosen the way the scheduler chooses (BUG-013).
      confirm: async (input) => {
        const automation = findAutomation(input.automationId)
        if (automationBusy(automation.id)) throw new AssistantToolError(AUTOMATION_BUSY)
        const next = nextAutomationContent(automation)
        if (!next) throw new AssistantToolError(`No clip in “${automation.name}” is ready to post. Clips waiting for a TikTok review or with an unapplied caption draft are skipped.`)
        return [
          `Publish “${next.title}” from “${automation.name}” now.`,
          captionLine(automation, next),
          `Public post to: ${await automationTargets(automation)}`
        ]
      },
      fingerprint: (input) => automationFingerprint(input.automationId, nextShown(findAutomation(input.automationId))),
      run: async (input) => {
        // The fingerprint held, so this is the clip on the card: post exactly that one.
        const next = nextAutomationContent(findAutomation(input.automationId))
        if (!next) throw new AssistantToolError('No clip in this automation is ready to post.')
        // Checked in the same tick as runAutomation's own check, which would return without posting (BUG-075).
        if (automationBusy(input.automationId as string)) throw new AssistantToolError(AUTOMATION_BUSY)
        const automations = await runAutomation(input.automationId, undefined, next.id)
        host.dataChanged('automations')
        host.dataChanged('posts')
        // The result comes from what happened to this clip, not from the automation's last message.
        const automation = automations.find((item) => item.id === input.automationId)
        const item = automation?.content.find((entry) => entry.id === next.id)
        if (!automation || !item || item.status === 'posting') {
          // The workspace changed during the run: the post may have gone out.
          throw new AssistantToolError('The Zernio workspace changed while posting, so BridgeClip can’t tell whether the clip went out. Check Posts or your Zernio dashboard before posting it again.')
        }
        if (item.status === 'posted') return { posted: true, clip: item.title, postId: item.postId, summary: 'Posted' }
        if (item.status === 'needs_review') {
          const reason = (item.error ?? 'Zernio didn’t confirm the post.').trim()
          const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`
          throw new AssistantToolError(`“${item.title}” needs review: ${sentence}${/check posts/i.test(sentence) ? '' : ' It may have gone out; check Posts before returning it to the queue.'}`)
        }
        throw new AssistantToolError(`“${item.title}” was not posted: ${automation.lastError ?? 'the run stopped before posting.'}`)
      }
    },

    // ── Social accounts and posting ───────────────────────────────────────
    {
      name: 'list_social_accounts',
      title: 'Checked social accounts',
      description: 'Social accounts connected through Zernio, grouped by profile, and whether each can post. Connecting new accounts is done by the user in the Accounts page.',
      inputSchema: object({}),
      readOnly: true,
      run: async () => {
        if (!loadSettings().zernioApiKey) return { connected: false, note: 'No Zernio key is saved. The user adds it in Settings, then connects accounts in Accounts.' }
        const overview = await getZernioOverview().catch(() => readCachedOverview())
        if (!overview) throw new AssistantToolError('Could not reach Zernio. Try again shortly.')
        return {
          connected: true,
          profiles: overview.profiles.map((profile) => ({ profileId: profile.id, name: profile.name, isDefault: Boolean(profile.isDefault) })),
          accounts: overview.accounts.map((account) => ({
            accountId: account.id,
            platform: account.platform,
            handle: account.username,
            displayName: account.displayName,
            profileId: account.profileId,
            canPost: isPostableAccount(account),
            health: account.health,
            needsReconnect: account.needsReconnect
          }))
        }
      }
    },
    {
      name: 'post_clip',
      title: 'Post a clip',
      description: 'Publish (or schedule) a Library clip to one or more connected accounts. TikTok needs the user to review TikTok\'s settings and consent in the app, so TikTok accounts are refused here: tell the user to post TikTok from the Library\'s Post dialog. The caption defaults to the clip title plus hashtags from its tags. If Zernio did not confirm a post, retry with the same clip and the same accounts: that replays the same request instead of posting again. If Zernio says the safe retry window ended, ask the user to check their Zernio dashboard; only if the post is not there, call again with newPost.',
      inputSchema: object({
        runId: runIdProperty,
        clipIndex: clipIndexProperty,
        accountIds: { type: 'array', items: { type: 'string', pattern: ID_PATTERN }, minItems: 1, maxItems: 10 },
        caption: { type: 'string', maxLength: 63206 },
        youtubeTitle: { type: 'string', maxLength: 100 },
        youtubeVisibility: { type: 'string', enum: ['public', 'unlisted', 'private'] },
        youtubeMadeForKids: { type: 'boolean', description: 'Default false.' },
        instagramShareToFeed: { type: 'boolean', description: 'Default true.' },
        facebookFormat: { type: 'string', enum: ['feed', 'reel'] },
        threadsTopicTag: { type: 'string', maxLength: 50 },
        scheduleAt: { type: 'string', maxLength: 40, description: 'ISO 8601 date-time to schedule instead of posting now, e.g. 2026-10-02T09:00:00-04:00.' },
        timezone: { type: 'string', maxLength: 64, description: 'IANA time zone for a scheduled post. Default: this computer\'s.' },
        newPost: { type: 'boolean', description: 'Only after Zernio did not confirm an earlier post of this clip to these accounts AND the user has checked their Zernio dashboard and it is not there: start a new post instead of replaying that one. Default false.' }
      }, ['runId', 'clipIndex', 'accountIds']),
      describe: (input) => input.scheduleAt ? 'Schedule a post' : 'Post a clip',
      confirm: async (input) => {
        const prepared = await preparePost(input)
        preparedPosts.set(input, prepared)
        return postCardLines(prepared, input.newPost === true)
      },
      fingerprint: (input) => postFingerprint(input),
      run: async (input) => {
        // The request the card was built from, when there was a card; its fingerprint held, or nothing would run.
        const { request } = preparedPosts.get(input) ?? await preparePost(input)
        preparedPosts.delete(input)
        // A finished earlier attempt starts clean; one Zernio never confirmed is replayed (BUG-014).
        releaseAttempt(request.attemptId, { startNew: input.newPost === true })
        const result = await publishClip(request, () => {})
        host.dataChanged('posts')
        host.dataChanged('library')
        return { outcome: result.outcome, message: result.message, warnings: result.warnings, post: result.post ? postView(result.post) : null, summary: result.message }
      }
    },
    {
      name: 'list_posts',
      title: 'Checked posts',
      description: 'Recent posts made from BridgeClip with their status on each platform. Set refresh to fetch the latest status from Zernio first.',
      inputSchema: object({ refresh: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 25.' } }),
      readOnly: true,
      run: async (input) => {
        if (input.refresh) {
          await refreshPosts(true).catch(() => null)
          host.dataChanged('posts')
        }
        return { posts: listPosts().slice(0, (input.limit as number | undefined) ?? 25).map(postView) }
      }
    },
    {
      name: 'cancel_scheduled_post',
      title: 'Cancel a scheduled post',
      description: 'Cancel a scheduled post before it publishes.',
      inputSchema: object({ postId: { type: 'string', pattern: ID_PATTERN } }, ['postId']),
      destructive: true,
      confirm: (input) => {
        const post = listPosts().find((item) => item.id === input.postId)
        return [`Cancel the scheduled post “${post?.clipTitle ?? input.postId}”${post?.scheduledFor ? ` (${new Date(post.scheduledFor).toLocaleString()})` : ''}.`]
      },
      run: async (input) => {
        await cancelPost(input.postId)
        host.dataChanged('posts')
        return { cancelled: true, summary: 'Post cancelled' }
      }
    },
    {
      name: 'reschedule_post',
      title: 'Reschedule a post',
      description: 'Move a scheduled post to a new time.',
      inputSchema: object({ postId: { type: 'string', pattern: ID_PATTERN }, scheduleAt: { type: 'string', maxLength: 40 }, timezone: { type: 'string', maxLength: 64 } }, ['postId', 'scheduleAt']),
      confirm: (input) => {
        const post = listPosts().find((item) => item.id === input.postId)
        const { scheduledFor, timezone } = checkedSchedule(input.scheduleAt, input.timezone, post ? Date.parse(post.uploadedAt) : undefined)
        return [`Reschedule “${post?.clipTitle ?? input.postId}” to ${scheduleText(scheduledFor, timezone)}.`]
      },
      run: async (input) => {
        const post = listPosts().find((item) => item.id === input.postId)
        const { scheduledFor, timezone } = checkedSchedule(input.scheduleAt, input.timezone, post ? Date.parse(post.uploadedAt) : undefined)
        await reschedulePost(input.postId, scheduledFor, timezone)
        host.dataChanged('posts')
        return { rescheduled: true, summary: 'Post rescheduled' }
      }
    },
    {
      name: 'retry_post',
      title: 'Retry a failed post',
      description: 'Retry a post that failed on one or more platforms.',
      inputSchema: object({ postId: { type: 'string', pattern: ID_PATTERN } }, ['postId']),
      confirm: (input) => {
        const post = listPosts().find((item) => item.id === input.postId)
        return [`Retry publishing “${post?.clipTitle ?? input.postId}” to the platforms where it failed.`]
      },
      run: async (input) => {
        const posts = await retryPost(input.postId)
        host.dataChanged('posts')
        const post = posts.find((item) => item.id === input.postId)
        return { post: post ? postView(post) : null, summary: post ? `Post ${post.status}` : 'Retried' }
      }
    },

    // ── Settings ──────────────────────────────────────────────────────────
    {
      name: 'get_settings',
      title: 'Read settings',
      description: 'BridgeClip settings: the AI provider and transcription choices, whether API keys are saved (never the keys), the Library folder, custom vocabulary for transcription, Jev editorial review and web research switches (these two apply only with OpenRouter).',
      inputSchema: object({}),
      readOnly: true,
      run: async () => {
        const settings = publicSettings(loadSettings())
        return {
          aiProvider: settings.aiProvider,
          transcriptionSource: settings.transcriptionSource,
          ...(settings.transcriptionSource === 'local' ? { localWhisperMode: settings.localWhisperMode, localWhisperModel: settings.localWhisperModel } : {}),
          ...(settings.transcriptionSource === 'endpoint' ? { transcriptionEndpointModel: settings.transcriptionEndpointModel } : {}),
          ...(settings.transcriptionSource === 'gemini' ? { geminiTranscriptionModel: settings.geminiTranscriptionModel } : {}),
          geminiDecisionReview: settings.geminiDecisionReview,
          ...(settings.geminiDecisionReview === 'on' ? { geminiDecisionModel: settings.geminiDecisionModel } : {}),
          ...(settings.aiProvider === 'gemini' ? { geminiModel: settings.geminiModel } : {}),
          ...(settings.aiProvider === 'openai-compatible' ? { openaiCompatibleModel: settings.openaiCompatibleModel } : {}),
          ...(settings.aiProvider === 'claude-plan' ? { claudePlanModel: settings.claudePlanModel, claudePlanEffort: settings.claudePlanEffort } : {}),
          ...(settings.aiProvider === 'agy-plan' ? { agyPlanModel: settings.agyPlanModel } : {}),
          openrouterKeySaved: settings.openrouterConfigured,
          geminiKeySaved: settings.geminiConfigured,
          openaiCompatibleKeySaved: settings.openaiCompatibleConfigured,
          zernioKeySaved: settings.zernioConfigured,
          libraryFolder: settings.outputDirectory,
          customVocabulary: settings.customVocabulary,
          jevEditorialReview: settings.jevEnabled === 'on',
          jevVisualContext: settings.jevVisualContext === 'on',
          sourceWebResearch: settings.sourceContextWebResearch === 'on'
        }
      }
    },
    {
      name: 'update_settings',
      title: 'Update settings',
      description: 'Change custom vocabulary (names and terms that help transcription), Jev editorial review, Jev visual context, or web research for source context. API keys and the Library folder can only be changed by the user in Settings.',
      inputSchema: object({
        addVocabulary: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 49 }, minItems: 1, maxItems: 200, description: 'Terms to add; the others stay. Use this to add a word.' },
        removeVocabulary: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 49 }, minItems: 1, maxItems: 200, description: 'Terms to take off; the others stay.' },
        replaceVocabulary: { type: 'string', maxLength: 8000, description: 'The whole new list, one term per line, only when the user wants a new list. Terms that are not in it are lost, so the user is asked first.' },
        jevEditorialReview: { type: 'boolean' },
        jevVisualContext: { type: 'boolean' },
        sourceWebResearch: { type: 'boolean' }
      }),
      confirm: (input) => {
        const current = loadSettings()
        const enabling = [
          input.jevEditorialReview === true && current.jevEnabled !== 'on' ? 'Jev editorial review' : null,
          input.jevVisualContext === true && current.jevVisualContext !== 'on' ? 'Jev visual context' : null,
          input.sourceWebResearch === true && current.sourceContextWebResearch !== 'on' ? 'web research for source context' : null
        ].filter(Boolean)
        const lost = typeof input.replaceVocabulary === 'string' ? lostTerms(current.customVocabulary, vocabularyChange(current.customVocabulary, input)) : []
        const lines = [
          ...(enabling.length ? [`Turn on ${enabling.join(', ')}.`, 'These make extra OpenRouter requests on every job, which costs more credit.'] : []),
          ...(lost.length ? [`Replace your custom vocabulary. ${lost.length === 1 ? 'This term goes' : `These ${lost.length} terms go`}: ${lost.join(', ')}.`] : [])
        ]
        return lines.length ? lines : null
      },
      // A word added while the card is open would go with the old list without being named.
      fingerprint: (input) => (typeof input.replaceVocabulary === 'string' ? loadSettings().customVocabulary : ''),
      run: async (input) => {
        const current = loadSettings()
        const customVocabulary = vocabularyChange(current.customVocabulary, input)
        const flag = (value: unknown, fallback: string): string => typeof value === 'boolean' ? (value ? 'on' : 'off') : fallback
        savePublicSettings({
          ...publicSettings(current),
          outputDirectory: current.outputDirectory,
          pythonPath: current.pythonPath,
          customVocabulary,
          jevEnabled: flag(input.jevEditorialReview, current.jevEnabled),
          jevVisualContext: flag(input.jevVisualContext, current.jevVisualContext),
          sourceContextWebResearch: flag(input.sourceWebResearch, current.sourceContextWebResearch)
        })
        host.dataChanged('settings')
        return { saved: true, customVocabulary, summary: 'Settings saved' }
      }
    }
  ]
  return tools
}
