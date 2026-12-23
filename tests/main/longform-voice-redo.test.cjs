'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// BUG-211: a paragraph that failed its checks was never spoken again, whatever the person pressed.

const PYTHON = path.join(ROOT, 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
const FFMPEG = path.join(ROOT, 'engine-bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')

const take = (seed, problems = ['Whisper heard 50% of the words as written']) => ({
  seed, seconds: 2, speechSeconds: 1.5, wps: 3, match: problems.length ? 0.5 : 1, matchModel: 'small.en', heard: '', peakDbfs: -3, clipped: 0,
  longestPause: 0, tookSeconds: 1, audioSeconds: 2, problems, notes: []
})
const entry = (status, takes, extra = {}) => ({ hash: 'h', status, seed: 7, tries: takes.length, seconds: 2, wps: 3, match: 0.5, note: null, takes, spoken: null, ...extra })

function manifestRules() {
  const { dir, cleanup } = tempDir('bridgeclip-voice-redo-')
  const { electron } = fakeElectron(dir)
  return { dir, cleanup, app: loadMain(`export * from './src/main/longform/voice/manifest'`, { electron }) }
}

test('a redo gives failed paragraphs three new tries with new seeds, and leaves the others alone', () => {
  const { dir, app, cleanup } = manifestRules()
  try {
    const manifest = { version: 1, model: null, settings: null, entries: {
      p01: entry('passed', [take(7, [])]), p02: entry('failed', [take(7), take(8), take(9)]), p03: entry('todo', [take(7)]) } }
    assert.deepEqual(app.retryFailed(manifest), ['p02'])
    assert.deepEqual(Object.values(manifest.entries).map((e) => e.status), ['passed', 'todo', 'todo'])
    assert.equal(app.nextSeed(manifest.entries.p02), 10)
    fs.mkdirSync(path.join(dir, 'audio', 'narration'), { recursive: true })
    // Stop, then Continue: the count goes on from the file.
    const reread = () => { app.writeManifest(dir, manifest); return app.readManifest(dir).entries.p02 }
    for (const seed of [10, 11]) {
      manifest.entries.p02.takes.push(take(seed))
      assert.equal(app.triesUsed(reread()), false, `after seed ${seed}`)
    }
    manifest.entries.p02.takes.push(take(12))
    assert.equal(app.triesUsed(reread()), true, 'three new tries, not more')
    assert.equal(app.triesUsed(manifest.entries.p03), false)
    // A second redo goes on with the next seed.
    manifest.entries.p02.status = 'failed'
    app.retryFailed(manifest)
    assert.equal(app.nextSeed(reread()), 13)
    assert.equal(app.triesUsed(reread()), false)
  } finally { cleanup() }
})

test('a damaged start of the new tries never hands out endless ones', () => {
  const { dir, app, cleanup } = manifestRules()
  try {
    fs.mkdirSync(path.join(dir, 'audio', 'narration'), { recursive: true })
    for (const redoFrom of [999, -1, 1.5, 'x', null]) {
      fs.writeFileSync(app.manifestPath(dir), JSON.stringify({ version: 1, entries: { p02: entry('todo', [take(7), take(8), take(9)], { redoFrom }) } }))
      const read = app.readManifest(dir).entries.p02
      assert.ok((read.redoFrom ?? 0) <= 3)
    }
  } finally { cleanup() }
})

const SPEAK = `
import json, math, os, struct, sys, wave
job = json.load(open(sys.argv[sys.argv.index('--jobs') + 1], encoding='utf-8'))
for item in job['items']:
    rate = 24000
    stray = [int(9000 * math.sin(i * .06)) for i in range(int(rate * .2))] + [0] * rate if os.path.exists(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'stray.txt')) else []
    samples = stray + [0] * int(rate * .3) + [int(9000 * math.sin(i * .06)) for i in range(int(rate * 1.5))] + [0] * int(rate * .3)
    with wave.open(item['out'], 'wb') as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(rate)
        out.writeframes(struct.pack('<%dh' % len(samples), *samples))
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'spoken.txt'), 'a') as log:
        log.write(os.path.basename(item['out']) + '\\n')
    print(json.dumps({'out': item['out'], 'tookSeconds': 1, 'audioSeconds': 2.1}), flush=True)
`

const TOOLS = `
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
kind = sys.argv[1]
if kind == 'probe':
    print(json.dumps({'ok': True}))
elif kind == 'check':
    bad = open(os.path.join(here, 'bad.txt')).read().split()
    print(json.dumps({'match': .5 if os.path.basename(sys.argv[2]) in bad else 1.0, 'heard': 'x', 'speech': [1.5, 3.0] if os.path.exists(os.path.join(here, 'stray.txt')) else [.3, 1.8]}))
elif kind == 'extent':
    takes = json.load(open(sys.argv[2], encoding='utf-8'))
    json.dump([t['words'] for t in takes], open(os.path.join(here, 'extent.json'), 'w', encoding='utf-8'))
    print(json.dumps({'takes': [{'id': t['id'], 'start': .3, 'end': 1.8} for t in takes]}))
elif kind == 'align':
    words = []
    for p in json.load(open(sys.argv[3], encoding='utf-8')):
        step = (p['end'] - p['start']) / len(p['words'])
        words += [{'w': w, 'p': p['id'], 'start': round(p['start'] + i * step, 3), 'end': round(p['start'] + (i + 1) * step - .01, 3)} for i, w in enumerate(p['words'])]
    json.dump(words, open(sys.argv[4], 'w', encoding='utf-8'))
    print(json.dumps({'words': len(words), 'placed': 0, 'unmatchedShare': 0}))
`

/** A video, a pretend Qwen and pretend voice tools; `bad` names the takes the check turns down. */
function voiceVideo(t) {
  const { dir, cleanup } = tempDir('bridgeclip-voice-run-')
  const resources = path.join(dir, 'resources')
  const video = path.join(dir, 'video')
  const qwen = path.join(dir, 'qwen')
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
  write(path.join(resources, 'engine', 'longform', 'voice_tools.py'), TOOLS)
  fs.symlinkSync(path.dirname(FFMPEG), path.join(resources, 'engine-bin'), 'junction')
  fs.symlinkSync(path.join(ROOT, 'engine-venv'), path.join(resources, 'engine-venv'), 'junction')
  write(path.join(qwen, 'speak.py'), SPEAK)
  write(path.join(qwen, 'Base', 'config.json'), '{}')
  write(path.join(video, 'project.json'), JSON.stringify({ title: 'Test', language: 'English', voice: { model: 'Base' } }))
  write(path.join(video, 'script', 'script.md'), ['## Chapter one', '<!-- p01 -->', 'This line is fine.', '<!-- p02 -->', 'This line goes wrong.', ''].join('\n'))
  write(path.join(video, 'style', 'voice', 'ref.txt'), 'A short clip of the narrator speaking.')
  const before = { env: process.env.QWEN_TTS_DIR, resources: process.resourcesPath }
  process.env.QWEN_TTS_DIR = qwen
  process.resourcesPath = resources
  const { electron } = fakeElectron(dir, { isPackaged: true })
  const app = loadMain(`export { runVoiceTask } from './src/main/longform/voice/task'
    export { writeWav } from './src/main/longform/voice/audio'
    export { loadLongformSettings } from './src/main/longform/settings'`, { electron })
  app.writeWav(path.join(video, 'style', 'voice', 'ref.wav'), Float32Array.from({ length: 24000 * 3 }, (_, i) => 0.3 * Math.sin(i * 0.06)), 24000)
  write(path.join(dir, 'userData', 'longform', 'settings.json'), JSON.stringify({ qwen: { dir: qwen, python: PYTHON } }))
  assert.equal(app.loadLongformSettings().qwen.python, PYTHON)
  t.after(() => {
    if (before.env === undefined) delete process.env.QWEN_TTS_DIR
    else process.env.QWEN_TTS_DIR = before.env
    process.resourcesPath = before.resources
    cleanup()
  })
  const bad = (names) => write(path.join(resources, 'engine', 'longform', 'bad.txt'), names.join('\n'))
  const run = async (extra = {}, stopAfter = null) => {
    fs.rmSync(path.join(qwen, 'spoken.txt'), { force: true })
    const stop = new AbortController()
    const outcome = await app.runVoiceTask({
      videoId: 'v1', videoFolder: video, storageFolder: dir, phaseId: 'voice', task: 'voice', chapter: null, choice: { model: 'local', effort: 'none' },
      resumeSession: null, signal: stop.signal, quitting: () => false, onSession() {}, onTokens() {}, onConversation() {}, onAccount() {}, onAgyRun() {}, ...extra
    }, (progress) => { if (stopAfter && progress.label.includes(stopAfter)) stop.abort() })
    const spoken = path.join(qwen, 'spoken.txt')
    return { outcome, spoken: fs.existsSync(spoken) ? fs.readFileSync(spoken, 'utf8').trim().split(/\s+/) : [],
      manifest: JSON.parse(fs.readFileSync(path.join(video, 'audio', 'narration', 'manifest.json'), 'utf8')) }
  }
  const tools = path.join(resources, 'engine', 'longform')
  return { run, bad, video, qwen, tools }
}

test('Redo speaks only the failed paragraph again; Continue after a stop goes on with the count', {
  skip: !(fs.existsSync(PYTHON) && fs.existsSync(FFMPEG)) && 'needs the engine Python and FFmpeg', timeout: 120_000
}, async (t) => {
  const { run, bad } = voiceVideo(t)
  bad(['p02-s7.wav', 'p02-s8.wav', 'p02-s9.wav', 'p02-s10.wav'])
  const first = await run()
  assert.equal(first.outcome.status, 'done', first.outcome.reason)
  assert.deepEqual(first.spoken, ['p01-s7.wav', 'p02-s7.wav', 'p02-s8.wav', 'p02-s9.wav'])
  assert.equal(first.manifest.entries.p02.status, 'failed')

  // Continue, or a run started for another reason, leaves it as it was.
  assert.deepEqual((await run()).spoken, [])

  // Redo, stopped after its first new try.
  const stopped = await run({ startedOver: true }, 'p02 retry 3 needs a retry')
  assert.equal(stopped.outcome.status, 'interrupted')
  assert.deepEqual(stopped.spoken, ['p02-s10.wav'])
  assert.equal(stopped.manifest.entries.p02.redoFrom, 3)

  const continued = await run()
  assert.equal(continued.outcome.status, 'done', continued.outcome.reason)
  assert.deepEqual(continued.spoken, ['p02-s11.wav'], 'the next seed, and only until it passes')
  assert.equal(continued.manifest.entries.p02.status, 'passed')
  assert.equal(continued.manifest.entries.p02.seed, 11)
  assert.equal(continued.manifest.entries.p01.takes.length, 1, 'a paragraph that passed is never touched')
})

test('a Redo that ends before anything is spoken still counts when it is continued (BUG-211)', {
  skip: !(fs.existsSync(PYTHON) && fs.existsSync(FFMPEG)) && 'needs the engine Python and FFmpeg', timeout: 120_000
}, async (t) => {
  const { run, bad, qwen } = voiceVideo(t)
  bad(['p02-s7.wav', 'p02-s8.wav', 'p02-s9.wav'])
  assert.equal((await run()).manifest.entries.p02.status, 'failed')
  // Qwen isn't there when the redo starts.
  fs.renameSync(path.join(qwen, 'speak.py'), path.join(qwen, 'speak.away'))
  const refused = await run({ startedOver: true })
  assert.equal(refused.outcome.status, 'blocked', refused.outcome.reason)
  fs.renameSync(path.join(qwen, 'speak.away'), path.join(qwen, 'speak.py'))
  const continued = await run()
  assert.deepEqual(continued.spoken, ['p02-s10.wav'])
  assert.equal(continued.manifest.entries.p02.status, 'passed')
})

test('Voice waits while a [NEEDS SOURCE] mark is left, and says where (BUG-244)', {
  skip: !(fs.existsSync(PYTHON) && fs.existsSync(FFMPEG)) && 'needs the engine Python and FFmpeg', timeout: 120_000
}, async (t) => {
  const { run, bad, video } = voiceVideo(t)
  bad([])
  const script = path.join(video, 'script', 'script.md')
  const clean = fs.readFileSync(script, 'utf8')
  assert.equal((await run()).outcome.status, 'done')
  fs.writeFileSync(script, clean.replace('This line goes wrong.', 'This line goes wrong. [NEEDS SOURCE]'))
  const waiting = await run()
  assert.equal(waiting.outcome.status, 'blocked')
  assert.match(waiting.outcome.reason, /NEEDS SOURCE\] in p02/)
  assert.deepEqual(waiting.spoken, [])
})

