'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

const ROOT = path.join(__dirname, '../..')

function loadTools(t) {
  const { dir, cleanup } = tempDir('bridgeclip-assistant-tools-')
  t.after(cleanup)
  const { electron } = fakeElectron(dir)
  const host = { changed: [], shown: [] }
  const mod = loadMain("export * from './src/main/assistant/bridgeclip-tools'; export { validateJobConfig } from './src/main/validation'", { electron: { ...electron, dialog: {} } })
  const tools = mod.createBridgeClipTools({
    getMainWindow: () => null,
    dataChanged: (scope) => host.changed.push(scope),
    navigate: (page, runDir) => host.shown.push([page, runDir])
  })
  return { mod, tools, host, dir }
}

test('update_review_candidates input with unused fields sent as null keeps only the fields given (BUG-081)', (t) => {
  const { tools } = loadTools(t)
  const { validateToolInput } = loadMain("export { validateToolInput } from './src/main/assistant/tool-input'")
  const tool = tools.find((entry) => entry.name === 'update_review_candidates')
  const runId = '01234567-89ab-4def-8123-456789abcdef'
  const input = validateToolInput({ runId, changes: [{ candidateId: 'cand-1', status: 'ready', title: null, captions: null, captionStyle: null }] }, tool.inputSchema)
  assert.deepEqual(input.changes, [{ candidateId: 'cand-1', status: 'ready' }])
})

test('every BridgeClip tool has a strict schema, and anything that publishes, deletes or spends asks first', (t) => {
  const { tools } = loadTools(t)
  const names = tools.map((tool) => tool.name)
  assert.equal(new Set(names).size, names.length, 'names are unique')
  for (const tool of tools) {
    assert.match(tool.name, /^[a-z_]{3,64}$/, tool.name)
    assert.equal(tool.inputSchema.type, 'object', tool.name)
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name)
    for (const key of tool.inputSchema.required ?? []) assert.ok(tool.inputSchema.properties[key], `${tool.name}.${key}`)
    assert.ok(tool.description.length > 20, tool.name)
    if (tool.destructive) assert.equal(typeof tool.confirm, 'function', `${tool.name} is destructive and must ask`)
    if (tool.readOnly) assert.equal(tool.confirm, undefined, `${tool.name} is read-only`)
  }
  for (const name of ['start_clip_job', 'post_clip', 'run_automation_now', 'delete_library_run', 'delete_clips', 'delete_automation', 'cancel_job', 'cancel_scheduled_post', 'retry_post', 'reschedule_post', 'update_settings', 'update_automation', 'remove_automation_clip', 'add_clips_to_automation', 'edit_automation_clip', 'move_automation_clip']) {
    assert.equal(typeof tools.find((tool) => tool.name === name)?.confirm, 'function', `${name} asks first`)
  }
  // Never exposed: keys, updates, TikTok consent, account sign-in.
  for (const forbidden of ['replace_api_key', 'install_update', 'approve_tiktok_review', 'connect_account']) assert.ok(!names.includes(forbidden))
})

test('start_clip_job builds a request the Create page’s validator accepts, with its defaults', (t) => {
  const { mod } = loadTools(t)
  const minimal = mod.clipJobRequestFromInput({ source: ' https://www.youtube.com/watch?v=hqP9fivmBqI ' })
  assert.deepEqual(minimal, {
    videoUrl: 'https://www.youtube.com/watch?v=hqP9fivmBqI',
    workflow: 'automatic',
    clippingMode: 'quality',
    maxClips: null,
    autoClipCount: true,
    durationRanges: ['short'],
    aspectRatio: '9:16',
    layoutStyle: 'auto',
    layoutVision: true,
    pacing: 'tight',
    videoSpeed: 1,
    includeCaptions: true,
    captionPreset: 'pop',
    includeTitle: true,
    startTimeSeconds: null,
    endTimeSeconds: null,
    bannerPlatform: null,
    bannerChannelUrl: null
  })
  assert.doesNotThrow(() => mod.validateJobConfig(minimal))
  const custom = mod.clipJobRequestFromInput({
    source: 'https://www.twitch.tv/videos/123', workflow: 'review', mode: 'economy', aspectRatio: '16:9', captions: false, captionStyle: 'neon',
    titleCard: false, durations: ['xshort', 'medium'], maxClips: 4, speed: 1.25, pacing: 'natural', layout: 'fit', startSeconds: 30, endSeconds: 900, clipRequest: '  the pricing debate '
  })
  assert.equal(custom.layoutVision, false, 'economy never pays for vision')
  assert.equal(custom.autoClipCount, false)
  assert.equal(custom.clipRequest, 'the pricing debate')
  const validated = mod.validateJobConfig(custom)
  assert.equal(validated.maxClips, 4)
  assert.equal(validated.captionPreset, 'neon')
})

