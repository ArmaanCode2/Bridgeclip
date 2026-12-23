'use strict'
// Continuing a stopped job from its saved transcript: what main checks, skips and passes on.
const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const { loadMain } = require('../zernio/support/load-main.cjs')

const gates = loadMain("export * from './src/main/job-gates'")

function loadJobStart(mocks) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/main/job-start.ts'), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const module = { exports: {} }
  vm.runInNewContext(code, { module, exports: module.exports, require: (id) => mocks[id] ?? require(id), Date, JSON, Error })
  return module.exports
}

const READY = {
  aiProvider: 'gemini', openrouterApiKey: '', geminiApiKey: 'AIza', openaiCompatibleUrl: '', openaiCompatibleModel: '',
  openaiCompatibleVision: 'off', transcriptionSource: 'cloud', localWhisperMode: 'builtin', localWhisperUrl: '',
  localWhisperModel: 'medium.en', outputDirectory: '/clips', pythonPath: 'python'
}
const REQUEST = {
  videoUrl: '/videos/talk.mp4', maxClips: null, autoClipCount: true, durationRanges: null, aspectRatio: '9:16',
  layoutStyle: 'auto', layoutVision: true, pacing: 'tight', includeCaptions: true, captionPreset: 'pop',
  startTimeSeconds: null, endTimeSeconds: null, bannerPlatform: null, bannerChannelUrl: null
}

/** job-start with every outside effect recorded; `resumable` stands in for the job list. */
function setup(settingsPatch = {}, resumable = {}, claude = { state: 'connected', plan: 'max' }, saved = {}, checks = {}) {
  const calls = { enqueued: [], validated: [], whisperChecks: 0, advanced: [], savedRequests: [], setupTask: 'gpu', logged: [] }
  const settings = { ...READY, ...settingsPatch }
  const mod = loadJobStart({
    electron: { app: { isPackaged: false } },
    './settings-store': { loadSettings: () => settings },
    './file-manager': {
      ensureOutputDir: () => { calls.folderMade = true },
      assertLibraryFolder: () => { if (checks.folder) throw new Error(checks.folder) }
    },
    '../shared/jobs': { isActiveJobStatus: (status) => status === 'running' },
    './pipeline-runner': {
      getBridgeRunnerPath: () => '/bridge.py', getEnginePath: () => '/engine', resolvePythonPath: () => '/python',
      runtimeEnvironment: () => ({}), preflightCheck: () => ({ ok: true }), validatePython: async () => checks.python ?? { ok: true }
    },
    './provider-checks': { checkLocalWhisper: async () => { calls.whisperChecks++; return { available: true, modelCached: false } } },
    './assistant/providers': { checkProvider: async () => { calls.claudeChecks = (calls.claudeChecks ?? 0) + 1; return claude } },
    './agy-plan/status': { agyPlanStartBlock: async () => null },
    './run-history': { createRunRecord: () => {}, finishRunRecord: () => {}, saveRunRequest: (...args) => calls.savedRequests.push(args), savedRun: (_dir, jobId) => saved[jobId] ?? null },
    './job-manager': {
      enqueueJob: (jobId, config, outputDirectory, request) => {
        calls.enqueued.push({ config, request })
        return { id: jobId, status: 'pending' }
      },
      resumableJob: (jobId) => resumable[jobId] ?? null,
      getJob: (jobId) => (Object.hasOwn(resumable, jobId) ? { id: jobId, status: checks.jobStatus ?? 'failed', outputDir: checks.jobFolder ?? __dirname, request: REQUEST } : null),
      jobOutputFolders: () => checks.jobFolders ?? [],
      isPartialTranscript: (file) => file.endsWith('transcript.partial.json')
    },
    './logger': { logger: { info() {}, warn: (event, context) => { calls.logged.push([event, context]) }, error() {} } },
    './security': { assertMediaPath: () => {}, assertChatFile: (file, folder) => { if (!file.startsWith(folder)) throw new Error('elsewhere'); return __filename }, isWebUrl: () => checks.linkProblem !== undefined },
    './network-policy': { assertPublicWebUrl: async () => {}, engineLinkProblem: () => checks.linkProblem ?? null },
    // Only known fields continue, as in the real validator.
    './validation': { validateJobConfig: (value, options) => { calls.validated.push(options); return { ...value } } },
    './job-gates': gates,
    './whisper-setup': { whisperSetupState: () => (calls.setupTask ? { task: calls.setupTask } : null) },
    './openrouter-models': { resolveAdvancedModels: async (planner, transcription) => { calls.advanced.push([planner, transcription]); return { maxOutputTokens: 32000 } } },
    './tools': { captionFilterState: async () => checks.captions ?? 'ok' }
  })
  return { mod, calls }
}

