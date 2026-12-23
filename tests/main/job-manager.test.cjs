const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function transpile(file) {
  const source = fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8')
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
}

function loadModule(file, mocks = {}) {
  const module = { exports: {} }
  vm.runInNewContext(transpile(file), { module, exports: module.exports, require: (id) => mocks[id] ?? require(id), URL, Set, Map, process, console, queueMicrotask })
  return module.exports
}

const progress = loadModule('shared/job-progress.ts')
const diagnostics = loadModule('shared/run-diagnostics.ts', { './job-progress': progress })
const jobs = loadModule('shared/jobs.ts')
const jobOutput = loadModule('shared/job-output.ts', { './editorial': loadModule('shared/editorial.ts'), './job-progress': progress, './run-diagnostics': diagnostics })

/** A job manager wired to a fake runner that records each start and lets the test drive it. */
function setup() {
  const starts = []
  const cancelled = []
  const records = []
  const runner = {
    startClipJob: (jobId, config, sink, onExit, outputDirectory) => starts.push({ jobId, config, sink, onExit, outputDirectory }),
    cancelJob: (jobId) => { cancelled.push(jobId); return true }
  }
  const manager = loadModule('main/job-manager.ts', {
    './pipeline-runner': runner,
    './run-history': { finishRunRecord: (dir, jobId, status) => records.push({ dir, jobId, status }) },
    './logger': { logger: { info() {}, warn() {}, error() {} } },
    '../shared/job-output': jobOutput,
    '../shared/jobs': jobs,
    '../shared/job-progress': progress,
    '../shared/run-diagnostics': diagnostics
  })
  const sent = []
  let window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, data) => sent.push({ channel, data }) } }
  manager.initJobManager(() => window)
  const enqueue = (id, outputDirectory = '/clips') => manager.enqueueJob(id, { videoUrl: `/videos/${id}.mp4` }, outputDirectory)
  const status = (id) => manager.listJobs().find((job) => job.id === id)?.status
  return { manager, starts, cancelled, records, sent, enqueue, status, setWindow: (next) => { window = next } }
}

test('runs at most MAX_PARALLEL_JOBS at once and starts queued jobs in order as slots free', () => {
  const { starts, enqueue, status } = setup()
  assert.equal(jobs.MAX_PARALLEL_JOBS, 2)
  enqueue('a'); enqueue('b'); enqueue('c'); enqueue('d')
  assert.deepEqual(starts.map((s) => s.jobId), ['a', 'b'])
  assert.equal(status('a'), 'pending')
  assert.equal(status('c'), 'queued')
  assert.equal(status('d'), 'queued')

  starts[0].sink.webContents.send('job:complete', { output: { job_id: 'a', clips: [] } })
  // Completion alone does not free the slot; the process has to exit.
  assert.equal(starts.length, 2)
  assert.equal(status('a'), 'completed')
  starts[0].onExit()
  assert.deepEqual(starts.map((s) => s.jobId), ['a', 'b', 'c'])
  starts[1].onExit()
  assert.deepEqual(starts.map((s) => s.jobId), ['a', 'b', 'c', 'd'])
  // A repeated exit callback cannot free a second slot.
  starts[1].onExit()
  assert.equal(starts.length, 4)
})

test('queued jobs start in the output folder captured when they were enqueued', () => {
  const { starts, enqueue } = setup()
  enqueue('a', '/original')
  enqueue('b', '/original')
  enqueue('c', '/original')
  enqueue('d', '/new-selection')
  starts[0].onExit()
  starts[1].onExit()
  assert.deepEqual(starts.map((start) => start.outputDirectory),
    ['/original', '/original', '/original', '/new-selection'])
})