test('job validation drops fields it doesn’t know, so a typo can’t ride along in the job record', (t) => {
  const { mod } = loadTools(t)
  const request = { ...mod.clipJobRequestFromInput({ source: 'https://example.com/video.mp4' }), clip_request: 'typo', speed: 2, plannerCapabilities: { maxOutputTokens: 1 } }
  const validated = mod.validateJobConfig(request)
  assert.equal('clip_request' in validated, false)
  assert.equal('speed' in validated, false)
  assert.equal(validated.plannerCapabilities, undefined)
  assert.equal(validated.videoSpeed, 1)
})

test('tools refuse run ids that could leave the Library', async (t) => {
  const { tools } = loadTools(t)
  const getRun = tools.find((tool) => tool.name === 'get_library_run')
  for (const runId of ['../secrets', '/etc', 'C:\\Windows', '11111111-1111-4111-8111-11111111111']) {
    await assert.rejects(getRun.run({ runId }, { conversationId: 'c', signal: new AbortController().signal }), /run id/)
  }
})

test('get_clip_options lists exactly the caption styles the engine and the picker know', (t) => {
  const { tools } = loadTools(t)
  return tools.find((tool) => tool.name === 'get_clip_options').run({}, {}).then((options) => {
    const ids = options.captionStyles.map((style) => style.id)
    const engine = fs.readFileSync(path.join(ROOT, 'engine/clip_engine/config.py'), 'utf8')
    const engineIds = [...engine.slice(engine.indexOf('class CaptionPreset:'), engine.indexOf('DEFAULT_CAPTION_PRESET')).matchAll(/^\s+[A-Z_]+ = "([a-z_-]+)"/gm)].map((match) => match[1])
    const picker = fs.readFileSync(path.join(ROOT, 'src/renderer/components/CaptionPresetPicker.tsx'), 'utf8')
    const pickerIds = [...picker.matchAll(/^\s{4}id: '([a-z_-]+)',$/gm)].map((match) => match[1])
    assert.deepEqual(ids, engineIds)
    assert.deepEqual(ids, pickerIds)
  })
})

test('show_in_bridgeclip asks the window to open a page or a Library run', async (t) => {
  const { tools, host, dir } = loadTools(t)
  const show = tools.find((tool) => tool.name === 'show_in_bridgeclip')
  await show.run({ page: 'automations' }, {})
  await show.run({ page: 'library', runId: '11111111-1111-4111-8111-111111111111' }, {})
  assert.deepEqual(host.shown[0], ['automations', undefined])
  assert.equal(host.shown[1][0], 'library')
  assert.equal(path.basename(host.shown[1][1]), '11111111-1111-4111-8111-111111111111')
  assert.ok(host.shown[1][1].startsWith(dir), 'inside the Library folder')
})

// ---- BUG-012 / BUG-013: what an enabled automation publishes needs approval ----

const RUN_ID = '0b0e7a4e-1f3c-4c55-9a51-6a3f1d2b7c10'

function content(id, extra = {}) {
  return { id, fileName: `${id}.mp4`, title: `Clip ${id}`, caption: `Caption ${id}`, transcript: null, generatedMetadata: null, status: 'queued', addedAt: '2026-11-01T00:00:00.000Z', postedAt: null, postId: null, error: null, ...extra }
}

function automationFixture(extra = {}) {
  return {
    id: 'auto-1', name: 'Daily', enabled: true, profileId: 'profile-1', metadataMode: 'manual',
    accounts: [{ accountId: 'acc-yt', platform: 'youtube' }], times: ['14:00'], timezone: 'UTC',
    youtubeVisibility: 'unlisted', youtubeMadeForKids: false, lastSlots: {}, content: [content('c1'), content('c2')],
    createdAt: '2026-11-01T00:00:00.000Z', lastRunAt: null, lastError: null, ...extra
  }
}

