// Security audit regressions for the worker process boundary in pipeline-runner.ts:
// what the child inherits, and how far untrusted worker stdout is trusted.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const ts = require('typescript')
const { PassThrough } = require('node:stream')
const { EventEmitter } = require('node:events')

function loadSource(file, mocks = {}, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/main', file), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const module = { exports: {} }
  vm.runInNewContext(js, { module, exports: module.exports, require: (id) => mocks[id] ?? require(id), URL, Set, Map, process, Buffer, console, setTimeout, clearTimeout, queueMicrotask, __dirname: path.join(__dirname, '../../src/main'), ...globals })
  return module.exports
}
function loadShared(file) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/shared', file), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const module = { exports: {} }
  vm.runInNewContext(js, { module, exports: module.exports, require: (id) => id.startsWith('./') ? loadShared(`${id.slice(2)}.ts`) : require(id), URL })
  return module.exports
}

const WORK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-audit-pipeline-'))
process.on('exit', () => fs.rmSync(WORK_HOME, { recursive: true, force: true }))
const jobOutput = loadShared('job-output.ts')
const jobContract = loadShared('job-contract.ts')
const runHistory = loadSource('run-history.ts', { '../shared/video-source': loadShared('video-source.ts'), './durable-file': loadSource('durable-file.ts') })
const SECRET = 'sk-or-v1-audit-secret'
const jobGates = loadSource('job-gates.ts', { '../shared/providers': loadShared('providers.ts'), '../shared/whisper-models': loadShared('whisper-models.ts') })

function fakeChild() {
  const child = new EventEmitter()
  child.pid = 4242
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  return child
}

