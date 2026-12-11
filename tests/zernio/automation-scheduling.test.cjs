'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { loadMain, tempDir, fakeElectron, ROOT } = require('./support/load-main.cjs')
const { createMockZernio } = require('./support/mock-zernio.cjs')
const { createPostingMock } = require('./support/mock-posts.cjs')

const SOURCE = { title: 'How reliable automations work', description: 'A long discussion.', channel: 'Example channel', url: 'https://www.youtube.com/watch?v=hqP9fivmBqI' }
const TRANSCRIPT = 'Building reliable automations starts with accurate transcripts.'
const POST = { platform: 'youtube', title: 'Why Accurate Transcripts Matter', caption: 'Accurate transcripts are the foundation for reliable automations.', tags: ['automation'], categoryId: '28', topicTag: null, evidence: 'accurate transcripts' }
const entry = "export * as automations from './src/main/automations'; export * as settings from './src/main/settings-store'"
const FFMPEG = fs.existsSync(path.join(ROOT, 'engine-bin/ffmpeg')) ? path.join(ROOT, 'engine-bin/ffmpeg') : 'ffmpeg'

async function waitFor(check, message) {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function scheduledBank(t, colors) {
  const { dir, cleanup } = tempDir('bridgeclip-scheduling-')
  const posting = createPostingMock()
  const chat = { delay: 0, started: 0 }
  const mock = await createMockZernio({ apiKey: 'schedule-key', extraRoutes: [...posting.routes,
    { method: 'POST', path: '/speech', auth: false, handler: (ctx) => ctx.json(200, { text: TRANSCRIPT }) },
    { method: 'POST', path: '/chat', auth: false, handler: async (ctx) => {
      chat.started++
      if (chat.delay) await new Promise((resolve) => setTimeout(resolve, chat.delay))
      ctx.json(200, { choices: [{ message: { content: JSON.stringify({ posts: [POST] }) } }] })
    } }
  ] })
  const env = { BRIDGECLIP_ZERNIO_API_URL: mock.apiUrl, BRIDGECLIP_E2E_TRANSCRIPTION_URL: `${mock.url}/speech`, BRIDGECLIP_E2E_OPENROUTER_URL: `${mock.url}/chat`, PATH: `${process.env.PATH}${path.delimiter}${path.join(ROOT, 'engine-bin')}` }
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await mock.close(); cleanup()
  })
  const { electron } = fakeElectron(dir)
  const main = loadMain(entry, { electron })
  main.settings.replaceApiKey('zernioApiKey', 'schedule-key')
  main.settings.replaceApiKey('openrouterApiKey', 'test-only')
  const library = path.join(dir, 'library'); const run = path.join(library, 'run-one'); fs.mkdirSync(run, { recursive: true })
  main.settings.savePublicSettings({ outputDirectory: library, pythonPath: 'python3' })
  const clips = colors.map((color, index) => {
    const clip = path.join(run, `clip_${index}.mp4`)
    execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=360x640:d=2:r=15`, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', clip])
    return clip
  })
  fs.writeFileSync(path.join(run, 'job_output.json'), JSON.stringify({ source_video_title: SOURCE.title, source_video_description: SOURCE.description, source_video_channel: SOURCE.channel, source_video_url: SOURCE.url,
    clips: clips.map((clip, index) => ({ clip_index: index, s3_url: `file://${clip}`, duration_ms: 2000, start_time_ms: 0, end_time_ms: 2000, summary: `Clip ${index}`, virality_score: 0.8 })) }))
  const [created] = main.automations.createAutomation('Scheduled')
  const profile = mock.state.profiles[0]; const account = mock.addAccount('youtube', profile._id)
  await main.automations.updateAutomation(created.id, { name: created.name, enabled: true, profileId: profile._id, metadataMode: 'manual', timezone: 'UTC', times: ['12:00'], youtubeVisibility: 'unlisted', youtubeMadeForKids: false, accounts: [{ platform: 'youtube', accountId: account._id }] })
  await main.automations.addLibraryClipsToAutomation(created.id, run, colors.map((_, index) => index))
  return { main, electron, mock, posting, chat, run, dir, id: created.id, bank: () => main.automations.listAutomations()[0] }
}

test('a slot that comes due during a long enhancement posts when the lock frees, and a draft holds only its own clip', async (t) => {
  const f = await scheduledBank(t, ['blue', 'red', 'green'])
  const [first, second, third] = f.bank().content
  f.chat.delay = 800
  const enhancing = f.main.automations.enhanceAutomationContent(f.id, first.id, { source: SOURCE, research: false })
  await waitFor(() => f.chat.started === 1, 'enhancement reached the writer')
  const slot = { time: '12:00', date: '2026-09-28' }
  await f.main.automations.runAutomation(f.id, slot)
  assert.equal(f.posting.state.creates.length, 0, 'the lock is held, so nothing posts yet')
  assert.equal(f.bank().lastSlots['12:00'], undefined, 'the slot is not consumed while waiting')
  await enhancing
  f.chat.delay = 0
  await waitFor(() => f.posting.state.creates.length === 1 && f.bank().content[1].status === 'posted', 'the deferred slot posted')
  let bank = f.bank()
  assert.equal(bank.lastSlots['12:00'], slot.date)
  assert.ok(bank.content[0].metadataDraft, 'the enhanced clip keeps its draft for review')
  assert.equal(bank.content[0].status, 'queued')
  assert.equal(bank.content[1].id, second.id)
  assert.equal(bank.lastError, null)
  await f.main.automations.runAutomation(f.id, slot)
  assert.equal(f.posting.state.creates.length, 1, 'a slot posts once')

  // Past the deferral window, the slot is reported as missed rather than posted late.
  f.chat.delay = 800
  const again = f.main.automations.enhanceAutomationContent(f.id, third.id, { research: false })
  await waitFor(() => f.chat.started === 2, 'second enhancement reached the writer')
  const later = { time: '12:00', date: '2026-09-29' }
  await f.main.automations.runAutomation(f.id, later)
  const realNow = Date.now
  Date.now = () => realNow() + 2 * 3_600_000
  try { await again } finally { Date.now = realNow }
  await waitFor(() => f.bank().lastSlots['12:00'] === later.date, 'the missed slot was recorded')
  bank = f.bank()
  assert.match(bank.lastError, /12:00 post was skipped/)
  assert.equal(bank.lastErrorAcknowledged, false)
  assert.equal(f.posting.state.creates.length, 1)

  // Only clips with drafts remain: nothing posts, and the warning says why.
  await f.main.automations.runAutomation(f.id)
  bank = f.bank()
  assert.match(bank.lastError, /Apply or discard the enhanced metadata drafts/)
  assert.equal(f.posting.state.creates.length, 1)
  // Discarding a draft clears only that warning, never an unrelated one.
  f.main.automations.resolveAutomationMetadataDraft(f.id, first.id, bank.content[0].metadataDraft.id, false)
  assert.equal(f.bank().lastError, null)
  const store = path.join(f.electron.app.getPath('userData'), fs.readdirSync(f.electron.app.getPath('userData')).find((name) => /^automations-.*\.json$/.test(name)))
  const saved = JSON.parse(fs.readFileSync(store, 'utf8'))
  saved.automations[0].lastError = 'The selected Zernio profile is over its account limit.'
  fs.writeFileSync(store, JSON.stringify(saved))
  const reloaded = loadMain(entry, { electron: f.electron })
  const withDraft = reloaded.automations.listAutomations()[0].content[2]
  reloaded.automations.resolveAutomationMetadataDraft(f.id, withDraft.id, withDraft.metadataDraft.id, false)
  assert.equal(reloaded.automations.listAutomations()[0].lastError, 'The selected Zernio profile is over its account limit.')
})

test('each new blocked slot warns again after an acknowledgement, but repeat ticks of one slot do not', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-blocked-slots-')
  try {
    const main = loadMain(entry, { electron: fakeElectron(dir).electron })
    main.settings.replaceApiKey('zernioApiKey', 'blocked-key')
    main.settings.savePublicSettings({ outputDirectory: path.join(dir, 'library'), pythonPath: 'python3' })
    const [created] = main.automations.createAutomation('Empty')
    const store = path.join(dir, 'userData', fs.readdirSync(path.join(dir, 'userData')).find((name) => /^automations-.*\.json$/.test(name)))
    const saved = JSON.parse(fs.readFileSync(store, 'utf8'))
    Object.assign(saved.automations[0], { enabled: true, times: ['12:00'] })
    fs.writeFileSync(store, JSON.stringify(saved))
    const fresh = loadMain(entry, { electron: fakeElectron(dir).electron })
    const day = (date) => ({ time: '12:00', date })
    let [automation] = await fresh.automations.runAutomation(created.id, day('2026-09-28'))
    assert.equal(automation.lastError, 'No queued clips are available.')
    assert.equal(automation.lastErrorAcknowledged, false)
    fresh.automations.acknowledgeAutomationWarnings(created.id)
    ;[automation] = await fresh.automations.runAutomation(created.id, day('2026-09-28'))
    assert.equal(automation.lastErrorAcknowledged, true, 'the same slot ticking again stays acknowledged')
    ;[automation] = await fresh.automations.runAutomation(created.id, day('2026-09-29'))
    assert.equal(automation.lastErrorAcknowledged, false, 'the next day’s stall warns again')
    fresh.automations.acknowledgeAutomationWarnings(created.id)
    ;[automation] = await fresh.automations.runAutomation(created.id)
    assert.equal(automation.lastErrorAcknowledged, false, 'a manual run warns again')
  } finally { cleanup() }
})