/** The tools with an in-memory automations module, so nothing touches the real store. */
function loadAutomationTools(t, automation, { zernioAccounts = null } = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-assistant-automations-')
  t.after(cleanup)
  const { electron } = fakeElectron(dir)
  const state = { automations: [automation], calls: [] }
  const list = () => structuredClone(state.automations)
  const fake = {
    listAutomations: list,
    createAutomation: () => list(),
    deleteAutomation: () => list(),
    removeAutomationContent: () => list(),
    addLibraryClipsToAutomation: async (...args) => { state.calls.push(['add', ...args]); return list() },
    updateAutomationContent: (...args) => { state.calls.push(['edit', ...args]); return list() },
    reorderAutomationContent: (...args) => { state.calls.push(['move', ...args]); return list() },
    updateAutomation: async (...args) => { state.calls.push(['update', ...args]); return list() },
    // A run posts the chosen clip, unless a test sets onRun to say what happened instead.
    runAutomation: async (...args) => {
      state.calls.push(['run', ...args])
      if (state.onRun) return state.onRun(...args)
      const item = state.automations[0].content.find((entry) => entry.id === args[2])
      if (item) Object.assign(item, { status: 'posted', postId: 'p'.repeat(24), postedAt: '2026-11-02T00:00:00.000Z' })
      return list()
    },
    automationBusy: (id) => state.busy === id
  }
  const mod = loadMain("export * from './src/main/assistant/bridgeclip-tools'; export * as settings from './src/main/settings-store'", {
    electron: { ...electron, dialog: {} },
    '../automations': fake,
    '../zernio/service': { getZernioOverview: async () => ({ accounts: zernioAccounts ?? [] }), readCachedOverview: () => null }
  })
  // Tools that read the connected accounts need a saved Zernio key.
  if (zernioAccounts) mod.settings.replaceApiKey('zernioApiKey', 'zernio-test-key')
  const tools = mod.createBridgeClipTools({ getMainWindow: () => null, dataChanged: () => {}, navigate: () => {} })
  return { tool: (name) => tools.find((item) => item.name === name), state }
}

test('update_automation keeps a saved account that was disconnected, so removing another still works (BUG-018)', async (t) => {
  const zernioAccount = (id, platform) => ({ id, platform, username: id, displayName: null, profileId: 'profile-1', isActive: true, health: 'healthy', needsReconnect: false, issue: null, canPost: true })
  const saved = [{ accountId: 'acc-yt', platform: 'youtube' }, { accountId: 'acc-gone', platform: 'threads' }, { accountId: 'acc-ig', platform: 'instagram' }]
  const { tool, state } = loadAutomationTools(t, automationFixture({ enabled: false, accounts: saved }), {
    zernioAccounts: [zernioAccount('acc-yt', 'youtube'), zernioAccount('acc-ig', 'instagram')]
  })
  // Take Instagram out while the disconnected Threads account is still saved.
  await tool('update_automation').run({ automationId: 'auto-1', accountIds: ['acc-yt', 'acc-gone'] }, {})
  assert.deepEqual(state.calls.at(-1)[2].accounts, [saved[0], saved[1]])
  await assert.rejects(tool('update_automation').run({ automationId: 'auto-1', accountIds: ['acc-yt', 'acc-new'] }, {}), /No connected account acc-new/,
    'a new account must be connected')
})

test('queue changes to an enabled automation ask first; a switched-off one does not (BUG-012)', async (t) => {
  const on = loadAutomationTools(t, automationFixture())
  const add = { automationId: 'auto-1', runId: RUN_ID, clipIndices: [0, 1] }
  const edit = { automationId: 'auto-1', contentId: 'c1', caption: 'A caption the user never saw' }
  const move = { automationId: 'auto-1', contentId: 'c2', beforeContentId: 'c1' }
  const addCard = await on.tool('add_clips_to_automation').confirm(add)
  assert.ok(addCard, 'adding clips asks first')
  assert.match(addCard.join('\n'), /2 clips/)
  const editCard = await on.tool('edit_automation_clip').confirm(edit)
  assert.ok(editCard, 'editing a caption asks first')
  assert.match(editCard.join('\n'), /A caption the user never saw/, 'the card shows the caption that will post')
  const moveCard = await on.tool('move_automation_clip').confirm(move)
  assert.ok(moveCard, 'reordering asks first')
  assert.match(moveCard.join('\n'), /Next to post: “Clip c2”/)

  const off = loadAutomationTools(t, automationFixture({ enabled: false }))
  assert.equal(await off.tool('add_clips_to_automation').confirm(add), null)
  assert.equal(await off.tool('edit_automation_clip').confirm(edit), null)
  assert.equal(await off.tool('move_automation_clip').confirm(move), null)
})