test('a fresh start still needs everything transcription needs', async () => {
  const { mod } = setup()
  assert.match((await mod.startClipJobRequest(REQUEST)).error, /Cloud transcription uses OpenRouter/)
  const local = setup({ transcriptionSource: 'local' }, {})
  // Enable GPU is running, so no job may start; then the model is missing.
  assert.ok((await local.mod.startClipJobRequest(REQUEST)).error)
})

test('continuing skips the transcription checks but keeps the submitted options for later', async () => {
  for (const patch of [{}, { transcriptionSource: 'local' }, { transcriptionSource: 'local', localWhisperMode: 'server' }]) {
    const { mod, calls } = setup(patch)
    const result = await mod.startClipJobRequest(REQUEST, { resumeTranscript: '/clips/earlier/transcript.json' })
    assert.equal(result.error, undefined, JSON.stringify(patch))
    assert.equal(calls.whisperChecks, 0)
    assert.equal(calls.validated[0].transcriptionOptional, true)
    const [{ config, request }] = calls.enqueued
    assert.equal(config.resumeTranscript, '/clips/earlier/transcript.json')
    assert.equal(request.resumeTranscript, undefined, 'Run again on the new job transcribes again')
  }
})

test('continuing from a partial transcript still checks and keeps what transcription needs (BUG-029)', async () => {
  // A run that stopped mid-transcription transcribes the rest, so a missing OpenRouter key still blocks it.
  const blocked = setup()
  assert.match((await blocked.mod.startClipJobRequest(REQUEST, { resumeTranscript: '/clips/earlier/transcript.partial.json' })).error, /Cloud transcription uses OpenRouter/)
  // Advanced on OpenRouter keeps its transcription model for the rest.
  const advanced = { ...REQUEST, clippingMode: 'advanced', plannerModel: 'vendor/planner', transcriptionModel: 'openai/whisper-large-v3' }
  const { mod, calls } = setup({ aiProvider: 'openrouter', openrouterApiKey: 'sk-or' })
  // It transcribes, so like a fresh start it waits for Enable GPU, which this setup always has running.
  assert.match((await mod.startClipJobRequest(advanced, { resumeTranscript: '/clips/earlier/transcript.partial.json' })).error, /Enable GPU/)
  assert.deepEqual(calls.advanced.map((call) => [...call]), [['vendor/planner', 'openai/whisper-large-v3']])
  assert.equal(calls.validated[0].transcriptionOptional, false)
})

test('the planner still has to be ready when continuing', async () => {
  const { mod, calls } = setup({ geminiApiKey: '' })
  assert.match((await mod.startClipJobRequest(REQUEST, { resumeTranscript: '/t/transcript.json' })).error, /Gemini/)
  assert.equal(calls.enqueued.length, 0)
})

