'use strict'
// How an automation treats a failed post (BUG-063, BUG-064): which failures park the clip in
// Needs review, which mark the clip, which leave it in its place, and which free the slot.
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('./support/load-main.cjs')

const m = loadMain(`
  export * from './src/main/zernio/post-failure'
  export { ZernioApiError, ZernioDuplicatePostError } from './src/main/zernio/client'
  export { ZernioStorageError, ZernioUploadCancelledError } from './src/main/zernio/posts-upload'
`, { electron: {} })
const { classifyPostFailure, isNothingPosted, markNothingPosted, PostBlockedError, ZernioApiError, ZernioStorageError } = m

const before = (error) => classifyPostFailure(error, { submissionStarted: false })
const after = (error) => classifyPostFailure(error, { submissionStarted: true })
const api = (status, extra = {}) => new ZernioApiError(`HTTP ${status}`, status, extra.code ?? null, extra.retryAfterSeconds ?? null, extra.scope ?? null)

test('before the create request: a passing problem frees the slot, an account problem keeps the place, the rest mark the clip', () => {
  assert.equal(before(new ZernioApiError('Could not reach Zernio.', 0, 'network_error')), 'temporary')
  assert.equal(before(new ZernioApiError('Zernio took too long to answer.', 0, 'timeout')), 'temporary')
  assert.equal(before(api(500)), 'temporary')
  assert.equal(before(api(503)), 'temporary')
  assert.equal(before(api(429, { scope: 'api' })), 'temporary', 'the shared request limit holds requests back locally until it resets')
  assert.equal(before(api(429, { scope: 'request' })), 'blocked', 'a platform or account limit does not clear in seconds')
  assert.equal(before(api(401)), 'blocked')
  assert.equal(before(api(402, { code: 'PAYMENT_REQUIRED' })), 'blocked')
  assert.equal(before(api(403, { code: 'profile_access_denied' })), 'blocked')
  assert.equal(before(new PostBlockedError('A selected account needs reconnection.')), 'blocked')
  assert.equal(before(api(400)), 'clip')
  assert.equal(before(api(422)), 'clip')
  assert.equal(before(new Error('Instagram Reels can be at most 1:30.')), 'clip')
  // A failed upload stays with its clip (Run now skips it, Retry clip retries it); storage's 403 is not an account problem.
  assert.equal(before(new ZernioStorageError('Uploading the clip to Zernio’s storage failed (HTTP 403).', 403)), 'clip')
  assert.equal(before(new ZernioStorageError('Uploading the clip to Zernio’s storage failed (HTTP 503).', 503)), 'clip')
  assert.equal(before(new ZernioStorageError('The upload was interrupted.', 0)), 'clip')
})

test('once the create request may have been sent, only a refusal Zernio answered, or a request never sent, avoids Needs review', () => {
  assert.equal(after(new Error('Zernio didn’t confirm the post.')), 'may_exist')
  assert.equal(after(new Error('Zernio’s safe retry window ended.')), 'may_exist')
  assert.equal(after(new ZernioApiError('Could not reach Zernio.', 0, 'network_error')), 'may_exist')
  assert.equal(after(api(429, { scope: 'api' })), 'may_exist', 'untagged: a refusal after a replay proves nothing')
  assert.equal(after(api(400)), 'may_exist')
  assert.equal(after(markNothingPosted(api(429, { scope: 'api' }))), 'temporary')
  assert.equal(after(markNothingPosted(api(429, { scope: 'request' }))), 'blocked')
  assert.equal(after(markNothingPosted(api(402, { code: 'PAYMENT_REQUIRED' }))), 'blocked')
  assert.equal(after(markNothingPosted(api(400))), 'clip')
  assert.equal(after(markNothingPosted(api(422))), 'clip')
  // Any other answer to the create request is not known to be about the clip: as before, Needs review.
  for (const status of [404, 405, 409, 410, 413]) assert.equal(after(markNothingPosted(api(status))), 'may_exist', String(status))
  assert.equal(before(api(404)), 'clip', 'before the create request, nothing can exist')
  assert.equal(after(new PostBlockedError('Post history is full of active posts.')), 'blocked')
  assert.equal(isNothingPosted(markNothingPosted(api(400))), true)
  assert.equal(isNothingPosted(api(429, { scope: 'api' })), false)
  assert.equal(isNothingPosted(null), false)
})