function startRunner({ child, env = process.env, onSpawn = () => {}, settings: settingsOverride = {}, clock = null }) {
  const sent = []
  const signals = []
  const settings = { openrouterApiKey: SECRET, outputDirectory: WORK_HOME, pythonPath: '/opt/python3', enginePath: WORK_HOME, ...settingsOverride }
  const runner = loadSource('pipeline-runner.ts', {
    electron: { app: { isPackaged: false, getPath: () => WORK_HOME } },
    fs: { ...fs, existsSync: () => true },
    child_process: { execFile: require('node:child_process').execFile, spawn: (command, args, options) => { onSpawn(command, args, options); return child } },
    './settings-store': { loadSettings: () => settings, getSettingsForBridge: () => ({ OPENROUTER_API_KEY: SECRET, LOCAL_MODE: 'true', LOCAL_OUTPUT_DIR: WORK_HOME }), vocabularyTerms: () => [] },
    './job-gates': jobGates,
    './claude-plan/runner': { claudePlanEnvironment: () => ({}) },
    './agy-plan/runner': { agyPlanEnvironment: () => ({}) },
    './logger': { logger: { info() {}, error() {}, warn() {} } },
    '../shared/job-output': jobOutput,
    '../shared/run-diagnostics': loadShared('run-diagnostics.ts'),
    '../shared/job-progress': loadShared('job-progress.ts'),
    './run-history': runHistory,
    '../shared/job-contract': jobContract,
    './tools': { resolveBinary: () => '/staged/engine-bin/ffmpeg' },
    // The output window's steady clock reads the test clock when one is given.
    perf_hooks: clock ? { performance: { now: () => clock.now } } : require('node:perf_hooks')
  }, {
    process: { ...process, platform: 'darwin', env, kill: (pid, signal) => { signals.push({ pid, signal }) } },
    // A test clock: Date.now() reads `clock.now` when one is given.
    ...(clock ? { Date: Object.assign(class extends Date {}, { now: () => clock.now }) } : {})
  })
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, data) => sent.push({ channel, data }) } }
  return { runner, window, sent, signals, settings }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('the worker gets a minimal environment: no proxies, interpreter hooks or injected libraries, and the key never touches argv or stdin', () => {
  const child = fakeChild()
  let workerInput = ''
  child.stdin.on('data', (chunk) => { workerInput += chunk.toString() })
  const hostile = {
    PATH: '/usr/bin:/bin', HOME: WORK_HOME,
    HTTP_PROXY: 'http://127.0.0.1:8080', HTTPS_PROXY: 'http://127.0.0.1:8080', ALL_PROXY: 'socks5://127.0.0.1:1080', NO_PROXY: '*',
    PYTHONSTARTUP: '/tmp/hook.py', PYTHONHOME: '/tmp/py', PYTHONPATH: '/tmp/site', PYTHONWARNINGS: 'x', PYTHONINSPECT: '1',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib', DYLD_LIBRARY_PATH: '/tmp', LD_PRELOAD: '/tmp/evil.so', LD_LIBRARY_PATH: '/tmp',
    NODE_OPTIONS: '--require /tmp/evil.js', REQUESTS_CA_BUNDLE: '/tmp/ca.pem', CURL_CA_BUNDLE: '/tmp/ca.pem',
    OPENROUTER_API_KEY: 'stale-process-key', AWS_SECRET_ACCESS_KEY: 'aws', BRIDGECLIP_API_KEY: 'server', YTDLP_PROXIES: 'socks5h://u:p@10.0.0.1:1'
  }
  let spawned
  const { runner, window } = startRunner({ child, env: hostile, onSpawn: (command, args, options) => { spawned = { command, args, options } } })
  runner.startClipJob('audit-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  assert.ok(spawned, 'worker spawned')
  assert.equal(spawned.command, '/opt/python3')
  assert.equal(spawned.args.length, 1)
  assert.ok(!JSON.stringify(spawned.args).includes(SECRET))
  assert.ok(!workerInput.includes(SECRET), 'stdin config carries no key')
  assert.equal(Object.hasOwn(JSON.parse(workerInput), 'clip_request'), false, 'no clip request, no clip_request field')
  assert.equal(spawned.options.shell, undefined)
  assert.equal(spawned.options.detached, true)
  assert.equal(spawned.options.cwd, runner.getEnginePath())
  const env = spawned.options.env
  for (const name of Object.keys(hostile)) {
    if (['PATH', 'HOME', 'PYTHONPATH', 'OPENROUTER_API_KEY'].includes(name)) continue
    assert.equal(env[name], undefined, `${name} must not reach the worker`)
  }
  assert.equal(env.OPENROUTER_API_KEY, SECRET)
  assert.equal(env.PYTHONPATH, runner.getEnginePath())
  assert.equal(env.PATH.split(path.delimiter)[0], '/staged/engine-bin')
  assert.equal(env.PYTHONDONTWRITEBYTECODE, '1')
  assert.ok(env.BRIDGECLIP_WORK_ROOT.startsWith(WORK_HOME))
  child.emit('close', 1, null)
})

test('the worker and the engine check start without a console window (BUG-034)', async () => {
  const child = fakeChild()
  let spawned
  const { runner, window } = startRunner({ child, onSpawn: (command, args, options) => { spawned = options } })
  runner.startClipJob('hidden-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  assert.equal(spawned.windowsHide, true)
  child.emit('close', 1, null)

  let checkOptions = null
  const execFile = () => {}
  execFile[require('node:util').promisify.custom] = async (file, args, options) => {
    checkOptions = options
    return { stdout: JSON.stringify({ status: 'ok' }), stderr: '' }
  }
  const checker = loadSource('pipeline-runner.ts', {
    electron: { app: { isPackaged: false } }, child_process: { execFile },
    './settings-store': {}, './job-gates': {}, './claude-plan/runner': {}, './agy-plan/runner': {}, './logger': {}, '../shared/job-output': {},
    '../shared/run-diagnostics': loadShared('run-diagnostics.ts'), '../shared/job-progress': loadShared('job-progress.ts'),
    '../shared/job-contract': jobContract, './run-history': {}, './tools': {}
  })
  assert.equal((await checker.validatePython('/opt/python3', WORK_HOME)).ok, true)
  assert.equal(checkOptions.windowsHide, true)
})

test('the worker gets its config as one line and its stdin stays open, so it ends when the app does (BUG-033)', () => {
  const child = fakeChild()
  let workerInput = ''
  child.stdin.on('data', (chunk) => { workerInput += chunk.toString() })
  const { runner, window } = startRunner({ child })
  runner.startClipJob('tied-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  assert.ok(workerInput.endsWith('\n'))
  assert.equal(workerInput.indexOf('\n'), workerInput.length - 1, 'the config is a single line')
  assert.equal(JSON.parse(workerInput).job_id, 'tied-job')
  assert.equal(child.stdin.writableEnded, false, 'stdin is not closed after the config')
  child.emit('close', 0, null)
})

test('every console program the main process starts is started hidden (BUG-034)', () => {
  // The packaged app has no console, so Windows opens a window for any console program started without windowsHide.
  const root = path.join(__dirname, '../../src/main')
  const files = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts')) files.push(full)
    }
  }
  walk(root)
  const missing = []
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const match of source.matchAll(/\b(execFile|execFileAsync|execFileSync|spawn|spawnSync)\(/g)) {
      const lineStart = source.lastIndexOf('\n', match.index) + 1
      if (/\/\/|^\s*\*/.test(source.slice(lineStart, match.index))) continue // a comment, not a call
      // The call's text up to its closing parenthesis.
      let depth = 0
      let end = match.index + match[0].length - 1
      for (; end < source.length; end++) {
        if (source[end] === '(') depth++
        else if (source[end] === ')' && --depth === 0) break
      }
      const call = source.slice(match.index, end + 1)
      if (!call.includes('windowsHide')) missing.push(`${path.relative(root, file)}:${source.slice(0, match.index).split('\n').length}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('a three-hour job’s ordinary progress keeps running, while a real flood is still stopped (BUG-004)', async () => {
  // A rendering line with stage rows and a usage table, about 2 KB, as the engine sends them.
  const stages = Array.from({ length: 8 }, (_, i) => ({ key: `stage-${i}`, label: `Stage ${i}`, state: 'running', percent: 40, detail: 'x'.repeat(60) }))
  const diagnostics = { models: Array.from({ length: 5 }, (_, i) => ({ stage: 'planning', model: `model-${i}`, requests: 3, input_tokens: 12000, output_tokens: 900, cost_usd: 0.0123 })) }
  const line = JSON.stringify({ type: 'progress', status: 'rendering', step: 'Rendering clip 3 of 9', percent: 55, clips_done: 2, clips_total: 9, stages, diagnostics }) + '\n'
  assert.ok(line.length > 1500, String(line.length))

  const clock = { now: 1_000_000 }
  const child = fakeChild()
  const { runner, window, sent, signals } = startRunner({ child, clock })
  runner.startClipJob('long-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  // Five lines a second for three hours of the test clock: about 100 MiB in all, far over the old 32 MiB.
  for (let second = 0; second < 3 * 3600; second++) {
    clock.now += 1000
    child.stdout.write(line.repeat(5))
    if (second % 600 === 0) await tick()
  }
  await tick()
  assert.equal(sent.filter((event) => event.channel === 'job:error').length, 0)
  assert.deepEqual(signals, [])

  // 17 MiB inside one minute is still a flood.
  const floodClock = { now: 5_000_000 }
  const flooding = fakeChild()
  const flood = startRunner({ child: flooding, clock: floodClock })
  flood.runner.startClipJob('flood-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, flood.window)
  const raw = 'x'.repeat(64 * 1024) + '\n'
  for (let i = 0; i < 17 * 16; i++) {
    floodClock.now += 100
    flooding.stdout.write(raw)
  }
  await tick()
  assert.deepEqual(flood.sent.map((event) => event.channel), ['job:error'])
  assert.equal(flood.sent[0].data.message, 'The clipping engine produced too much output and was stopped.')
  child.emit('close', 0, null)
  flooding.emit('close', null, 'SIGKILL')
})

test('raw worker output never reaches the renderer, and a line over 8 MiB stops the worker', async () => {
  const child = fakeChild()
  const { runner, window, sent, signals } = startRunner({ child })
  runner.startClipJob('audit-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  child.stdout.write(`OPENROUTER_API_KEY=${SECRET}\nTraceback: /Users/private/${SECRET}\n`)
  child.stdout.write(`{"type":"progress","status":"rendering","step":"Rendering https://evil.example/${SECRET}","percent":5}\n`)
  child.stdout.write(`{"type":"error","message":"Provider rejected key=${SECRET}","hint":"See /Users/private/x","code":"../x","stage":"/etc","http_status":"401"}\n`)
  await tick()
  // Raw (non-JSON) lines are dropped; JSON fields with URLs, paths or key/token/secret markers are replaced.
  assert.ok(!JSON.stringify(sent).includes(SECRET))
  assert.ok(!JSON.stringify(sent).includes('/Users/private'))
  assert.equal(sent.find((event) => event.channel === 'job:progress').data.step, 'The clipping engine could not complete this step.')
  const errors = sent.filter((event) => event.channel === 'job:error')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].data.message, 'The clipping engine could not complete this step.')
  assert.equal(errors[0].data.hint, 'The clipping engine could not complete this step.')
  assert.equal(errors[0].data.failureCode, undefined)
  assert.equal(errors[0].data.failureStage, undefined)
  assert.equal(errors[0].data.httpStatus, undefined)

  const huge = fakeChild()
  const oversized = startRunner({ child: huge })
  oversized.runner.startClipJob('audit-job-2', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, oversized.window)
  huge.stdout.write('{"type":"progress","step":"' + 'a'.repeat(8 * 1024 * 1024 + 1) + '"}\n')
  await tick()
  assert.deepEqual(oversized.signals, [{ pid: -4242, signal: 'SIGKILL' }])
  assert.deepEqual(oversized.sent.map((event) => event.channel), ['job:error'])
  assert.equal(oversized.sent[0].data.message, 'The clipping engine produced too much output and was stopped.')
  assert.equal(signals.length, 0)
  child.emit('close', 1, null)
  huge.emit('close', null, 'SIGKILL')
})

test('a progress flood is treated as a hostile worker', async () => {
  const child = fakeChild()
  // A still clock: all 60 lines arrive at one instant.
  const { runner, window, sent, signals } = startRunner({ child, clock: { now: 3_000_000 } })
  runner.startClipJob('audit-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  child.stdout.write('{"type":"progress","status":"rendering","step":"x","percent":1}\n'.repeat(60))
  await tick()
  assert.deepEqual(signals, [{ pid: -4242, signal: 'SIGKILL' }])
  assert.equal(sent.filter((event) => event.channel === 'job:progress').length, 50)
  assert.equal(sent.filter((event) => event.channel === 'job:error').length, 1)
  child.emit('close', null, 'SIGKILL')
})

test('progress that queued while the main process was busy is not taken for a flood, while a steady flood still is (BUG-036)', async () => {
  const line = '{"type":"progress","status":"downloading","step":"Downloading video stream","percent":12}\n'
  const clock = { now: 4_000_000 }
  const child = fakeChild()
  const { runner, window, sent, signals } = startRunner({ child, clock })
  runner.startClipJob('busy-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  child.stdout.write(line)
  await tick()
  // A dialog held the main process for 12 seconds; 60 lines queued in the pipe and arrive at once.
  clock.now += 12_000
  child.stdout.write(line.repeat(60))
  await tick()
  assert.deepEqual(signals, [])
  assert.equal(sent.filter((event) => event.channel === 'job:error').length, 0)
  assert.equal(sent.filter((event) => event.channel === 'job:progress').length, 61)
  // A hundred lines a second, every second, is still a flood.
  for (let second = 0; second < 20 && signals.length === 0; second++) {
    clock.now += 1000
    child.stdout.write(line.repeat(100))
    await tick()
  }
  assert.deepEqual(signals, [{ pid: -4242, signal: 'SIGKILL' }])
  assert.equal(sent.filter((event) => event.channel === 'job:error').length, 1)
  child.emit('close', null, 'SIGKILL')
})

test('a result line over 1 MiB, from a run with many clips, still completes the job (BUG-036)', async () => {
  const child = fakeChild()
  const { runner, window, sent, signals } = startRunner({ child })
  runner.startClipJob('big-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  const clips = Array.from({ length: 100 }, (_, i) => ({
    clip_index: i, s3_url: path.join(WORK_HOME, `clip_${i}.mp4`), duration_ms: 30_000, start_time_ms: i * 30_000,
    end_time_ms: (i + 1) * 30_000, virality_score: 0.5, summary: 'A long editorial summary. '.repeat(600)
  }))
  const result = JSON.stringify({ type: 'result', status: 'completed', job_id: 'big-job', output: { job_id: 'big-job', clips } }) + '\n'
  assert.ok(result.length > 1.5 * 1000 * 1000, String(result.length))
  child.stdout.write(result)
  await tick()
  await tick()
  child.emit('close', 0, null)
  assert.deepEqual(signals, [])
  assert.equal(sent.filter((event) => event.channel === 'job:error').length, 0)
  assert.equal(sent.filter((event) => event.channel === 'job:complete').length, 1)
})

test('a result is accepted once, only for this job, and only with a clean exit', async () => {
  const child = fakeChild()
  const { runner, window, sent } = startRunner({ child })
  runner.startClipJob('audit-job', { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
  const result = (jobId) => JSON.stringify({ type: 'result', status: 'completed', job_id: jobId, output: { job_id: jobId, clips: [{ clip_index: 0, s3_url: '/etc/passwd', duration_ms: 1, start_time_ms: 0, end_time_ms: 1, virality_score: 1 }] } }) + '\n'
  child.stdout.write(result('audit-job'))
  child.stdout.write(result('audit-job'))
  await tick()
  assert.equal(sent.filter((event) => event.channel === 'job:error').length, 1, 'a second result is an error')
  child.emit('close', 0, null)
  assert.equal(sent.some((event) => event.channel === 'job:complete'), false)
})

// ── A job that waited in the queue is checked against today's provider choices ─────────────────────

const GEMINI_LOCAL = { aiProvider: 'gemini', geminiApiKey: 'AIza-key', transcriptionSource: 'local', localWhisperMode: 'builtin' }

test('a queued job whose providers changed while it waited stops with a plain reason, spawns nothing, and frees its slot', async () => {
  const cases = [
    ['the OpenRouter key was removed', { aiProvider: 'openrouter', openrouterApiKey: '', transcriptionSource: 'cloud' }, {}, /OpenRouter API key is required/],
    ['it was queued as Advanced and the provider is now Gemini', GEMINI_LOCAL, { clippingMode: 'advanced', plannerModel: 'a/planner', transcriptionModel: 'a/speech' }, /Advanced mode picks models from the OpenRouter catalog/],
    ['the Gemini key was removed', { ...GEMINI_LOCAL, geminiApiKey: '' }, {}, /Gemini API key/],
    ['cloud transcription lost its OpenRouter key', { aiProvider: 'gemini', geminiApiKey: 'AIza-key', transcriptionSource: 'cloud', openrouterApiKey: '' }, {}, /Cloud transcription uses OpenRouter/],
    ['the Whisper server address was cleared', { ...GEMINI_LOCAL, localWhisperMode: 'server', localWhisperUrl: '' }, {}, /Whisper server URL/]
  ]
  for (const [name, settings, config, message] of cases) {
    const child = fakeChild()
    let spawned = false
    const exits = []
    const { runner, window, sent } = startRunner({ child, settings, onSpawn: () => { spawned = true } })
    runner.startClipJob('queued-job', { videoUrl: path.join(WORK_HOME, 'video.mp4'), ...config }, window, () => exits.push('exit'))
    await tick()
    assert.equal(spawned, false, `${name}: no engine process`)
    const errors = sent.filter((event) => event.channel === 'job:error')
    assert.equal(errors.length, 1, name)
    assert.match(errors[0].data.message, message, name)
    assert.equal(errors[0].data.jobId, 'queued-job')
    assert.deepEqual(exits, ['exit'], `${name}: the queue slot is released`)
  }
})

test('a queued job still starts when its providers are unchanged, and a queued Economy job that now runs on Gemini runs as Quality', async () => {
  let workerInput = ''
  const child = fakeChild()
  child.stdin.on('data', (chunk) => { workerInput += chunk.toString() })
  let spawned = false
  const { runner, window } = startRunner({ child, settings: GEMINI_LOCAL, onSpawn: () => { spawned = true } })
  runner.startClipJob('queued-job', { videoUrl: path.join(WORK_HOME, 'video.mp4'), clippingMode: 'economy', layoutVision: true }, window)
  assert.equal(spawned, true)
  const config = JSON.parse(workerInput)
  assert.equal(config.clipping_mode, 'quality', 'Economy is an OpenRouter model preset')
  assert.equal(Object.hasOwn(config, 'planner_model'), false)

  const router = fakeChild()
  let routerInput = ''
  router.stdin.on('data', (chunk) => { routerInput += chunk.toString() })
  const openrouter = startRunner({ child: router, settings: { aiProvider: 'openrouter', transcriptionSource: 'cloud' } })
  openrouter.runner.startClipJob('queued-job', { videoUrl: path.join(WORK_HOME, 'video.mp4'), clippingMode: 'economy', layoutVision: true }, openrouter.window)
  assert.equal(JSON.parse(routerInput).clipping_mode, 'economy', 'OpenRouter jobs run exactly as queued')
})

test('an Advanced job with local Whisper sends the planner model and no transcription model to the engine', () => {
  let workerInput = ''
  const child = fakeChild()
  child.stdin.on('data', (chunk) => { workerInput += chunk.toString() })
  const { runner, window } = startRunner({ child, settings: { aiProvider: 'openrouter', transcriptionSource: 'local', localWhisperMode: 'builtin' } })
  runner.startClipJob('queued-job', { videoUrl: path.join(WORK_HOME, 'video.mp4'), clippingMode: 'advanced', plannerModel: 'a/planner' }, window)
  const config = JSON.parse(workerInput)
  assert.equal(config.clipping_mode, 'advanced')
  assert.equal(config.planner_model, 'a/planner')
  assert.equal(Object.hasOwn(config, 'transcription_model'), false)
})

test('a crash after the clips were saved is a finished job, not "Clipping failed" (BUG-254)', async () => {
  const close = async (jobId, savedId) => {
    const child = fakeChild()
    const { runner, window, sent } = startRunner({ child })
    runner.startClipJob(jobId, { videoUrl: path.join(WORK_HOME, 'video.mp4') }, window)
    const output = (id) => ({ job_id: id, clips: [{ clip_index: 0, s3_url: '/clips/clip_00.mp4', duration_ms: 1, start_time_ms: 0, end_time_ms: 1, virality_score: 1 }] })
    if (savedId) {
      fs.mkdirSync(path.join(WORK_HOME, jobId), { recursive: true })
      fs.writeFileSync(path.join(WORK_HOME, jobId, 'job_output.json'), JSON.stringify(output(savedId)))
    }
    child.stdout.write(JSON.stringify({ type: 'result', status: 'completed', job_id: jobId, output: output(jobId) }) + '\n')
    await tick()
    child.emit('close', 0xC0000005, null)
    return sent.map((event) => event.channel).filter((channel) => channel !== 'job:progress')
  }
  assert.deepEqual(await close('saved-job', 'saved-job'), ['job:complete'])
  assert.deepEqual(await close('unsaved-job', null), ['job:error'])
  assert.deepEqual(await close('other-job', 'someone-else'), ['job:error'])
})