// ---- BUG-011: a daily time that passed minutes ago does not post just because of a save ----

/** Runs the scheduler's step for one moment: every slot dueSlots would return then. */
async function tickAt(f, at, slot) {
  const realNow = Date.now
  Date.now = () => at
  try { await f.main.automations.runAutomation(f.id, slot) } finally { Date.now = realNow }
}

async function saveAt(f, at, change) {
  const current = f.bank()
  const realNow = Date.now
  Date.now = () => at
  try {
    await f.main.automations.updateAutomation(f.id, {
      name: current.name, enabled: current.enabled, profileId: current.profileId, metadataMode: current.metadataMode, timezone: current.timezone,
      times: current.times, youtubeVisibility: current.youtubeVisibility, youtubeMadeForKids: current.youtubeMadeForKids, accounts: current.accounts, ...change
    })
  } finally { Date.now = realNow }
}

test('adding a time, or switching on, three minutes after it does not post until the next day (BUG-011)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const at = Date.parse('2026-09-28T14:03:00Z')
  const slot = { time: '14:00', date: '2026-09-28' }

  await saveAt(f, at, { times: ['12:00', '14:00'] })
  await tickAt(f, at, slot)
  assert.equal(f.posting.state.uploads.length, 0, 'a time added at 14:03 for 14:00 does not post today')
  assert.equal(f.bank().content[0].status, 'queued')

  await saveAt(f, at + 60_000, { enabled: false })
  await saveAt(f, at + 60_000, { enabled: true })
  await tickAt(f, at + 60_000, slot)
  assert.equal(f.posting.state.uploads.length, 0, 'switching on at 14:04 does not post the 14:00 slot')

  await saveAt(f, at + 60_000, { timezone: 'Asia/Kolkata', times: ['19:30'] })
  await tickAt(f, at + 60_000, { time: '19:30', date: '2026-09-28' })
  assert.equal(f.posting.state.uploads.length, 0, 'a new time zone whose time just passed does not post')
})