test('an Advanced job continues as Quality after a switch away from OpenRouter, and Run again still sees Advanced', async () => {
  const advanced = { ...REQUEST, clippingMode: 'advanced', plannerModel: 'vendor/planner', transcriptionModel: 'openai/whisper-large-v3' }
  const { mod, calls } = setup({ aiProvider: 'openai-compatible', openaiCompatibleUrl: 'http://localhost:11434/v1', openaiCompatibleModel: 'qwen3' })
  assert.equal((await mod.startClipJobRequest(advanced, { resumeTranscript: '/t/transcript.json' })).error, undefined)
  const [{ config, request }] = calls.enqueued
  assert.equal(config.clippingMode, 'quality')
  assert.equal(config.plannerModel, undefined)
  assert.equal(request.clippingMode, 'advanced')
  assert.equal(request.transcriptionModel, 'openai/whisper-large-v3')
  assert.deepEqual(calls.advanced, [])
})

test('an Advanced job on OpenRouter continues with its planner and no transcription model', async () => {
  const advanced = { ...REQUEST, clippingMode: 'advanced', plannerModel: 'vendor/planner', transcriptionModel: 'openai/whisper-large-v3' }
  const { mod, calls } = setup({ aiProvider: 'openrouter', openrouterApiKey: 'sk-or' })
  assert.equal((await mod.startClipJobRequest(advanced, { resumeTranscript: '/t/transcript.json' })).error, undefined)
  assert.deepEqual(calls.advanced.map((call) => [...call]), [['vendor/planner', undefined]])
  const [{ config, request }] = calls.enqueued
  assert.equal(config.transcriptionModel, undefined)
  assert.equal(request.transcriptionModel, 'openai/whisper-large-v3', 'the submitted request is not changed')
})

test('only a job with a saved transcript can continue, and it continues from that file', async () => {
  const { mod, calls } = setup({}, { stopped: { request: REQUEST, transcript: '/clips/stopped/transcript.json' } })
  for (const id of ['unknown', 42, undefined]) {
    assert.match((await mod.resumeClipJobRequest(id)).error, /no saved transcript/)
  }
  assert.equal((await mod.resumeClipJobRequest('stopped')).error, undefined)
  assert.equal(calls.enqueued[0].config.resumeTranscript, '/clips/stopped/transcript.json')
})

test('a transcript path from the renderer never reaches a job', () => {
  const { validateJobConfig } = loadMain("export { validateJobConfig } from './src/main/validation'", { electron: {} })
  const config = validateJobConfig({ ...REQUEST, resumeTranscript: '/home/someone/secret.json' })
  assert.equal(config.resumeTranscript, undefined)
})

test('a job on the Claude plan stops before it starts when Claude Code cannot use the plan, and nothing is queued', async () => {
  const claude = { aiProvider: 'claude-plan', claudePlanVision: 'off', transcriptionSource: 'local' }
  for (const [status, words] of [
    [{ state: 'not-installed', plan: null }, /not installed/],
    [{ state: 'signed-out', plan: null }, /not signed in/],
    [{ state: 'connected', plan: null }, /API key/],
    [{ state: 'unknown', plan: null }, /did not report/]
  ]) {
    const { mod, calls } = setup({ ...claude, transcriptionSource: 'cloud', openrouterApiKey: 'sk-or' }, {}, status)
    assert.match((await mod.startClipJobRequest(REQUEST)).error, words)
    assert.deepEqual(calls.enqueued, [])
  }
})

test('only a job on the Claude plan checks Claude Code', async () => {
  const { mod, calls } = setup({ openrouterApiKey: 'sk-or' })
  await mod.startClipJobRequest(REQUEST)
  assert.equal(calls.claudeChecks, undefined)
})

test('a failed job continues on the Claude plan from its saved transcript, after a provider switch', async () => {
  const { mod, calls } = setup({ aiProvider: 'claude-plan', claudePlanVision: 'off' }, { failed: { request: { ...REQUEST, clippingMode: 'advanced', plannerModel: 'x/y' }, transcript: '/runs/transcript.json' } })
  const started = await mod.resumeClipJobRequest('failed')
  assert.equal(started.error, undefined)
  assert.equal(calls.claudeChecks, 1)
  assert.equal(calls.whisperChecks, 0)
  const { config } = calls.enqueued[0]
  assert.equal(config.resumeTranscript, '/runs/transcript.json')
  assert.equal(config.clippingMode, 'quality')
  assert.equal(config.plannerModel, undefined)
  // Frames stay off until the image switch is on.
  assert.equal(config.layoutVision, false)
})