test('a stray sound before the words is no pause, and the cut check gets the words with their commas (BUG-259, BUG-260)', {
  skip: !(fs.existsSync(PYTHON) && fs.existsSync(FFMPEG)) && 'needs the engine Python and FFmpeg', timeout: 120_000
}, async (t) => {
  const { run, bad, video, qwen, tools } = voiceVideo(t)
  bad([])
  for (const folder of [qwen, tools]) fs.writeFileSync(path.join(folder, 'stray.txt'), '')
  const script = path.join(video, 'script', 'script.md')
  fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace('This line is fine.', 'Today, this line fell 96%.'))
  const result = await run()
  assert.equal(result.outcome.status, 'done', result.outcome.reason)
  assert.deepEqual(result.spoken, ['p01-s7.wav', 'p02-s7.wav'], 'the first take of each is good')
  assert.ok(result.manifest.entries.p01.takes[0].longestPause < 0.5, `${result.manifest.entries.p01.takes[0].longestPause}`)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tools, 'extent.json'), 'utf8'))[0], ['Today,', 'this', 'line', 'fell', '96%.'])
  const words = JSON.parse(fs.readFileSync(path.join(video, 'audio', 'words.json'), 'utf8'))
  assert.deepEqual(words.slice(0, 5).map((word) => word.w), ['Today', 'this', 'line', 'fell', '96%'])
})