test('a slot that found the queue empty is used up, so clips added a minute later wait (BUG-011)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const queued = f.bank().content[0]
  f.main.automations.removeAutomationContent(f.id, queued.id)
  const slot = { time: '12:00', date: '2026-09-28' }
  await tickAt(f, Date.parse('2026-09-28T12:00:10Z'), slot)
  assert.equal(f.bank().lastError, 'No queued clips are available.')

  await f.main.automations.addLibraryClipsToAutomation(f.id, f.run, [0])
  await tickAt(f, Date.parse('2026-09-28T12:02:00Z'), slot)
  assert.equal(f.posting.state.uploads.length, 0, 'the clip added at 12:02 does not post in the 12:00 slot')
  assert.equal(f.bank().content.at(-1).status, 'queued')
})

// ---- BUG-063 / BUG-064: what a failed post does to the clip and the slot ----

test('no connection on the first try of a due slot: the next tick posts the first queued clip, unmarked (BUG-063)', async (t) => {
  const f = await scheduledBank(t, ['red', 'blue'])
  const [first, second] = f.bank().content
  let offline = true
  f.mock.route({ method: 'GET', path: '/api/v1/profiles', handler: (ctx) => {
    if (offline) { offline = false; ctx.req.socket.destroy(); return }
    ctx.json(200, { profiles: ctx.state.profiles })
  } })
  const slot = { time: '12:00', date: '2026-09-28' }

  await f.main.automations.runAutomation(f.id, slot)
  let bank = f.bank()
  assert.match(bank.lastError, /Could not reach Zernio/)
  assert.equal(bank.content[0].status, 'queued')
  assert.equal(bank.content[0].error, null, 'the clip is not marked, so it keeps its place')
  assert.equal(bank.lastSlots['12:00'], undefined, 'nothing was sent, so the slot is tried again')
  assert.equal(f.posting.state.uploads.length, 0)

  await f.main.automations.runAutomation(f.id, slot)
  bank = f.bank()
  assert.equal(bank.content.find((item) => item.id === first.id).status, 'posted', 'the first queued clip is the one posted')
  assert.equal(bank.content.find((item) => item.id === first.id).error, null)
  assert.equal(bank.content.find((item) => item.id === second.id).status, 'queued')
  assert.equal(bank.lastError, null)
  assert.equal(bank.lastSlots['12:00'], slot.date)
  assert.equal(f.posting.state.creates.length, 1)
})