// ---- BUG-006: a run stopped by a quit, a crash or an update can run again or continue after a restart ----

test('every new run saves its submitted options in its folder (BUG-006)', async () => {
  const { mod, calls } = setup({ openrouterApiKey: 'sk-or-test' }, { stopped: { request: REQUEST, transcript: '/clips/stopped/transcript.json' } })
  calls.setupTask = null
  assert.equal((await mod.startClipJobRequest(REQUEST)).error, undefined)
  assert.equal(calls.savedRequests.length, 1)
  assert.equal(calls.savedRequests[0][2].request.videoUrl, REQUEST.videoUrl)
  assert.equal(calls.savedRequests[0][2].resumeTranscript, null)
  await mod.resumeClipJobRequest('stopped')
  assert.equal(calls.savedRequests[1][2].resumeTranscript, '/clips/stopped/transcript.json', 'a continued run remembers what it continued from')
})

test('a run from before a restart continues from its saved transcript, or runs again with its saved options (BUG-006)', async () => {
  const { mod, calls } = setup({ openrouterApiKey: 'sk-or-test' }, {}, undefined, {
    'run-a': { request: REQUEST, transcript: '/clips/run-a/transcript.json' },
    'run-b': { request: { ...REQUEST, videoUrl: '/videos/b.mp4' }, transcript: null }
  })
  assert.equal((await mod.resumeClipJobRequest('run-a')).error, undefined)
  assert.equal(calls.enqueued[0].config.resumeTranscript, '/clips/run-a/transcript.json')
  assert.match((await mod.resumeClipJobRequest('run-b')).error, /no saved transcript/)
  calls.setupTask = null
  assert.equal((await mod.rerunClipJobRequest('run-b')).error, undefined)
  assert.equal(calls.enqueued[1].config.videoUrl, '/videos/b.mp4')
  assert.equal(calls.enqueued[1].config.resumeTranscript, undefined)
  assert.match((await mod.rerunClipJobRequest('unknown')).error, /weren’t saved/)
})

test('a run whose video was picked from outside the Library says to choose it again after a restart (BUG-006)', async () => {
  const { mod, calls } = setup({ openrouterApiKey: 'sk-or-test' }, {}, undefined, {
    picked: { request: REQUEST, transcript: '/clips/picked/transcript.json', pickedFile: true }
  })
  calls.setupTask = null
  assert.match((await mod.resumeClipJobRequest('picked')).error, /chosen from outside the Library/)
  assert.match((await mod.rerunClipJobRequest('picked')).error, /chosen from outside the Library/)
  assert.equal(calls.enqueued.length, 0)
})

test('a job this session still knows is never started again from its folder (BUG-006)', async () => {
  // 'live' is tracked (running); its folder also has saved options and a transcript.
  const { mod, calls } = setup({}, { live: null }, undefined, { live: { request: REQUEST, transcript: '/clips/live/transcript.json' } }, { jobStatus: 'running' })
  assert.match((await mod.resumeClipJobRequest('live')).error, /no saved transcript/)
  assert.match((await mod.rerunClipJobRequest('live')).error, /weren’t saved/)
  assert.equal(calls.enqueued.length, 0)
})