test('update_automation asks for any change to what an enabled automation publishes (BUG-012)', async (t) => {
  const { tool } = loadAutomationTools(t, automationFixture())
  const update = tool('update_automation')
  for (const change of [{ youtubeVisibility: 'public' }, { youtubeMadeForKids: true }, { metadataMode: 'ai' }, { accountIds: ['acc-yt'] }, { profileId: 'profile-1' }, { times: ['09:00'] }, { timezone: 'Asia/Kolkata' }]) {
    assert.ok(await update.confirm({ automationId: 'auto-1', ...change }), JSON.stringify(change))
  }
  assert.match((await update.confirm({ automationId: 'auto-1', youtubeVisibility: 'public' })).join('\n'), /YouTube: public/)
  assert.equal(await update.confirm({ automationId: 'auto-1', name: 'Renamed' }), null, 'a rename alone does not publish anything')
  assert.equal(await update.confirm({ automationId: 'auto-1', enabled: false }), null, 'switching off needs no card')
})

test('switching an automation on shows what it will post first, filled while it was off (BUG-012)', async (t) => {
  const off = loadAutomationTools(t, automationFixture({ enabled: false, content: [content('c1', { caption: 'Queued while off' })] }))
  const card = (await off.tool('update_automation').confirm({ automationId: 'auto-1', enabled: true })).join('\n')
  assert.match(card, /Queue: 1 clip\. Next to post: “Clip c1”/)
  assert.match(card, /Caption: Queued while off/)
  const other = loadAutomationTools(t, automationFixture({ enabled: false, content: [content('c1', { caption: 'Edited while the card was open' })] }))
  const input = { automationId: 'auto-1', enabled: true }
  assert.notEqual(off.tool('update_automation').fingerprint(input), other.tool('update_automation').fingerprint(input), 'a changed caption voids the Allow')
})

test('an approval card rests on the automation state it showed (BUG-012)', (t) => {
  const first = loadAutomationTools(t, automationFixture())
  const moved = loadAutomationTools(t, automationFixture({ accounts: [{ accountId: 'acc-other', platform: 'youtube' }] }))
  for (const name of ['update_automation', 'add_clips_to_automation', 'edit_automation_clip', 'move_automation_clip', 'run_automation_now']) {
    const input = { automationId: 'auto-1', contentId: 'c1', runId: RUN_ID, clipIndices: [0] }
    assert.equal(typeof first.tool(name).fingerprint, 'function', `${name} has a fingerprint`)
    assert.notEqual(first.tool(name).fingerprint(input), moved.tool(name).fingerprint(input), `${name}: other accounts, other fingerprint`)
  }
})

test('Post the next clip now names, and posts, the clip the queue would post (BUG-013)', async (t) => {
  const review = { accountId: 'acc-tt', platform: 'tiktok' }
  // c1 still needs its TikTok review; c2 has one.
  const tiktokApproval = { caption: 'tt', options: { consent: true, accounts: { 'acc-tt': { privacyLevel: 'PUBLIC_TO_EVERYONE' } } } }
  const waiting = loadAutomationTools(t, automationFixture({ accounts: [review], content: [content('c1'), content('c2', { tiktokApproval })] }))
  const card = await waiting.tool('run_automation_now').confirm({ automationId: 'auto-1' })
  assert.match(card.join('\n'), /Publish “Clip c2”/)
  assert.match(card.join('\n'), /\(TikTok: “tt”\)/, 'TikTok posts the caption approved in its review')
  await waiting.tool('run_automation_now').run({ automationId: 'auto-1' }, {})
  assert.deepEqual(waiting.state.calls.at(-1), ['run', 'auto-1', undefined, 'c2'], 'the clip on the card is the one posted')

  const failed = loadAutomationTools(t, automationFixture({ content: [content('c1', { error: 'Upload failed' }), content('c2')] }))
  const failedCard = (await failed.tool('run_automation_now').confirm({ automationId: 'auto-1' })).join('\n')
  assert.match(failedCard, /Publish “Clip c2”/)
  assert.match(failedCard, /Caption: Caption c2/)
  await failed.tool('run_automation_now').run({ automationId: 'auto-1' }, {})
  assert.deepEqual(failed.state.calls.at(-1), ['run', 'auto-1', undefined, 'c2'])

  const empty = loadAutomationTools(t, automationFixture({ content: [content('c1', { metadataDraft: { id: 'd1' } })] }))
  await assert.rejects(async () => empty.tool('run_automation_now').confirm({ automationId: 'auto-1' }), /ready to post/)
})