test('a payment refusal keeps the clip in its place, with its upload, and uses the slot (BUG-064)', async (t) => {
  const f = await scheduledBank(t, ['red', 'blue'])
  const [first, second] = f.bank().content
  f.mock.failNext('POST', '/api/v1/posts', 402, { error: 'Payment required', code: 'PAYMENT_REQUIRED' })
  const today = { time: '12:00', date: '2026-09-28' }

  await f.main.automations.runAutomation(f.id, today)
  let bank = f.bank()
  const held = bank.content.find((item) => item.id === first.id)
  assert.equal(held.status, 'queued', 'Zernio answered, so nothing waits in Needs review')
  assert.equal(held.error, null)
  assert.ok(bank.lastError, 'the automation shows why')
  assert.equal(bank.lastErrorAcknowledged, false)
  assert.equal(bank.lastSlots['12:00'], today.date, 'the slot stays used until the account is sorted out')
  await f.main.automations.runAutomation(f.id, today)
  assert.equal(f.mock.requestsTo('POST', '/api/v1/posts').length, 1)

  await f.main.automations.runAutomation(f.id, { time: '12:00', date: '2026-09-29' })
  bank = f.bank()
  assert.equal(bank.content.find((item) => item.id === first.id).status, 'posted', 'the next slot posts the same clip')
  assert.equal(bank.content.find((item) => item.id === second.id).status, 'queued')
  assert.equal(f.posting.state.uploads.length, 1, 'its upload was reused')
})

test('a passing failure does not bring back a clip warning the person dismissed (BUG-063)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const [clip] = f.bank().content
  f.mock.failNext('POST', '/api/v1/posts', 400, { error: 'platforms[0].platformSpecificData.title is invalid', type: 'invalid_request_error', code: 'invalid_field_value' })
  await f.main.automations.runAutomation(f.id)
  assert.match(f.bank().content[0].error, /title is invalid/)
  f.main.automations.acknowledgeAutomationWarnings(f.id, clip.id)
  assert.equal(f.bank().content[0].warningsAcknowledged, true)

  let offline = true
  f.mock.route({ method: 'GET', path: '/api/v1/profiles', handler: (ctx) => {
    if (offline) { offline = false; ctx.req.socket.destroy(); return }
    ctx.json(200, { profiles: ctx.state.profiles })
  } })
  await f.main.automations.retryAutomationContent(f.id, clip.id)
  const bank = f.bank()
  assert.match(bank.lastError, /Could not reach Zernio/)
  assert.match(bank.content[0].error, /title is invalid/, 'the clip keeps its own last error')
  assert.equal(bank.content[0].warningsAcknowledged, true, 'and stays dismissed')
})

test('an account refusal on a retried clip keeps that clip marked, with its Retry (BUG-064)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const [clip] = f.bank().content
  f.mock.failNext('POST', '/api/v1/posts', 400, { error: 'platforms[0].platformSpecificData.title is invalid', type: 'invalid_request_error', code: 'invalid_field_value' })
  await f.main.automations.runAutomation(f.id)
  assert.match(f.bank().content[0].error, /title is invalid/)
  f.mock.failNext('POST', '/api/v1/posts', 402, { error: 'Payment required', code: 'PAYMENT_REQUIRED' })
  await f.main.automations.retryAutomationContent(f.id, clip.id)
  const bank = f.bank()
  assert.equal(bank.content[0].status, 'queued')
  assert.match(bank.content[0].error, /title is invalid/, 'the clip keeps its own last error')
  assert.notEqual(bank.lastError, null)
})

test('a create request whose connection drops after sending still waits in Needs review (BUG-064 keeps this)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  f.mock.route({ method: 'POST', path: '/api/v1/posts', handler: (ctx) => { ctx.req.socket.destroy() } })
  await f.main.automations.runAutomation(f.id, { time: '12:00', date: '2026-09-28' })
  const bank = f.bank()
  assert.equal(bank.content[0].status, 'needs_review')
  assert.match(bank.content[0].error, /didn’t confirm the post/)
  assert.equal(bank.lastSlots['12:00'], '2026-09-28')
})

// ---- BUG-073: a Submitted clip kept its full bank copy until the automation held 1,000 clips ----

const DAY = 86_400_000
const bankFileOf = (f, item) => {
  const root = path.join(f.dir, 'userData', 'automation-bank')
  return path.join(root, fs.readdirSync(root)[0], f.id, item.fileName)
}
const historyFileOf = (f) => path.join(f.dir, 'userData', `zernio-posts-${require('node:crypto').createHash('sha256').update('schedule-key').digest('hex')}.json`)
const savedPost = (f, id) => JSON.parse(fs.readFileSync(historyFileOf(f), 'utf8')).posts.find((post) => post.id === id)