test('runner events become snapshots with rising revisions, sent to the window open at the time', () => {
  const { starts, sent, enqueue, setWindow, manager } = setup()
  enqueue('a')
  const sink = starts[0].sink
  sink.webContents.send('job:progress', { status: 'transcribing', percent: 30, step: 'Transcribing', clips_done: 0, clips_total: 0 })

  // The window was reloaded or reopened: later updates go to the new one.
  const later = []
  setWindow({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, data) => later.push({ channel, data }) } })
  sink.webContents.send('job:progress', { status: 'rendering', percent: 150, step: 'Rendering', clips_done: 1, clips_total: 3 })
  sink.webContents.send('job:error', { message: 'Audio transcription failed.', hint: 'Check the OpenRouter key.' })

  const revisions = [...sent, ...later].map((event) => event.data.revision)
  assert.deepEqual(revisions, [...revisions].sort((x, y) => x - y))
  assert.ok(sent.every((event) => event.channel === 'jobs:update'))
  const last = later.at(-1).data
  assert.equal(last.status, 'failed')
  assert.equal(last.error, 'Audio transcription failed.')
  assert.equal(last.errorHint, 'Check the OpenRouter key.')
  assert.equal(later[0].data.percent, 100, 'percent is clamped')
  assert.equal(manager.listJobs()[0].status, 'failed')
})

test('cancelling a queued job removes it from the queue and records the cancellation', () => {
  const { manager, starts, records, enqueue, status } = setup()
  enqueue('a'); enqueue('b'); enqueue('c')
  assert.equal(manager.cancelTrackedJob('c'), true)
  assert.equal(status('c'), 'cancelled')
  assert.deepEqual(records, [{ dir: '/clips', jobId: 'c', status: 'cancelled' }])
  starts[0].onExit()
  starts[1].onExit()
  assert.deepEqual(starts.map((s) => s.jobId), ['a', 'b'], 'the cancelled job never starts')
  assert.equal(manager.cancelTrackedJob('c'), false, 'a finished job cannot be cancelled again')
})

test('live usage survives window reloads and saved results without private fields', () => {
  const f = setup(); f.enqueue('usage')
  const usage = { models: [{ stage: 'planning', model: 'test/model', requests: 1, active: 0, failed: 0,
    input_tokens: 120, output_tokens: 30, cost_usd: .02, elapsed_ms: 3000, unknown_usage: 0, unknown_cost: 0,
    prompt: 'private source text' }] }
  const sink = f.starts[0].sink
  sink.webContents.send('job:progress', { status: 'planning', diagnostics: usage })
  const snapshot = f.manager.listJobs()[0]
  assert.equal(snapshot.diagnostics.models[0].input_tokens, 120)
  assert.equal(snapshot.diagnostics.models[0].prompt, undefined)
  sink.webContents.send('job:progress', { diagnostics: { models: 'invalid' } })
  assert.equal(f.manager.listJobs()[0].diagnostics.models[0].cost_usd, .02)
  sink.webContents.send('job:complete', { output: { job_id: 'usage', clips: [], metrics: { diagnostics: usage } } })
  const saved = f.manager.listJobs()[0].output.metrics.diagnostics
  assert.equal(saved.models[0].output_tokens, 30)
  assert.equal(saved.models[0].prompt, undefined)
})

test('cancelling a running job ignores its late events and frees the slot only when it exits', () => {
  const { manager, starts, cancelled, enqueue, status } = setup()
  enqueue('a'); enqueue('b'); enqueue('c')
  assert.equal(manager.cancelTrackedJob('a'), true)
  assert.deepEqual(cancelled, ['a'])
  assert.equal(status('a'), 'cancelled')
  starts[0].sink.webContents.send('job:complete', { output: { job_id: 'a', clips: [] } })
  assert.equal(status('a'), 'cancelled')
  assert.equal(starts.length, 2, 'the process is still stopping')
  starts[0].onExit()
  assert.deepEqual(starts.map((s) => s.jobId), ['a', 'b', 'c'])
})

test('live job ids cover queued and running jobs; quitting records queued jobs as cancelled', () => {
  const { manager, records, enqueue } = setup()
  enqueue('a'); enqueue('b'); enqueue('c')
  assert.deepEqual([...manager.liveJobIds()].sort(), ['a', 'b', 'c'])
  manager.cancelQueuedJobsForQuit()
  assert.deepEqual(records, [{ dir: '/clips', jobId: 'c', status: 'cancelled' }])
})