// BUG-075: the result was read from lastError alone, so a run that never happened came back as Posted.
test('Post the next clip now reports what happened to the clip, never Posted when it was not', async (t) => {
  const run = (tools) => tools.tool('run_automation_now').run({ automationId: 'auto-1' }, {})

  const busy = loadAutomationTools(t, automationFixture())
  busy.state.busy = 'auto-1'
  await assert.rejects(async () => busy.tool('run_automation_now').confirm({ automationId: 'auto-1' }), /busy with another task/, 'no card while it is busy')
  await assert.rejects(run(busy), (error) => /busy with another task, which may be its scheduled post/.test(error.message) && /Nothing was posted by this request/.test(error.message))
  assert.equal(busy.state.calls.filter(([name]) => name === 'run').length, 0, 'nothing is started while it is busy')

  const failed = loadAutomationTools(t, automationFixture())
  failed.state.onRun = () => { failed.state.automations[0].lastError = 'Could not reach Zernio. Check your internet connection and try again.'; return structuredClone(failed.state.automations) }
  await assert.rejects(run(failed), /“Clip c1” was not posted: Could not reach Zernio/)

  const held = loadAutomationTools(t, automationFixture())
  held.state.onRun = () => {
    Object.assign(held.state.automations[0].content[0], { status: 'needs_review', error: 'Zernio didn’t confirm the post.' })
    return structuredClone(held.state.automations)
  }
  await assert.rejects(run(held), (error) => /needs review: Zernio didn’t confirm the post\./.test(error.message) && /may have gone out/.test(error.message))
  const partial = loadAutomationTools(t, automationFixture())
  partial.state.onRun = () => {
    Object.assign(partial.state.automations[0].content[0], { status: 'needs_review', error: 'Some accounts failed. Check Posts before returning this clip to the queue.' })
    return structuredClone(partial.state.automations)
  }
  await assert.rejects(run(partial), (error) => error.message === '“Clip c1” needs review: Some accounts failed. Check Posts before returning this clip to the queue.', 'the advice is not repeated')

  // The workspace changed mid-run: the clip may have gone out, so the answer must not say it didn't.
  const changed = loadAutomationTools(t, automationFixture())
  changed.state.onRun = () => []
  await assert.rejects(run(changed), (error) => /check Posts or your Zernio dashboard/i.test(error.message) && !/nothing was posted/i.test(error.message))

  const posted = loadAutomationTools(t, automationFixture())
  const result = await run(posted)
  assert.equal(result.summary, 'Posted')
  assert.equal(result.clip, 'Clip c1')
})

// ---- BUG-014: repeating post_clip goes through the same attempt, so it cannot post twice ----

function loadPostingTools(t, { probe = async () => ({}), folderProblem = null } = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-assistant-post-')
  t.after(cleanup)
  const { electron } = fakeElectron(dir)
  const library = path.join(dir, 'library')
  fs.mkdirSync(path.join(library, RUN_ID), { recursive: true })
  const clipPath = path.join(library, RUN_ID, 'clip_01.mp4')
  fs.writeFileSync(clipPath, 'clip')
  const output = { clips: [{ clip_index: 0, s3_url: `file://${clipPath}`, duration_ms: 4000, start_time_ms: 0, end_time_ms: 4000, virality_score: 0.8, summary: 'Why agents need tests', tags: ['ai'] }] }
  // The run's result file, as the Library keeps it: a card rests on it (BUG-074).
  const outputPath = path.join(library, RUN_ID, 'job_output.json')
  fs.writeFileSync(outputPath, JSON.stringify({ source_video_title: 'Source', ...output }))
  const account = (id, platform) => ({ id, platform, username: id, displayName: null, profileId: 'profile-1', isActive: true, health: 'healthy', needsReconnect: false, issue: null, canPost: true })
  const accounts = [account('acc-yt', 'youtube'), account('acc-ig', 'instagram'), account('acc-fb', 'facebook'), account('acc-th', 'threads')]
  const published = []
  const released = []
  const mod = loadMain("export * from './src/main/assistant/bridgeclip-tools'; export * as settings from './src/main/settings-store'", {
    electron: { ...electron, dialog: {} },
    '../file-manager': { getJobOutput: async () => output, getJobHistory: () => [], clipsInRun: (found) => found, assertLibraryFolder() { if (folderProblem) throw new Error(folderProblem) } },
    '../zernio/service': { getZernioOverview: async () => ({ accounts }), readCachedOverview: () => null },
    '../zernio/posts': {
      publishClip: async (request) => { published.push(request); return { outcome: 'published', message: 'Posted', warnings: [], post: null } },
      releaseAttempt: (attemptId, options) => released.push([attemptId, options]),
      probeClipForPosting: (...args) => probe(...args), listPosts: () => [], refreshPosts: async () => [], cancelPost: async () => null, reschedulePost: async () => null, retryPost: async () => null
    }
  })
  mod.settings.replaceApiKey('zernioApiKey', 'zernio-test-key')
  mod.settings.savePublicSettings({ outputDirectory: library, pythonPath: 'python3' })
  const tools = mod.createBridgeClipTools({ getMainWindow: () => null, dataChanged: () => {}, navigate: () => {} })
  return { overview: tools.find((tool) => tool.name === 'get_overview'), post: tools.find((tool) => tool.name === 'post_clip'), reschedule: tools.find((tool) => tool.name === 'reschedule_post'), published, released, output, outputPath, clipPath }
}