test('a Submitted clip’s bank copy goes once its post is published, and its history points at the original (BUG-073)', async (t) => {
  const f = await scheduledBank(t, ['red', 'blue'])
  const [first, second] = f.bank().content
  assert.ok(fs.existsSync(bankFileOf(f, first)))
  await f.main.automations.runAutomation(f.id)
  const posted = f.bank().content.find((item) => item.id === first.id)
  assert.equal(posted.status, 'posted', 'the clip stays listed as Submitted')
  assert.equal(fs.existsSync(bankFileOf(f, first)), false, 'its copy is removed')
  assert.equal(savedPost(f, posted.postId).clipPath, first.sourceClipPath, 'post history points at the original clip')
  assert.ok(fs.existsSync(first.sourceClipPath), 'the original is untouched')
  assert.ok(fs.existsSync(bankFileOf(f, second)), 'a queued clip keeps its copy')

  // Reveal shows the original once the copy is gone.
  const revealed = []
  f.electron.shell.showItemInFolder = (file) => revealed.push(file)
  assert.equal(f.main.automations.showAutomationContentInFolder(f.id, first.id), true)
  assert.deepEqual(revealed, [first.sourceClipPath])
})

test('a post not yet confirmed published keeps its clip’s copy for up to a week; a missing original does not keep it (BUG-073)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const [clip] = f.bank().content
  await f.main.automations.runAutomation(f.id)
  const posted = f.bank().content[0]
  // Zernio still reports the post as publishing, and the copy is back on disk.
  const history = JSON.parse(fs.readFileSync(historyFileOf(f), 'utf8'))
  history.posts.find((post) => post.id === posted.postId).status = 'publishing'
  fs.writeFileSync(historyFileOf(f), JSON.stringify(history))
  fs.writeFileSync(bankFileOf(f, clip), 'copy')
  f.main.automations.releasePostedBankCopies()
  assert.ok(fs.existsSync(bankFileOf(f, clip)), 'kept while the post may still need it')

  // A week on, nothing can use the copy, even with the original gone from the Library.
  fs.rmSync(clip.sourceClipPath)
  f.main.automations.releasePostedBankCopies(Date.now() + 8 * DAY)
  assert.equal(fs.existsSync(bankFileOf(f, clip)), false)
  const revealed = []
  f.electron.shell.showItemInFolder = (file) => revealed.push(file)
  assert.equal(f.main.automations.showAutomationContentInFolder(f.id, clip.id), false, 'nothing left to reveal')
  assert.deepEqual(revealed, [])
})

/** Rewrites one bank item in the saved store, then starts the module again as after a restart. */
function editStoredItem(f, change) {
  const file = fs.readdirSync(path.join(f.dir, 'userData')).find((name) => /^automations-[a-f0-9]{64}\.json$/.test(name))
  const stored = JSON.parse(fs.readFileSync(path.join(f.dir, 'userData', file), 'utf8'))
  change(stored.automations[0].content[0])
  fs.writeFileSync(path.join(f.dir, 'userData', file), JSON.stringify(stored))
  f.main = loadMain(entry, { electron: f.electron })
  f.bank = () => f.main.automations.listAutomations()[0]
}

test('a clip from before originals were recorded keeps its copy, its only link to the Library clip (BUG-073)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const [clip] = f.bank().content
  editStoredItem(f, (item) => { delete item.sourceClipPath })
  await f.main.automations.runAutomation(f.id)
  assert.equal(f.bank().content[0].status, 'posted')
  f.main.automations.releasePostedBankCopies(Date.now() + 30 * DAY)
  assert.ok(fs.existsSync(bankFileOf(f, clip)), 'the Library matches this clip by the copy’s bytes, so the copy stays')
})

test('a posted clip whose original is gone gives up its copy; history keeps the copy’s path (BUG-073)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const [clip] = f.bank().content
  fs.rmSync(clip.sourceClipPath)
  await f.main.automations.runAutomation(f.id)
  const posted = f.bank().content[0]
  assert.equal(posted.status, 'posted')
  assert.equal(fs.existsSync(bankFileOf(f, clip)), false)
  assert.equal(savedPost(f, posted.postId).clipPath, bankFileOf(f, clip), 'nothing to point at instead')
})