test('a queued or running job that continues from an earlier run names that run’s folder until it ends (BUG-032)', () => {
  const { manager, starts, enqueue } = setup()
  const earlier = path.resolve('/clips/earlier-run')
  manager.enqueueJob('a', { videoUrl: '/videos/a.mp4', resumeTranscript: path.join(earlier, 'transcript.json') }, '/clips')
  enqueue('b')
  manager.enqueueJob('c', { videoUrl: '/videos/c.mp4', resumeTranscript: path.join(earlier, 'transcript.partial.json') }, '/clips')
  assert.deepEqual([...manager.liveResumeFolders()], [earlier], 'queued and running alike, once each')
  for (let i = 0; i < 3; i++) {
    starts[i].sink.webContents.send('job:error', { message: 'x' })
    starts[i].onExit()
  }
  assert.deepEqual(starts.map((s) => s.jobId), ['a', 'b', 'c'])
  assert.deepEqual([...manager.liveResumeFolders()], [], 'a finished job holds nothing')
})

test('a failed or cancelled job that saved its transcript can continue from it; others cannot', (t) => {
  const os = require('node:os')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-resume-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { manager, starts, enqueue } = setup()
  const transcriptFor = (id) => {
    fs.mkdirSync(path.join(root, id), { recursive: true })
    fs.writeFileSync(path.join(root, id, 'transcript.json'), '{"segments":[]}')
    return path.join(root, id, 'transcript.json')
  }
  enqueue('planned', root); enqueue('early', root)
  assert.equal(manager.resumableJob('planned'), null, 'a running job cannot be continued')
  const transcript = transcriptFor('planned')
  starts[0].sink.webContents.send('job:error', { message: 'The AI model was not found.' })
  starts[1].sink.webContents.send('job:error', { message: 'Audio transcription failed.' })
  const snapshot = (id) => manager.listJobs().find((job) => job.id === id)
  assert.equal(snapshot('planned').transcriptSaved, true)
  assert.equal(snapshot('early').transcriptSaved, undefined, 'failed before its transcript was saved')
  const resumable = manager.resumableJob('planned')
  assert.equal(resumable.request.videoUrl, '/videos/planned.mp4')
  assert.equal(resumable.transcript, transcript)
  assert.equal(manager.resumableJob('early'), null)
  assert.equal(manager.resumableJob('unknown'), null)

  enqueue('stopped', root)
  transcriptFor('stopped')
  assert.equal(manager.cancelTrackedJob('stopped'), true)
  assert.equal(snapshot('stopped').transcriptSaved, true)
  assert.equal(manager.resumableJob('stopped').transcript, path.join(root, 'stopped', 'transcript.json'))

  enqueue('done', root)
  transcriptFor('done')
  starts.at(-1).sink.webContents.send('job:complete', { output: { job_id: 'done', clips: [] } })
  assert.equal(snapshot('done').transcriptSaved, undefined, 'a completed job has nothing to continue')
  assert.equal(manager.resumableJob('done'), null)

  fs.rmSync(transcript)
  assert.equal(manager.resumableJob('planned'), null, 'the file is checked again when continuing')
})

test('a continued run that stops before saving its own transcript continues from the one it was given', (t) => {
  const os = require('node:os')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-resume-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const given = path.join(root, 'earlier', 'transcript.json')
  fs.mkdirSync(path.dirname(given), { recursive: true })
  fs.writeFileSync(given, '{"segments":[]}')
  const { manager, starts } = setup()
  const submitted = { videoUrl: '/videos/talk.mp4', clippingMode: 'advanced' }
  manager.enqueueJob('continued', { ...submitted, clippingMode: 'quality', resumeTranscript: given }, root, submitted)
  assert.equal(manager.listJobs()[0].request.clippingMode, 'advanced', 'the list shows the options as submitted')
  starts[0].sink.webContents.send('job:error', { message: 'The video could not be downloaded.' })
  assert.equal(manager.listJobs()[0].transcriptSaved, true)
  const resumable = manager.resumableJob('continued')
  assert.equal(resumable.transcript, given)
  assert.equal(resumable.request.clippingMode, 'advanced')
  assert.equal(resumable.request.resumeTranscript, undefined)
})