test('run folders keep the options they were started with, read back safely (BUG-006)', (t) => {
  const os = require('node:os')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-saved-run-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const history = loadMain("export * from './src/main/run-history'")
  const id = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b'
  history.createRunRecord(root, id, '/videos/talk.mp4')
  history.saveRunRequest(root, id, { request: REQUEST, resumeTranscript: null })

  let saved = history.savedRun(root, id)
  assert.deepEqual(saved.request, REQUEST, 'interrupted before transcription: it can run again')
  assert.equal(saved.pickedFile, true, '/videos/talk.mp4 was picked from outside the Library')
  assert.equal(saved.transcript, null, 'but not continue')
  fs.writeFileSync(path.join(root, id, 'transcript.json'), '{"segments":[]}')
  assert.equal(history.savedRun(root, id).transcript, path.join(root, id, 'transcript.json'))

  // A continued run that stopped before saving its own transcript continues from the earlier one,
  // but only from a transcript inside the Library.
  const next = '7a2b3c4d-5e6f-4a70-8b9c-0d1e2f3a4b5c'
  history.createRunRecord(root, next, '/videos/talk.mp4')
  history.saveRunRequest(root, next, { request: REQUEST, resumeTranscript: path.join(root, id, 'transcript.json') })
  assert.equal(history.savedRun(root, next).transcript, path.join(root, id, 'transcript.json'))
  const outside = path.join(os.tmpdir(), `bridgeclip-elsewhere-${process.pid}.json`)
  fs.writeFileSync(outside, '{}')
  t.after(() => fs.rmSync(outside, { force: true }))
  history.saveRunRequest(root, next, { request: REQUEST, resumeTranscript: outside })
  assert.equal(history.savedRun(root, next).transcript, null)

  // The output folder was moved: the chat copy, the transcript and a Library video are found in it again (BUG-233).
  const before = path.join(root, '..', 'BridgeClip-before')
  const clip = path.join(root, id, 'clip_00.mp4'), chat = path.join(root, next, 'chat.json.gz')
  for (const file of [clip, chat]) fs.writeFileSync(file, 'x')
  history.saveRunRequest(root, next, {
    request: { ...REQUEST, videoUrl: path.join(before, id, 'clip_00.mp4'), chatPath: path.join(before, next, 'chat.json.gz') },
    resumeTranscript: path.join(before, id, 'transcript.json')
  })
  saved = history.savedRun(root, next)
  assert.deepEqual([saved.request.videoUrl, saved.request.chatPath, saved.transcript, saved.pickedFile], [clip, chat, path.join(root, id, 'transcript.json'), false])
  history.saveRunRequest(root, next, { request: { ...REQUEST, videoUrl: path.join(before, 'talks', 'clip_00.mp4') }, resumeTranscript: null })
  assert.equal(history.savedRun(root, next).pickedFile, true, 'any other file is still one that was chosen')

  // A finished run is not offered again, and nor is one saved before runs kept their options.
  history.finishRunRecord(root, id, 'completed')
  assert.equal(history.savedRun(root, id), null)
  const old = '8b3c4d5e-6f7a-4b80-9cad-1e2f3a4b5c6d'
  history.createRunRecord(root, old, '/videos/old.mp4')
  assert.equal(history.savedRun(root, old), null)
  fs.writeFileSync(path.join(root, old, 'job-request.json'), 'x'.repeat(70 * 1024))
  assert.equal(history.savedRun(root, old), null, 'an oversized file is not read')
})