test('Reveal shows a released clip’s original outside the Library too, never a network path (BUG-073)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const [clip] = f.bank().content
  const outside = path.join(f.dir, 'elsewhere', 'picked.mp4')
  fs.mkdirSync(path.dirname(outside), { recursive: true })
  fs.copyFileSync(clip.sourceClipPath, outside)
  editStoredItem(f, (item) => { item.sourceClipPath = outside })
  await f.main.automations.runAutomation(f.id)
  assert.equal(fs.existsSync(bankFileOf(f, clip)), false)
  const revealed = []
  f.electron.shell.showItemInFolder = (file) => revealed.push(file)
  assert.equal(f.main.automations.showAutomationContentInFolder(f.id, clip.id), true)
  assert.deepEqual(revealed, [outside])
  editStoredItem(f, (item) => { item.sourceClipPath = '\\\\server\\share\\picked.mp4' })
  f.electron.shell.showItemInFolder = (file) => revealed.push(file)
  assert.equal(f.main.automations.showAutomationContentInFolder(f.id, clip.id), false)
  assert.deepEqual(revealed, [outside], 'a network path is never touched')
})

test('a clip held for review keeps its copy (BUG-073)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  const [clip] = f.bank().content
  f.posting.state.nextPublish.youtube = { errorMessage: 'The video is too long for this channel' }
  await f.main.automations.runAutomation(f.id)
  assert.equal(f.bank().content[0].status, 'needs_review')
  f.main.automations.releasePostedBankCopies(Date.now() + 30 * DAY)
  assert.ok(fs.existsSync(bankFileOf(f, clip)), 'returning it to the queue needs the copy')
})

test('a slot missed while the app was closed still posts in its grace period (BUG-011 keeps this)', async (t) => {
  const f = await scheduledBank(t, ['red'])
  // Nothing was saved or attempted at 12:00; BridgeClip opens at 12:03.
  await tickAt(f, Date.parse('2026-09-28T12:03:00Z'), { time: '12:00', date: '2026-09-28' })
  await waitFor(() => f.posting.state.uploads.length === 1, 'the missed slot posts')
})

// ---- BUG-118: a daily time that passed while BridgeClip was asleep or closed ----

/**
 * One enabled automation with the given saved fields, loaded fresh. These tests need no server. So that
 * none of them can ever reach the real Zernio API, the API address is a closed port on this computer
 * unless a test has pointed it at the mock server.
 */
function dailyAutomation(dir, fields) {
  process.env.BRIDGECLIP_ZERNIO_API_URL ??= 'http://127.0.0.1:9'
  const main = loadMain(entry, { electron: fakeElectron(dir).electron })
  main.settings.replaceApiKey('zernioApiKey', 'missed-key')
  main.settings.savePublicSettings({ outputDirectory: path.join(dir, 'library'), pythonPath: 'python3' })
  const [created] = main.automations.createAutomation('Daily')
  const store = path.join(dir, 'userData', fs.readdirSync(path.join(dir, 'userData')).find((name) => /^automations-.*\.json$/.test(name)))
  const saved = JSON.parse(fs.readFileSync(store, 'utf8'))
  Object.assign(saved.automations[0], { enabled: true, timezone: 'UTC', ...fields })
  fs.writeFileSync(store, JSON.stringify(saved))
  const reload = () => loadMain(entry, { electron: fakeElectron(dir).electron }).automations
  return { id: created.id, store, reload, read: () => JSON.parse(fs.readFileSync(store, 'utf8')).automations[0] }
}

test('a daily time that was slept through is recorded as missed once, kept until acknowledged, and never posted (BUG-118)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-missed-slots-')
  try {
    const f = dailyAutomation(dir, { times: ['09:00', '21:00'], scheduleSince: '2026-09-20T00:00:00.000Z', lastSlots: { '09:00': '2026-09-27', '21:00': '2026-09-27' } })
    const automations = f.reload()
    const woke = Date.parse('2026-09-28T09:20:00Z') // the lid was closed at 08:50
    automations.noteMissedSlots(woke)
    let [automation] = automations.listAutomations()
    assert.deepEqual(automation.missed, [{ time: '09:00', date: '2026-09-28' }], 'the 21:00 post of the day before went out; today’s is still to come')
    assert.equal(automation.lastSlots['09:00'], '2026-09-28', 'the slot is used up: it is not posted late')
    assert.equal(automation.lastError, null, 'not a failed run')
    assert.equal(automation.lastRunAt, null, 'nothing was posted')
    assert.deepEqual(f.read().missed, [{ time: '09:00', date: '2026-09-28' }], 'saved')

    automations.noteMissedSlots(woke + 15_000)
    assert.equal(automations.listAutomations()[0].missed.length, 1, 'the next tick does not report it again')
    const restarted = f.reload()
    restarted.noteMissedSlots(woke + 60_000)
    assert.equal(restarted.listAutomations()[0].missed.length, 1, 'nor does a restart')

    // A later run does not clear the line, and another problem does not hide it.
    ;[automation] = await restarted.runAutomation(f.id)
    assert.equal(automation.lastError, 'No queued clips are available.')
    assert.deepEqual(automation.missed, [{ time: '09:00', date: '2026-09-28' }])
    ;[automation] = restarted.acknowledgeAutomationWarnings(f.id)
    assert.equal(automation.missed?.length ?? 0, 0, 'Acknowledge warnings clears it')
    assert.equal(f.read().missed?.length ?? 0, 0)
  } finally { cleanup() }
})