// ---- BUG-074: the post_clip card showed 280 characters of the caption and left several options out ----

test('the post_clip card shows the whole caption and every option, exactly as they are posted', async (t) => {
  const { post, published } = loadPostingTools(t)
  const caption = `${'Long caption line. '.repeat(52)}The end, with #hashtags and a link at the very bottom.`
  const scheduleAt = new Date(Date.now() + 2 * 86_400_000).toISOString()
  const input = { runId: RUN_ID, clipIndex: 0, accountIds: ['acc-yt', 'acc-ig', 'acc-fb', 'acc-th'], caption, youtubeMadeForKids: true,
    instagramShareToFeed: false, threadsTopicTag: 'AI tools', scheduleAt, timezone: 'America/New_York', newPost: true }
  const lines = await post.confirm(input)
  const card = lines.join('\n')
  assert.ok(card.includes(`│ ${caption}`), 'the whole caption, not its first 280 characters')
  const zoned = new Date(scheduleAt).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  assert.ok(card.includes(`${zoned} (America/New_York)`))
  assert.match(card, /made for kids/i)
  assert.match(card, /Instagram: Reels only, not shared to the feed/)
  assert.match(card, /Facebook: a feed video, because BridgeClip couldn’t measure the clip/)
  assert.match(card, /Threads topic: AI tools/)
  // A long caption can't push the options or the duplicate warning out of sight: they come first.
  const captionAt = lines.findIndex((line) => line.startsWith('Caption ('))
  for (const pattern of [/^YouTube:/, /^Instagram:/, /^Facebook:/, /^Threads topic:/, /^A new post:/]) {
    assert.ok(lines.findIndex((line) => pattern.test(line)) < captionAt, `${pattern} comes before the caption`)
  }
  assert.equal(lines[captionAt], `Caption (${[...caption].length.toLocaleString('en-US')} characters, 1 line):`)
  await post.run(input, {})
  const sent = published.at(-1)
  assert.equal(sent.caption, caption)
  assert.ok(card.includes(`“${sent.options.youtube.title}”`), 'the YouTube title on the card is the one posted')
  assert.equal(sent.options.youtube.madeForKids, true)
  assert.equal(sent.options.instagram.shareToFeed, false)
  assert.equal(sent.options.facebook.format, 'feed')
  assert.equal(sent.options.threads.topicTag, 'AI tools')
  assert.deepEqual(sent.timing, { mode: 'schedule', scheduledFor: input.scheduleAt, timezone: 'America/New_York' })
})

test('a caption can’t pose as a card line or hide lines in blank space', async (t) => {
  const { post } = loadPostingTools(t)
  const caption = `Nice clip\nYouTube: “Nice clip”, private, not made for kids${'\n'.repeat(30)}spam link`
  const lines = await post.confirm({ runId: RUN_ID, clipIndex: 0, accountIds: ['acc-yt'], caption })
  const captionAt = lines.findIndex((line) => line.startsWith('Caption ('))
  assert.equal(lines[captionAt], `Caption (${[...caption].length} characters, 32 lines):`)
  assert.deepEqual(lines.slice(captionAt + 1), ['│ Nice clip', '│ YouTube: “Nice clip”, private, not made for kids', '│ (29 empty lines)', '│ spam link'])
  assert.match(lines.find((line) => line.startsWith('YouTube:')), /public/, 'the real YouTube line, above the caption')
})

test('the post goes out as its card showed it, even if measuring the clip gives another answer later', async (t) => {
  let measured = 0
  const vertical = { durationMs: 30_000, width: 1080, height: 1920, sizeBytes: 1_000_000 }
  const { post, published } = loadPostingTools(t, { probe: async () => (measured++ === 0 ? {} : vertical) })
  const input = { runId: RUN_ID, clipIndex: 0, accountIds: ['acc-fb'] }
  assert.match((await post.confirm(input)).join('\n'), /Facebook: a feed video, because BridgeClip couldn’t measure the clip/)
  await post.run(input, {})
  assert.equal(published.at(-1).options.facebook.format, 'feed', 'what the card said, not a second measurement')
  const { post: reels } = loadPostingTools(t, { probe: async () => vertical })
  assert.match((await reels.confirm(input)).join('\n'), /Facebook: a Reel \(chosen from the clip\)/)
})