test('Jobs offers Run again and Continue for an interrupted run that saved its options (BUG-006)', async (t) => {
  const os = require('node:os')
  const { fakeElectron } = require('../zernio/support/load-main.cjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-history-flags-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const main = loadMain("export * as files from './src/main/file-manager'; export * as history from './src/main/run-history'", { electron: fakeElectron(root).electron })
  const id = '9c4d5e6f-7a8b-4c90-8dbe-2f3a4b5c6d7e'
  const link = { ...REQUEST, videoUrl: 'https://www.youtube.com/watch?v=hqP9fivmBqI' }
  main.history.createRunRecord(root, id, link.videoUrl)
  main.history.saveRunRequest(root, id, { request: link, resumeTranscript: null })
  let [entry] = await main.files.getJobHistory(root, new Set())
  assert.equal(entry.status, 'interrupted')
  assert.equal(entry.canRunAgain, true)
  assert.equal(entry.canContinue, false)
  fs.writeFileSync(path.join(root, id, 'transcript.json'), '{"segments":[]}')
  ;[entry] = await main.files.getJobHistory(root, new Set())
  assert.equal(entry.canContinue, true)
  ;[entry] = await main.files.getJobHistory(root, new Set([id]))
  assert.equal(entry.status, 'running')
  assert.equal(entry.canRunAgain, undefined, 'a live run offers neither')

  // A video picked from outside the Library can't be opened again after a restart, so neither is offered.
  const picked = 'ad5e6f7a-8b9c-4da0-9ecf-3a4b5c6d7e8f'
  main.history.createRunRecord(root, picked, '/videos/talk.mp4')
  main.history.saveRunRequest(root, picked, { request: REQUEST, resumeTranscript: null })
  fs.writeFileSync(path.join(root, picked, 'transcript.json'), '{"segments":[]}')
  const pickedEntry = (await main.files.getJobHistory(root, new Set())).find((item) => item.jobId === picked)
  assert.equal(pickedEntry.canRunAgain, false)
  assert.equal(pickedEntry.canContinue, false)
})

// BUG-107: the log filter hides every field named `reason`, so the fixed code that says why a job
// was blocked goes under a name the filter keeps.
test('a blocked job logs why under a field the log filter keeps (BUG-107)', async () => {
  const { mod, calls } = setup({ aiProvider: 'claude-plan', claudePlanVision: 'off', transcriptionSource: 'cloud', openrouterApiKey: 'sk-or' }, {}, { state: 'signed-out', plan: null })
  assert.match((await mod.startClipJobRequest(REQUEST)).error, /not signed in/)
  const blocked = calls.logged.filter(([event]) => event === 'job.start.blocked')
  assert.equal(blocked.length, 1)
  // Spread: the object comes from the module's own realm.
  assert.deepEqual({ ...blocked[0][1] }, { blockedBy: 'claude-plan' })
})

test('the same job asked for twice while its start is still being checked becomes one job (BUG-207)', async () => {
  const { mod, calls } = setup()
  const from = { resumeTranscript: '/clips/earlier/transcript.json' }
  const reversed = Object.fromEntries(Object.entries(REQUEST).reverse())
  const [one, two, other, whole] = await Promise.all([
    mod.startClipJobRequest(REQUEST, from), mod.startClipJobRequest(reversed, from),
    mod.startClipJobRequest({ ...REQUEST, videoUrl: '/videos/other.mp4' }, from), mod.startClipJobRequest(REQUEST, { resumeTranscript: '/clips/another/transcript.json' })
  ])
  assert.equal(one.jobId, two.jobId)
  assert.equal(new Set([one.jobId, other.jobId, whole.jobId]).size, 3, 'another video, or another transcript, is another job')
  assert.equal(calls.enqueued.length, 3)
  // Once it has started, the person can start the same video again.
  const again = await mod.startClipJobRequest(REQUEST, from)
  assert.notEqual(again.jobId, one.jobId)
  // A refused start isn't remembered either.
  const refused = setup({ geminiApiKey: '' })
  assert.ok((await refused.mod.startClipJobRequest(REQUEST, from)).error)
  assert.ok((await refused.mod.startClipJobRequest(REQUEST, from)).error)
})

test('a busy PC is told to try again, and a real fault keeps its own reason (BUG-253)', async () => {
  const at = { transcriptionSource: 'local', localWhisperMode: 'server', localWhisperUrl: 'http://127.0.0.1:9000/v1' }
  const run = async (checks) => (await setup(at, {}, undefined, {}, checks).mod.startClipJobRequest(REQUEST)).error
  for (const checks of [{ python: { ok: false, busy: true, error: 'x' } }, { captions: 'busy' }]) {
    const error = await run(checks)
    assert.match(error, /busy/)
    assert.match(error, /[Tt]ry again/)
    assert.doesNotMatch(error, /repair|missing|incompatible/)
  }
  assert.match(await run({ python: { ok: false, error: 'A required Python module (cv2) is not installed.' } }), /cv2.*System check/)
  assert.match(await run({ captions: 'missing' }), /ass filter is missing/)
})

test('a link the engine can’t open is refused with the reason, and no job starts (BUG-317)', async () => {
  const start = async (linkProblem) => {
    const { mod, calls } = setup({ openrouterApiKey: 'sk-or' }, {}, undefined, {}, { linkProblem })
    calls.setupTask = null
    return [await mod.startClipJobRequest({ ...REQUEST, videoUrl: 'https://video.example.com:8443/talk.mp4' }), calls.enqueued.length]
  }
  const [refused, jobs] = await start('It uses port 8443.')
  assert.deepEqual([refused.error, refused.jobId, jobs], ['It uses port 8443.', undefined, 0])
  assert.equal((await start(null))[1], 1, 'any other link starts')
})

test('a missing output folder is named before anything starts, and no empty one is made in its place (BUG-251)', async () => {
  const { mod, calls } = setup({ openrouterApiKey: 'sk-or' }, {}, undefined, {}, { folder: 'Your output folder can’t be found: D:\\Clips.' })
  calls.setupTask = null
  assert.equal((await mod.startClipJobRequest(REQUEST)).error, 'Your output folder can’t be found: D:\\Clips.')
  assert.equal(calls.folderMade, undefined)
  assert.equal(calls.enqueued.length, 0)
})

test('a job of this session starts again after the output folder was changed or moved (BUG-233)', async (t) => {
  const os = require('node:os')
  const clips = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-new-library-'))
  t.after(() => fs.rmSync(clips, { recursive: true, force: true }))
  // Changed: its chat copy lies in the folder it was started in.
  const changed = setup({ openrouterApiKey: 'sk-or', outputDirectory: clips }, {}, undefined, {}, { jobFolders: ['/old-clips'] })
  changed.calls.setupTask = null
  const refused = await changed.mod.startClipJobRequest({ ...REQUEST, chatPath: '/elsewhere/run/chat.json' })
  assert.match(refused.error, /Twitch chat file/)
  const answer = await changed.mod.startClipJobRequest({ ...REQUEST, chatPath: '/old-clips/run/chat.json' })
  assert.doesNotMatch(answer.error ?? '', /Could not use the Twitch chat file/)
  // Moved: its own folder is gone, so the Library as it is now says how to go on.
  const moved = setup({ openrouterApiKey: 'sk-or' }, { job: null }, undefined, { job: { request: REQUEST, transcript: '/clips/job/transcript.json', pickedFile: false } }, { jobFolder: '/gone/job' })
  moved.calls.setupTask = null
  assert.equal((await moved.mod.resumeClipJobRequest('job')).error, undefined)
  assert.equal(moved.calls.enqueued[0].config.resumeTranscript, '/clips/job/transcript.json')
  // Also with a video chosen in this session, which may still open it. Run again takes the options from there too.
  const picked = setup({ openrouterApiKey: 'sk-or' }, { job: null }, undefined, { job: { request: { ...REQUEST, videoUrl: '/clips/new/clip_00.mp4' }, transcript: '/clips/job/transcript.json', pickedFile: true } }, { jobFolder: '/gone/job' })
  picked.calls.setupTask = null
  assert.equal((await picked.mod.resumeClipJobRequest('job')).error, undefined)
  assert.equal((await picked.mod.rerunClipJobRequest('job')).error, undefined)
  assert.equal(picked.calls.enqueued[1].config.videoUrl, '/clips/new/clip_00.mp4')
  // Still in its place, or gone for good: the job list has its options.
  for (const jobFolder of [undefined, '/gone/job']) {
    const own = setup({ openrouterApiKey: 'sk-or' }, { job: null }, undefined, {}, { jobFolder })
    own.calls.setupTask = null
    assert.equal((await own.mod.rerunClipJobRequest('job')).error, undefined)
    assert.equal(own.calls.enqueued[0].config.videoUrl, REQUEST.videoUrl)
  }
})