test('a time is not missed when the schedule was set after it, or when this session already handled it (BUG-118)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-missed-slots-')
  try {
    const at = Date.parse('2026-09-28T09:20:00Z')
    // Switched on at 09:10, after the 09:00 time had passed.
    const late = dailyAutomation(dir, { times: ['09:00'], scheduleSince: '2026-09-28T09:10:00.000Z' })
    let automations = late.reload()
    automations.noteMissedSlots(at)
    assert.equal(automations.listAutomations()[0].missed?.length ?? 0, 0)

    // A file from before this version has no start of schedule: it starts now, and nothing earlier is reported.
    const old = late.read()
    delete old.scheduleSince
    fs.writeFileSync(late.store, JSON.stringify({ ...JSON.parse(fs.readFileSync(late.store, 'utf8')), automations: [old] }))
    automations = late.reload()
    automations.noteMissedSlots(at)
    assert.equal(automations.listAutomations()[0].missed?.length ?? 0, 0)
    assert.equal(late.read().scheduleSince, new Date(at).toISOString())
    automations.noteMissedSlots(Date.parse('2026-09-29T09:20:00Z'))
    assert.deepEqual(automations.listAutomations()[0].missed, [{ time: '09:00', date: '2026-09-29' }], 'from then on a missed time is reported')
  } finally { cleanup() }

  const second = tempDir('bridgeclip-missed-slots-')
  try {
    // The scheduler saw this slot come due. Some outcomes leave it unstamped on purpose (a clip waiting
    // for review, a temporary failure, another task holding the automation): none of those is "missed".
    // Here: a queued clip still waiting for its TikTok review.
    const clipId = '00000000-0000-4000-8000-000000000118'
    const waiting = {
      profileId: 'profile-1', accounts: [{ accountId: 'tiktok-1', platform: 'tiktok' }], times: ['09:00'], scheduleSince: '2026-09-20T00:00:00.000Z',
      lastSlots: { '09:00': '2026-09-27' },
      content: [{ id: clipId, fileName: `${clipId}.mp4`, title: 'Clip', caption: 'Caption', transcript: null, generatedMetadata: null, sourceContext: null,
        status: 'queued', addedAt: '2026-09-20T00:00:00.000Z', postedAt: null, postId: null, error: null }]
    }
    const seen = dailyAutomation(second.dir, waiting)
    const automations = seen.reload()
    const slot = { time: '09:00', date: '2026-09-28' }
    const [automation] = await automations.runAutomation(seen.id, slot)
    assert.match(automation.lastError, /Review a queued clip for TikTok/)
    assert.equal(automation.lastSlots['09:00'], '2026-09-27', 'the slot keeps its grace period: it is not stamped')
    automations.noteMissedSlots(Date.parse('2026-09-28T09:20:00Z'))
    assert.equal(automations.listAutomations()[0].missed?.length ?? 0, 0, 'the scheduler handled this slot; it was not missed')
    // After a restart nothing remembers that, and the post did not go out: it is recorded then.
    const restarted = seen.reload()
    restarted.noteMissedSlots(Date.parse('2026-09-28T09:21:00Z'))
    assert.deepEqual(restarted.listAutomations()[0].missed, [slot])
    assert.match(restarted.listAutomations()[0].lastError, /Review a queued clip for TikTok/, 'and the review message stays')
    // A switched-off automation has no schedule to miss.
    const off = dailyAutomation(second.dir, { enabled: false, times: ['09:00'], scheduleSince: '2026-09-20T00:00:00.000Z' })
    const stopped = off.reload()
    stopped.noteMissedSlots(Date.parse('2026-09-28T09:20:00Z'))
    assert.ok(stopped.listAutomations().every((item) => item.enabled || !(item.missed?.length)))
  } finally { second.cleanup() }
})

