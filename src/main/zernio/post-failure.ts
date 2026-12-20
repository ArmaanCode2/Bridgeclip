import { ZernioApiError } from './client'
import { ZernioStorageError } from './posts-upload'

/**
 * Posting can't go ahead for a reason that isn't the clip's: the Zernio profile or an account
 * changed or can't post, or BridgeClip's post history has no room. Keeps Error's name, so IPC
 * shows the message as before.
 */
export class PostBlockedError extends Error {}

/** Create-request failures known to have left no post: Zernio refused the request, or it was never sent. */
const nothingPosted = new WeakSet<object>()

export function markNothingPosted<T>(error: T): T {
  if (error !== null && typeof error === 'object') nothingPosted.add(error)
  return error
}

export function isNothingPosted(error: unknown): boolean {
  return error !== null && typeof error === 'object' && nothingPosted.has(error)
}

/**
 * How an automation treats a post that failed (BUG-063, BUG-064):
 * - 'may_exist': the create request may have reached Zernio. The clip waits in Needs review.
 * - 'clip': something about this clip (before the create request, or Zernio found the request
 *   invalid: 400 or 422). It stays queued, marked, behind the other clips.
 * - 'blocked': the account, profile or plan, a platform's limit, or a full post history. The clip
 *   keeps its place, the automation shows why, and the slot stays used.
 * - 'temporary': nothing was posted and trying again soon can work (no connection, Zernio busy,
 *   its shared request limit). The clip keeps its place and the slot is tried again.
 * Anything else keeps the earlier rule: Needs review once the create step began, otherwise 'clip'.
 */
export type PostFailureKind = 'may_exist' | 'clip' | 'blocked' | 'temporary'

export function classifyPostFailure(error: unknown, { submissionStarted }: { submissionStarted: boolean }): PostFailureKind {
  if (error instanceof PostBlockedError) return 'blocked'
  if (submissionStarted && !isNothingPosted(error)) return 'may_exist'
  if (!(error instanceof ZernioApiError)) return 'clip'
  // A failed upload stays with its clip, as before: Run now moves on to a fresh clip and Retry clip
  // tries this one again. Storage's statuses are not Zernio's, so they say nothing about the account.
  if (error instanceof ZernioStorageError) return 'clip'
  if (error.status === 401 || error.status === 402 || error.status === 403) return 'blocked'
  // Zernio's shared limit holds every request back locally until it resets, so trying the slot again
  // sends nothing meanwhile. A platform's or an account's limit lasts hours: retrying would only repeat it.
  if (error.status === 429) return error.rateLimitScope === 'request' ? 'blocked' : 'temporary'
  if (error.status === 0 || error.status >= 500) return 'temporary'
  // Any other answer to the create request is not known to be about the clip: it keeps the earlier rule.
  if (submissionStarted && error.status !== 400 && error.status !== 422) return 'may_exist'
  return 'clip'
}