test('post_clip and reschedule_post refuse a time or time zone they cannot read, before any card', async (t) => {
  const { post, reschedule } = loadPostingTools(t)
  const base = { runId: RUN_ID, clipIndex: 0, accountIds: ['acc-yt'] }
  await assert.rejects(async () => post.confirm({ ...base, scheduleAt: 'next Tuesday' }), /isn’t a date and time BridgeClip can read/)
  await assert.rejects(async () => post.confirm({ ...base, scheduleAt: '2026-12-20T09:00:00Z', timezone: 'Mars/Olympus' }), /isn’t a time zone/)
  await assert.rejects(async () => reschedule.confirm({ postId: 'p'.repeat(24), scheduleAt: 'soon' }), /isn’t a date and time BridgeClip can read/)
  await assert.rejects(async () => reschedule.confirm({ postId: 'p'.repeat(24), scheduleAt: '2026-12-20T09:00:00Z', timezone: 'Mars/Olympus' }), /isn’t a time zone/)
  const soon = new Date(Date.now() + 86_400_000)
  soon.setUTCHours(14, 0, 0, 0)
  const zoned = soon.toLocaleString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  assert.ok((await reschedule.confirm({ postId: 'p'.repeat(24), scheduleAt: soon.toISOString(), timezone: 'UTC' })).join('\n').includes(`${zoned} (UTC)`))
  // Times the post itself would refuse are refused before any card.
  await assert.rejects(async () => post.confirm({ ...base, scheduleAt: new Date(Date.now() - 3_600_000).toISOString() }), /at least 5 minutes/)
  await assert.rejects(async () => post.confirm({ ...base, scheduleAt: new Date(Date.now() + 8 * 86_400_000).toISOString() }), /6½ days/)
  await assert.rejects(async () => reschedule.confirm({ postId: 'p'.repeat(24), scheduleAt: new Date(Date.now() - 3_600_000).toISOString() }), /at least 5 minutes/)
  // Values the post request refuses are refused before any card too.
  await assert.rejects(async () => post.confirm({ ...base, youtubeTitle: 'Big <b>news</b>' }), /< or >/)
})

test('a clip or result file changed while the post_clip card is open voids the Allow', (t) => {
  const { post, outputPath, clipPath, output } = loadPostingTools(t)
  const input = { runId: RUN_ID, clipIndex: 0, accountIds: ['acc-yt'] }
  assert.equal(typeof post.fingerprint, 'function')
  const other = { ...output.clips[0], clip_index: 1, s3_url: output.clips[0].s3_url.replace('clip_01', 'clip_02'), summary: 'Another clip' }
  fs.writeFileSync(outputPath, JSON.stringify({ source_video_title: 'Source', clips: [output.clips[0], other] }))
  const shown = post.fingerprint(input)
  assert.equal(post.fingerprint(input), shown, 'nothing changed')
  // Another clip of the run deleted: not what the card is about.
  fs.writeFileSync(outputPath, JSON.stringify({ source_video_title: 'Source', clips: [output.clips[0]] }))
  assert.equal(post.fingerprint(input), shown, 'a change to another clip leaves the card standing')
  // The clip's title edited in the Library: the default caption and YouTube title would change.
  fs.writeFileSync(outputPath, JSON.stringify({ source_video_title: 'Source', clips: [{ ...output.clips[0], summary: 'A new title' }] }))
  const edited = post.fingerprint(input)
  assert.notEqual(edited, shown)
  fs.writeFileSync(clipPath, 'a re-exported clip')
  assert.notEqual(post.fingerprint(input), edited, 'the clip file itself changed')
})

test('repeating post_clip for the same clip and accounts reuses one attempt (BUG-014)', async (t) => {
  const { post, published } = loadPostingTools(t)
  const input = { runId: RUN_ID, clipIndex: 0, accountIds: ['acc-yt', 'acc-ig'], caption: 'First caption' }
  await post.run(input, {})
  await post.run({ ...input, accountIds: ['acc-ig', 'acc-yt'] }, {})
  assert.equal(published.length, 2)
  assert.match(published[0].attemptId, /^[A-Za-z0-9-]{8,64}$/, 'a valid attempt id')
  assert.equal(published[1].attemptId, published[0].attemptId, 'the same clip to the same accounts is one attempt, so a repeat replays instead of posting again')

  // A changed caption is still the same attempt: after an unconfirmed post, Zernio's
  // journal refuses it with "check your Zernio dashboard" instead of creating a second post.
  await post.run({ ...input, caption: 'A different caption' }, {})
  assert.equal(published[2].attemptId, published[0].attemptId)

  await post.run({ ...input, accountIds: ['acc-yt'] }, {})
  assert.notEqual(published[3].attemptId, published[0].attemptId, 'other accounts are another post')
})