test('every daily time missed over several days is recorded, oldest first (BUG-118)', () => {
  const { dir, cleanup } = tempDir('bridgeclip-missed-slots-')
  try {
    // Closed on Friday the 25th at 18:00, opened on Monday the 28th at 10:00.
    const f = dailyAutomation(dir, { times: ['09:00', '21:00'], scheduleSince: '2026-09-01T00:00:00.000Z', lastSlots: { '09:00': '2026-09-25', '21:00': '2026-09-24' } })
    const automations = f.reload()
    automations.noteMissedSlots(Date.parse('2026-09-28T10:00:00Z'))
    const [automation] = automations.listAutomations()
    assert.deepEqual(automation.missed, [
      { time: '21:00', date: '2026-09-25' }, { time: '09:00', date: '2026-09-26' }, { time: '21:00', date: '2026-09-26' },
      { time: '09:00', date: '2026-09-27' }, { time: '21:00', date: '2026-09-27' }, { time: '09:00', date: '2026-09-28' }
    ])
    assert.deepEqual(automation.lastSlots, { '09:00': '2026-09-28', '21:00': '2026-09-27' })
    automations.noteMissedSlots(Date.parse('2026-09-28T10:00:15Z'))
    assert.equal(automations.listAutomations()[0].missed.length, 6)
    // A long absence keeps the most recent ten.
    const long = dailyAutomation(dir, { times: ['09:00'], scheduleSince: '2026-01-01T00:00:00.000Z', lastSlots: { '09:00': '2026-08-01' } })
    const later = long.reload()
    later.noteMissedSlots(Date.parse('2026-09-28T10:00:00Z'))
    const kept = later.listAutomations().find((item) => item.id === long.id).missed
    assert.equal(kept.length, 10)
    assert.deepEqual([kept[0], kept[9]], [{ time: '09:00', date: '2026-09-19' }, { time: '09:00', date: '2026-09-28' }])
  } finally { cleanup() }
})

test('switching an automation on starts its schedule then: a time that passed earlier is not missed (BUG-118)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-missed-slots-')
  // Switching on checks the profile and its accounts with Zernio: the local mock server answers.
  const mock = await createMockZernio({ apiKey: 'missed-key' })
  const apiBefore = process.env.BRIDGECLIP_ZERNIO_API_URL
  process.env.BRIDGECLIP_ZERNIO_API_URL = mock.apiUrl
  try {
    const now = Date.now()
    const tenMinutesAgo = new Date(now - 10 * 60_000).toISOString().slice(11, 16)
    const profile = mock.state.profiles[0]
    const account = mock.addAccount('youtube', profile._id)
    // Saved long ago and switched off; its one daily time passed ten minutes before it is switched on.
    const f = dailyAutomation(dir, { enabled: false, times: [tenMinutesAgo], scheduleSince: '2026-01-01T00:00:00.000Z',
      profileId: profile._id, accounts: [{ accountId: account._id, platform: 'youtube' }] })
    const automations = f.reload()
    const [current] = automations.listAutomations()
    await automations.updateAutomation(f.id, { name: current.name, enabled: true, profileId: current.profileId, metadataMode: current.metadataMode, timezone: current.timezone,
      times: current.times, youtubeVisibility: current.youtubeVisibility, youtubeMadeForKids: current.youtubeMadeForKids, accounts: current.accounts })
    assert.ok(Date.parse(f.read().scheduleSince) >= now, 'the schedule counts from the moment it was switched on')
    automations.noteMissedSlots(now + 60_000)
    assert.equal(automations.listAutomations()[0].missed?.length ?? 0, 0)
  } finally {
    if (apiBefore === undefined) delete process.env.BRIDGECLIP_ZERNIO_API_URL; else process.env.BRIDGECLIP_ZERNIO_API_URL = apiBefore
    await mock.close()
    cleanup()
  }
})

test('a damaged list of missed posts is trimmed, never a reason to refuse the whole automations file (BUG-118)', () => {
  const { dir, cleanup } = tempDir('bridgeclip-missed-slots-')
  try {
    const good = { time: '09:00', date: '2026-09-28' }
    const f = dailyAutomation(dir, { times: ['09:00'], scheduleSince: 'not a date',
      missed: [good, { time: '9am', date: '2026-09-28' }, null, ...Array.from({ length: 12 }, (_, day) => ({ time: '09:00', date: `2026-08-${String(day + 1).padStart(2, '0')}` }))] })
    const [automation] = f.reload().listAutomations()
    assert.equal(automation.name, 'Daily', 'the automation still loads')
    assert.equal(automation.missed.length, 10)
    assert.equal(automation.missed.every((slot) => /^\d\d:\d\d$/.test(slot.time)), true)
    assert.equal(automation.scheduleSince, undefined)
  } finally { cleanup() }
})

test('the scheduler records missed times before it runs the due ones (BUG-118)', () => {
  // The tick itself runs on a timer; its order is pinned from the source.
  const source = fs.readFileSync(path.join(ROOT, 'src/main/automations.ts'), 'utf8')
  const tick = source.slice(source.indexOf('export function startAutomationScheduler'))
  const noted = tick.indexOf('noteMissedSlots(now)')
  const due = tick.indexOf('dueSlots(automation.times, automation.timezone, now)')
  assert.ok(noted > 0 && due > noted, 'noteMissedSlots(now) comes first in the tick')
})