test('a run cancelled as its transcript is saved offers to continue once its process exits', (t) => {
  const os = require('node:os')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-resume-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { manager, starts, enqueue } = setup()
  enqueue('late', root)
  assert.equal(manager.cancelTrackedJob('late'), true)
  assert.equal(manager.listJobs()[0].transcriptSaved, undefined)
  fs.mkdirSync(path.join(root, 'late'), { recursive: true })
  fs.writeFileSync(path.join(root, 'late', 'transcript.json'), '{"segments":[]}')
  starts[0].onExit()
  assert.equal(manager.listJobs()[0].transcriptSaved, true)
})

test('only finished jobs can be dismissed from the session list', () => {
  const { manager, starts, enqueue } = setup()
  enqueue('a')
  assert.equal(manager.dismissJob('a'), false)
  starts[0].sink.webContents.send('job:error', { message: 'Stopped.' })
  assert.equal(manager.dismissJob('a'), true)
  assert.equal(manager.listJobs().length, 0)
})

test('stage progress survives snapshots and cancellation freezes the active elapsed time', () => {
  const f = setup(); f.enqueue('progress')
  const stages = [{ id: 'download', state: 'running', percent: 42, elapsed_ms: 2300, completed: 42, total: 100, unit: 'bytes' }]
  f.starts[0].sink.webContents.send('job:progress', { status: 'downloading', percent: 7, stages })
  let job = f.manager.listJobs()[0]
  assert.equal(job.stages[0].percent, 42)
  f.starts[0].sink.webContents.send('job:progress', { stages: [{ ...stages[0], id: '/private/source' }] })
  assert.equal(f.manager.listJobs()[0].stages[0].id, 'download')
  f.manager.cancelTrackedJob('progress')
  job = f.manager.listJobs()[0]
  assert.equal(job.stages[0].state, 'cancelled')
  assert.ok(job.stages[0].elapsed_ms >= 2300)
})


test('saved stage timing boundary rejects invalid values and strips arbitrary fields', () => {
  const valid = { id: 'download', state: 'completed', percent: 100, elapsed_ms: 5000, secret: '/private/source' }
  assert.equal(progress.parseStages([valid])[0].secret, undefined)
  for (const bad of [{ ...valid, percent: Infinity }, { ...valid, elapsed_ms: -1 }, { ...valid, id: '__proto__' }, { ...valid, state: 'secret' }]) {
    assert.equal(progress.parseStages([bad]), undefined)
  }
  assert.equal(progress.parseStages([valid, valid]), undefined)
  const output = jobOutput.parseJobOutput({ job_id: 'x', clips: [], metrics: { pipeline_stages: [valid] } })
  assert.equal(output.metrics.pipeline_stages[0].elapsed_ms, 5000)
})

test('a cancelled job holds its folders until its process has ended, even when taken off the list (BUG-306)', () => {
  const { manager, starts, enqueue } = setup()
  const earlier = path.resolve('/clips/earlier')
  manager.enqueueJob('a', { videoUrl: '/videos/a.mp4', resumeTranscript: path.join(earlier, 'transcript.json') }, '/clips')
  enqueue('b')
  assert.equal(manager.cancelTrackedJob('a'), true)
  assert.deepEqual([...manager.liveJobIds()], ['b'], 'it is finished in the list')
  manager.dismissJob('a')
  assert.deepEqual([...manager.foldersInUse()].sort(), [earlier, path.join('/clips', 'a'), path.join('/clips', 'b')].sort())
  starts[0].onExit()
  assert.deepEqual([...manager.foldersInUse()], [path.join('/clips', 'b')])
})