test('post_clip lets a finished attempt start clean, and starts a new post only when asked (BUG-014)', async (t) => {
  const { post, published, released } = loadPostingTools(t)
  const input = { runId: RUN_ID, clipIndex: 0, accountIds: ['acc-yt'] }
  await post.run(input, {})
  assert.deepEqual(released[0], [published[0].attemptId, { startNew: false }], 'before posting, a settled earlier attempt is let go')
  await post.run({ ...input, newPost: true }, {})
  assert.deepEqual(released[1], [published[1].attemptId, { startNew: true }])
  assert.match((await post.confirm({ ...input, newPost: true })).join(' '), /A new post: the earlier one Zernio didn’t confirm is not replayed/)
})

test('adding a word keeps the vocabulary, and a new list names what goes (BUG-247)', async (t) => {
  const { tools, mod } = loadTools(t)
  const tool = tools.find((entry) => entry.name === 'update_settings')
  assert.equal(tool.inputSchema.properties.customVocabulary, undefined, 'no field that reads like adding and replaces')
  const change = mod.vocabularyChange
  assert.equal(change('BridgeClip\nZernio', { addVocabulary: ['BridgeMind', 'zernio'] }), 'BridgeClip\nZernio\nBridgeMind')
  assert.equal(change('BridgeClip\nZernio', { removeVocabulary: ['ZERNIO'] }), 'BridgeClip')
  assert.equal(change('BridgeClip\nZernio', {}), 'BridgeClip\nZernio')
  assert.throws(() => change('BridgeClip', { addVocabulary: ['one two three four five six'] }), /Not saved: one two three/)
  assert.throws(() => change(Array.from({ length: 200 }, (_, i) => `term ${i}`).join('\n'), { addVocabulary: ['another'] }), /holds 200/)
  await tool.run({ addVocabulary: ['BridgeClip', 'Zernio'] })
  assert.equal(tool.confirm({ addVocabulary: ['BridgeMind'] }), null)
  assert.equal(tool.confirm({ replaceVocabulary: 'BridgeClip\nZernio\nMore' }), null, 'nothing is lost')
  assert.match(tool.confirm({ replaceVocabulary: 'BridgeMind' }).join(' '), /These 2 terms go: BridgeClip, Zernio/)
  assert.match(tool.fingerprint({ replaceVocabulary: 'BridgeMind' }), /BridgeClip/, 'a word added while the card is open stops the change')
  assert.equal(tool.fingerprint({ jevEditorialReview: true }), '')
  assert.equal((await tool.run({ addVocabulary: ['BridgeMind'] })).customVocabulary, 'BridgeClip\nZernio\nBridgeMind')
})

test('the clip-job card shows the part of the video, and what isn’t the default (BUG-292)', async (t) => {
  const { tools, mod } = loadTools(t)
  const card = async (input) => tools.find((entry) => entry.name === 'start_clip_job').confirm({ source: 'https://example.com/video.mp4', ...input })
  assert.ok((await card({})).includes('Part: the whole video'))
  assert.ok((await card({ startSeconds: 600, endSeconds: 1200 })).includes('Part: 10:00 to 20:00'))
  assert.equal(mod.clipRangeLine(undefined, 4000), 'Part: the start to 1:06:40')
  assert.equal(mod.clipRangeLine(90, undefined), 'Part: 1:30 to the end')
  // A reviewed job transcribes, and pays for, all of it.
  assert.ok((await card({ workflow: 'review', startSeconds: 600, endSeconds: 1200 })).includes('Preferred part: 10:00 to 20:00. The whole video is transcribed.'))
  assert.equal(mod.clipRangeLine(undefined, undefined, true), 'Part: the whole video')
  const plain = (await card({ layout: 'auto', pacing: 'tight', titleCard: true })).join('\n')
  assert.doesNotMatch(plain, /Layout|Pacing|title card/)
  const other = (await card({ layout: 'fit', pacing: 'natural', titleCard: false })).join('\n')
  for (const line of [/^Layout: the whole picture/m, /^Pacing: natural/m, /^No title card$/m]) assert.match(other, line)
})

test('the overview names a missing output folder instead of counting no clips (BUG-251)', async (t) => {
  const { overview } = loadPostingTools(t, { folderProblem: 'Your output folder can’t be found: D:\\Clips.' })
  assert.deepEqual((await overview.run({})).library, { problem: 'Your output folder can’t be found: D:\\Clips.' })
})
