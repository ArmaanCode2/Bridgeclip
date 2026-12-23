'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Up to five videos may each have a Claude phase running (a setting; most tests here use two). At most two of
// them make a video. One video's phases share its files, and two new styles may be the same folder, so those wait.

const DONE = { status: 'done' }
const READY_FOR_STORYBOARD = { research: DONE, script: DONE }
const READY_FOR_CHAPTERS = { ...READY_FOR_STORYBOARD, storyboard: DONE, voice: DONE, images: DONE }
const idOf = (n) => `00000000-0000-4000-8000-00000000020${n}`
const sessionOf = (n) => `11111111-2222-4333-8444-55555555520${n}`

/** A fake Claude Code (and agy) first on PATH: a run says it started, waits for release-<video>, writes its log and says it ended. */
function fakeClaude(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
const video = path.basename(process.cwd()), task = (args[args.indexOf('-p') + 1].match(/task=(\\w+)/) || [])[1]
const say = (what) => fs.appendFileSync(path.join(__dirname, 'runs.jsonl'), JSON.stringify({ what, video, task, temp: process.env.TEMP }) + '\\n')
const session = '11111111-2222-4333-8444-55555555520' + video.slice(-1)
say('start')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session }))
if (fs.existsSync(path.join(__dirname, 'answer'))) console.log(JSON.stringify({ type: 'assistant', message: { model: 'claude-test' } }))
else console.log(JSON.stringify({ type: 'assistant', message: { model: '<synthetic>' } }))
// extra-<video>: the plan's limit is reached and the run goes on with paid extra usage.
const extra = path.join(__dirname, 'extra-' + video)
if (fs.existsSync(extra)) console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', overageStatus: 'allowed', isUsingOverage: true, resetsAt: Number(fs.readFileSync(extra, 'utf8')) } }))
// left-<video>: a program that holds this one's output open after it has ended.
if (fs.existsSync(path.join(__dirname, 'left-' + video))) {
  require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 25000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }).unref()
}
const timer = setInterval(() => {
  if (!fs.existsSync(path.join(__dirname, 'release-' + video))) return
  clearInterval(timer)
  // limit: the plan's limit in words; limit@<seconds>: Claude Code's own event with the reset, and an error that doesn't name it.
  const how = fs.readFileSync(path.join(__dirname, 'release-' + video), 'utf8'), limit = how.startsWith('limit'), resetsAt = Number(how.split('@')[1])
  if (resetsAt) console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, isUsingOverage: false } }))
  // limit-done: only the closing words are refused. nothing: the work was done already, so it writes no log.
  if ((!limit || how.startsWith('limit-done')) && how !== 'nothing') {
    fs.mkdirSync('logs', { recursive: true })
    fs.writeFileSync(path.join('logs', task + '.json'), JSON.stringify({ status: 'done', at: Date.now() }))
  }
  say('end')
  console.log(JSON.stringify(limit
    ? { type: 'result', subtype: 'error', is_error: true, result: resetsAt ? 'API error' : 'Claude usage limit reached', session_id: session }
    : { type: 'result', subtype: 'success', is_error: false, session_id: session, usage: { output_tokens: 100 + Number(video.slice(-1)) } }))
  if (limit) process.exitCode = 1
}, 20)
`)
  // npx beside a Node of its own, where BridgeClip looks for it: a render waits for render-<video>, then writes its file.
  const npm = path.join(bin, 'node_modules', 'npm', 'bin')
  fs.mkdirSync(npm, { recursive: true })
  const npx = `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2), bin = ${JSON.stringify(bin)}
const video = path.basename(path.resolve(args[args.indexOf('render') + 1], '..', '..'))
if (fs.existsSync(path.join(bin, 'busy-' + video))) console.error('  Waiting for another render to finish (pid 1, project X, running 0s).\\n  Lock: X')
const timer = setInterval(() => {
  if (fs.existsSync(path.join(bin, 'busy-' + video))) return
  if (!fs.existsSync(path.join(bin, 'render-' + video))) return
  clearInterval(timer)
  fs.writeFileSync(args[args.indexOf('--output') + 1], 'mp4')
}, 20)
`
  fs.writeFileSync(path.join(npm, 'npx-cli.js'), npx)
  if (process.platform === 'win32') {
    try { fs.linkSync(process.execPath, path.join(bin, 'node.exe')) } catch { fs.copyFileSync(process.execPath, path.join(bin, 'node.exe')) }
  } else {
    fs.writeFileSync(path.join(bin, 'npx'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(npm, 'npx-cli.js'))})\n`)
    fs.chmodSync(path.join(bin, 'npx'), 0o755)
  }
  fs.writeFileSync(path.join(bin, 'fake-agy.js'), "if (process.argv.includes('--version')) console.log('1.0.0')\n")
  for (const name of ['claude', 'agy']) {
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\nnode "%~dp0\\fake-${name}.js" %*\r\n`)
    else {
      fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, `fake-${name}.js`))})\n`)
      fs.chmodSync(path.join(bin, name), 0o755)
    }
  }
  return bin
}

/** One video per entry of `phases`, each with those phases, in an app whose Claude Code is the fake one. `atOnce` is the setting; null leaves the app's own. */
async function videos(phases, extra = {}, atOnce = 2, before_ = () => {}) {
  const { dir, cleanup } = tempDir('bridgeclip-two-claude-')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  fs.writeFileSync(path.join(skill, 'VERSION'), '1.7.0\n')
  const bin = fakeClaude(dir)
  const before = Object.fromEntries(['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'PATH', 'ARMAAN_LONGFORM_ROOT'].map((name) => [name, process.env[name]]))
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HOME: dir, USERPROFILE: dir, ARMAAN_LONGFORM_ROOT: path.join(dir, 'storage'), PATH: `${bin}${path.delimiter}${before.PATH}` })
  const app = loadMain(`
    export * from './src/main/longform/runner'
    export { resolveCli } from './src/main/assistant/cli-process'
    export { setVoiceLabBusy, whileVoiceChanges } from './src/main/longform/qwen-turn'
    export { tidyVideoMusic } from './src/main/longform/change-music'
    export { addStarterMusic } from './src/main/longform/sound-library'
    export { setFreesoundKey } from './src/main/longform/settings'
    export { syncKitAfterChapter } from './src/main/longform/style-kit'
    export { taskPrompt } from './src/main/longform/task-common'
    export { longformSettingsView, updateLongformSettings } from './src/main/longform/settings'
    export { claudeTaskArgs } from './src/main/longform/claude-task'
    export { CLAUDE_LIMIT, describeCliFailure } from './src/main/assistant/stream-parsers'
  `, { electron })
  const folders = phases.map((entry, n) => {
    const folder = path.join(dir, 'storage', 'projects', `video${n}`)
    fs.mkdirSync(path.join(folder, 'video'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open' }, { id: 'ch01', title: 'One' }] }))
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
      schema: 2, createdAt: '2026-12-22T09:00:00.000Z', topic: 'Test', slug: `video${n}`, targetMinutes: 5, style: 'default',
      newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {}, ...extra, phases: entry
    }))
    return folder
  })
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  if (atOnce !== null) fs.writeFileSync(path.join(path.dirname(registry), 'settings.json'), JSON.stringify({ claudeAtOnce: atOnce }))
  fs.writeFileSync(registry, JSON.stringify(folders.map((folder, n) => ({ id: idOf(n), folder, title: `Test ${n}`, createdAt: '2026-12-22T09:00:00.000Z' }))))
  for (const name of ['claude', 'agy']) {
    const cli = await app.resolveCli(name)
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(bin))), `the ${name} found is not the test's fake`)
  }
  const sent = []
  before_({ dir, folders })
  app.startLongformRunner(() => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, value) => sent.push({ channel, value }) } }))
  const events = () => { try { return fs.readFileSync(path.join(bin, 'runs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) } catch { return [] } }
  return {
    app, events, sent, folders, dir, bin,
    started: () => events().filter((event) => event.what === 'start').map((event) => `${event.video} ${event.task}`),
    running: () => app.runnerSnapshot().running.map((run) => `${run.videoId.slice(-1)} ${run.phaseId}`),
    waits: () => Object.fromEntries(app.runnerSnapshot().queued.map((entry) => [`${entry.videoId.slice(-1)} ${entry.phaseId}`, entry.waits])),
    release: (n, how = 'done') => fs.writeFileSync(path.join(bin, `release-video${n}`), how),
    project: (n) => JSON.parse(fs.readFileSync(path.join(folders[n], 'project.json'), 'utf8')),
    status: (n, phase) => app.getVideo(idOf(n)).phases.find((entry) => entry.id === phase)?.status,
    cleanup: async () => {
      phases.forEach((_, n) => fs.writeFileSync(path.join(bin, `release-video${n}`), 'done'))
      app.stopLongformForQuit()
      await until('every run to end', () => app.runnerSnapshot().running.length === 0).catch(() => {})
      phases.forEach((_, n) => app.forgetVideo(idOf(n)))
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      cleanup()
    }
  }
}

async function until(what, check, timeout = 20000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
/** Long enough for a phase that wrongly starts to show. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 700))

test('two videos each run a Claude phase at once, a third waits and says why, and each keeps its own result', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD])
  try {
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'storyboard')
    await until('two runs', () => t.started().length === 2)
    await settle()
    assert.deepEqual(t.started().sort(), ['video0 storyboard', 'video1 storyboard'])
    assert.deepEqual(t.running(), ['0 storyboard', '1 storyboard'])
    assert.match(t.waits()['2 storyboard'], /two Claude phases/i)
    // Their temporary files are apart.
    assert.equal(new Set(t.events().map((event) => event.temp)).size, 2)
    // The second one ends: the third takes its place, and the first is left alone.
    t.release(1)
    await until('the third run', () => t.started().length === 3)
    assert.equal(t.status(1, 'storyboard'), 'done')
    assert.deepEqual(t.running(), ['0 storyboard', '2 storyboard'])
    t.release(0)
    t.release(2)
    await until('all to finish', () => [0, 1, 2].every((n) => t.status(n, 'storyboard') === 'done'))
    for (const n of [0, 1, 2]) {
      const project = t.project(n)
      assert.equal(project.phases.storyboard.tokens, 100 + n)
      assert.deepEqual(project.tasks.storyboard.claudeSessions, [sessionOf(n)])
    }
  } finally { await t.cleanup() }
})

test('one video never runs two Claude phases at once, and another video goes past the one that waits', async () => {
  const t = await videos([READY_FOR_CHAPTERS, READY_FOR_STORYBOARD])
  try {
    t.app.startPhase(idOf(0), 'sound')
    t.app.startPhase(idOf(0), 'ch00')
    t.app.startPhase(idOf(1), 'storyboard')
    await until('two runs', () => t.started().length === 2)
    await settle()
    assert.deepEqual(t.running(), ['0 sound', '1 storyboard'])
    assert.match(t.waits()['0 ch00'], /this video/i)
    t.release(0)
    await until('the chapter', () => t.started().includes('video0 animate'))
    assert.equal(t.status(0, 'sound'), 'done')
  } finally { await t.cleanup() }
})

test('two videos are animated at once, a third waits and says why, and other steps go on meanwhile', async () => {
  const t = await videos([READY_FOR_CHAPTERS, READY_FOR_CHAPTERS, READY_FOR_CHAPTERS, READY_FOR_STORYBOARD], {}, 5)
  try {
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'ch00')
    t.app.startPhase(idOf(2), 'sound')
    t.app.startPhase(idOf(3), 'storyboard')
    await until('four runs', () => t.started().length === 4)
    await settle()
    assert.deepEqual(t.running().sort(), ['0 ch00', '1 ch00', '2 sound', '3 storyboard'])
    // Its own sound is over: the third chapter still waits for one of the two.
    t.release(2)
    await until('sound to finish', () => t.status(2, 'sound') === 'done')
    await settle()
    assert.match(t.waits()['2 ch00'], /two is the most/i)
    fs.rmSync(path.join(t.bin, 'release-video2'))
    // Stopping one lets it start; the other is left alone.
    await t.app.stopPhase(idOf(0), 'ch00')
    await until('the third chapter', () => t.running().includes('2 ch00'))
    assert.ok(t.running().includes('1 ch00'))
  } finally { await t.cleanup() }
})

test('putting a final video together counts as one of the two', async () => {
  const review = { ...READY_FOR_CHAPTERS, sound: DONE, ch00: { ...DONE, rendered: true }, ch01: { ...DONE, rendered: true } }
  const t = await videos([review, READY_FOR_CHAPTERS, READY_FOR_CHAPTERS, review], {}, 5)
  try {
    t.app.startPhase(idOf(0), 'review')
    t.app.startPhase(idOf(1), 'ch00')
    t.app.startPhase(idOf(2), 'ch00')
    t.app.startPhase(idOf(3), 'review')
    await until('two runs', () => t.started().length === 2)
    await settle()
    assert.deepEqual(t.running(), ['0 review', '1 ch00'])
    for (const waiting of ['2 ch00', '3 review']) assert.match(t.waits()[waiting], /two is the most/i)
  } finally { await t.cleanup() }
})

test('five videos run at once unless the person chose fewer; a new number stops nothing and starts what may start', async () => {
  const t = await videos(Array.from({ length: 7 }, () => READY_FOR_STORYBOARD), {}, null)
  try {
    for (let n = 0; n < 7; n++) t.app.startPhase(idOf(n), 'storyboard')
    await until('five runs', () => t.started().length === 5)
    await settle()
    assert.equal(t.running().length, 5)
    assert.match(t.waits()['5 storyboard'], /five Claude phases/)
    t.app.updateLongformSettings({ claudeAtOnce: 3 })
    t.app.applyRunLimits()
    assert.equal(t.running().length, 5, 'none is stopped')
    assert.match(t.waits()['5 storyboard'], /five Claude phases are running now, and your setting is three/)
    t.release(0)
    t.release(1)
    await until('two to finish', () => t.status(0, 'storyboard') === 'done' && t.status(1, 'storyboard') === 'done')
    await settle()
    assert.equal(t.running().length, 3, 'nothing new starts while three run')
    t.app.updateLongformSettings({ claudeAtOnce: 4 })
    t.app.applyRunLimits()
    await until('the sixth', () => t.running().includes('5 storyboard'))
    assert.deepEqual(Object.keys(t.waits()), ['6 storyboard'])
    for (const wrong of [0, 6, 2.5, '3', null]) assert.throws(() => t.app.updateLongformSettings({ claudeAtOnce: wrong }), /from 1 to 5/)
    assert.equal(t.app.longformSettingsView().claudeAtOnce, 4)
  } finally { await t.cleanup() }
})

test('Images runs on Claude too, so it counts toward the number', async () => {
  const t = await videos([{ ...READY_FOR_STORYBOARD, storyboard: DONE }, READY_FOR_STORYBOARD], {}, 1)
  try {
    t.app.startPhase(idOf(0), 'images')
    t.app.startPhase(idOf(1), 'storyboard')
    await until('images', () => t.started().length === 1)
    await settle()
    assert.deepEqual(t.running(), ['0 images'])
    assert.match(t.waits()['1 storyboard'], /the Claude phase running now/)
    t.release(0)
    await until('the storyboard', () => t.running().includes('1 storyboard'))
  } finally { await t.cleanup() }
})

test('two new styles are made one after the other: they may be the same folder', async () => {
  const t = await videos([{ research: DONE }, { research: DONE }], { newStyle: true, style: 'fresh' })
  try {
    t.app.startPhase(idOf(0), 'style')
    t.app.startPhase(idOf(1), 'style')
    await until('the first', () => t.started().length === 1)
    await settle()
    assert.deepEqual(t.running(), ['0 style'])
    assert.match(t.waits()['1 style'], /style/i)
  } finally { await t.cleanup() }
})

test('two videos’ Sound phases run one after the other: both may add to the sound library’s lists', async () => {
  const t = await videos([READY_FOR_CHAPTERS, READY_FOR_CHAPTERS])
  try {
    t.app.startPhase(idOf(0), 'sound')
    t.app.startPhase(idOf(1), 'sound')
    await until('the first', () => t.started().length === 1)
    await settle()
    assert.deepEqual(t.running(), ['0 sound'])
    assert.match(t.waits()['1 sound'], /sound library/i)
    t.release(0)
    await until('the second', () => t.started().includes('video1 sound'))
  } finally { await t.cleanup() }
})

test('a third video’s phase is held after the plan’s limit, not used up on it, until the person continues', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD])
  try {
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'storyboard')
    await until('two runs', () => t.started().length === 2)
    t.release(0, 'limit')
    t.release(1, 'limit')
    await until('both pauses', () => t.status(0, 'storyboard') === 'paused' && t.status(1, 'storyboard') === 'paused')
    await settle()
    assert.equal(t.started().length, 2, 'the third would only have hit the limit too')
    assert.equal(t.status(2, 'storyboard'), 'queued')
    assert.match(t.waits()['2 storyboard'], /Claude plan.*limit/i)
    // Each kept its own session.
    assert.deepEqual([0, 1].map((n) => t.project(n).phases.storyboard.session), [sessionOf(0), sessionOf(1)])
    for (const n of [0, 1, 2]) t.release(n)
    await t.app.continuePhase(idOf(0), 'storyboard')
    await until('the third too', () => t.status(0, 'storyboard') === 'done' && t.status(2, 'storyboard') === 'done')
  } finally { await t.cleanup() }
})

test('a limit is known by its words or by Claude Code’s own event, held until its reset, and can be tried sooner', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD], {}, 1)
  try {
    for (const text of ['You’ve hit your limit · resets 3pm', "You've hit your weekly limit", "You've hit your Opus limit", 'You\'ve hit your monthly spend limit · x', '5-hour session limit reached']) {
      assert.match(text, t.app.CLAUDE_LIMIT)
      assert.match(t.app.describeCliFailure('claude', text, 1), /usage limit/)
    }
    assert.doesNotMatch('You’ve hit your stride. There is no limit', t.app.CLAUDE_LIMIT)
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'storyboard')
    await until('one run', () => t.started().length === 1)
    const reset = Math.floor(Date.now() / 1000) + 2 * 3600
    t.release(0, `limit@${reset}`)
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    await settle()
    assert.equal(t.started().length, 1)
    const clock = new Date(reset * 1000 + 30_000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    assert.ok(t.waits()['2 storyboard'].includes(clock), t.waits()['2 storyboard'])
    assert.deepEqual(t.app.runnerSnapshot().queued.map((entry) => entry.planHeld), [true, true])
    // The later one is asked to try: it goes first, and the other waits for its answer.
    t.app.tryPlanNow(idOf(2), 'storyboard')
    assert.deepEqual(t.running(), ['2 storyboard'])
    assert.deepEqual(t.app.runnerSnapshot().queued.map((entry) => entry.planHeld), [false])
    t.release(2)
    await until('the other', () => t.started().includes('video1 storyboard'))
  } finally { await t.cleanup() }
})

test('a fact-check that runs on agy neither ends the hold after a limit nor waits for it', async () => {
  const runner = ({ dir }) => fs.writeFileSync(path.join(dir, 'userData', 'longform', 'runner.json'), JSON.stringify({ running: [], queue: [], planHold: Date.now() + 40 * 60 * 1000 }))
  const models = { script: { provider: 'claude', model: 'opus', effort: 'high' }, factcheck: { provider: 'antigravity', model: 'gemini-test', effort: 'high' } }
  const t = await videos([{ research: DONE, script: { status: 'interrupted', task: 'factcheck', rounds: 2, startedAt: '2026-12-22T10:00:00.000Z' } }, READY_FOR_STORYBOARD], { models, runMode: 'phases' }, 5, runner)
  try {
    await t.app.setRunMode(idOf(1), 'one-go')
    assert.equal(t.app.runnerSnapshot().queued[0].planHeld, true)
    await t.app.continuePhase(idOf(0), 'script')
    assert.ok(t.running().includes('0 script'), 'it starts beside the hold')
    await settle()
    assert.equal(t.app.runnerSnapshot().queued.find((entry) => entry.videoId === idOf(1)).planHeld, true, 'the hold stands')
    assert.ok(!t.started().includes('video1 storyboard'))
  } finally { await t.cleanup() }
})

test('a chapter redone while its pictures are being made again waits for the new ones', async () => {
  const pictures = ({ folders }) => {
    const write = (name, value) => { fs.mkdirSync(path.dirname(path.join(folders[0], name)), { recursive: true }); fs.writeFileSync(path.join(folders[0], name), JSON.stringify(value)) }
    write('storyboard/storyboard.json', { chapters: [{ id: 'ch00', shots: [{ id: 'ch00-s01' }] }] })
    write('storyboard/assets.json', [{ id: 'sun', usedIn: ['ch00-s01'] }])
    write('assets/manifest.json', { sun: { status: 'done' } })
  }
  const done = { status: 'done', startedAt: '2026-12-22T10:00:00.000Z' }
  const t = await videos([{ ...READY_FOR_CHAPTERS, images: done, ch00: done }], {}, 5, pictures)
  try {
    t.app.startPhase(idOf(0), 'images')
    await until('Images to run', () => t.started().includes('video0 images'))
    t.app.startPhase(idOf(0), 'ch00')
    assert.match(t.waits()['0 ch00'] ?? '', /Waits for Images to finish/)
    await settle()
    assert.deepEqual(t.running(), ['0 images'])
    t.release(0)
    await until('the chapter', () => t.started().includes('video0 animate'))
    assert.equal(t.project(0).phases.images.remaking, undefined)
  } finally { await t.cleanup() }
})

test('a chapter that has to be made alone isn’t passed for ever', async () => {
  const t = await videos(Array.from({ length: 5 }, () => READY_FOR_CHAPTERS), {}, 5)
  try {
    const old = path.join(t.folders[1], 'video', 'ch00')
    fs.mkdirSync(old, { recursive: true })
    fs.writeFileSync(path.join(old, 'index.html'), '<!doctype html>')
    fs.writeFileSync(path.join(old, 'package.json'), JSON.stringify({ scripts: { render: 'npx --yes hyperframes@0.8.163 render' } }))
    for (const n of [0, 1, 2, 3, 4]) t.app.startPhase(idOf(n), 'ch00')
    assert.deepEqual(t.running(), ['0 ch00', '2 ch00'])
    await t.app.stopPhase(idOf(0), 'ch00')
    await until('a second one past it', () => t.running().join() === '2 ch00,3 ch00')
    await t.app.stopPhase(idOf(2), 'ch00')
    await until('one place free', () => t.running().join() === '3 ch00')
    await settle()
    assert.deepEqual(t.running(), ['3 ch00'], 'the free place is kept')
    assert.match(t.waits()['4 ch00'], /made alone has waited longest/)
    await t.app.stopPhase(idOf(3), 'ch00')
    await until('the old one', () => t.running().join() === '1 ch00')
    await t.app.stopPhase(idOf(1), 'ch00')
    await until('the last', () => t.running().join() === '4 ch00')
  } finally { await t.cleanup() }
})

test('closed between two steps, a video in Run in one go goes on by itself, and another says what was cut short', async () => {
  const begun = { status: 'done', startedAt: '2026-12-22T10:00:00.000Z' }
  const runner = ({ dir, folders }) => {
    fs.writeFileSync(path.join(dir, 'userData', 'longform', 'runner.json'), JSON.stringify({ queue: [], running: [1, 2].map((n) => ({ videoId: idOf(n), phaseId: 'storyboard', task: null, slot: 'claude', startedAt: '2026-12-23T09:00:00.000Z' })) }))
    const file = path.join(folders[1], 'project.json')
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), runMode: 'phases' }))
  }
  const phases = { research: begun, script: DONE, storyboard: { status: 'pending' } }
  const t = await videos([phases, phases, phases, READY_FOR_STORYBOARD], { runMode: 'one-go' }, 5, runner)
  try {
    await until('both one-go videos', () => t.running().join() === '0 storyboard,2 storyboard')
    await until('the third', () => t.status(1, 'storyboard') === 'interrupted')
    await settle()
    // Nothing of the last one ever ran, so nothing starts it by itself.
    assert.deepEqual(t.running(), ['0 storyboard', '2 storyboard'])
  } finally { await t.cleanup() }
})

test('the hold after a limit ends when Images, which also runs on Claude, is continued', async () => {
  const t = await videos([{ ...READY_FOR_STORYBOARD, storyboard: DONE }, READY_FOR_STORYBOARD])
  try {
    t.release(0, 'limit')
    t.app.startPhase(idOf(0), 'images')
    await until('the pause', () => t.status(0, 'images') === 'paused')
    fs.rmSync(path.join(t.bin, 'release-video0'))
    fs.writeFileSync(path.join(t.bin, 'answer'), '')
    // Queued by a chain or a timer, not by hand: a run in one go.
    await t.app.setRunMode(idOf(1), 'one-go')
    await until('the held phase', () => t.waits()['1 storyboard'] !== undefined)
    assert.match(t.waits()['1 storyboard'], /Claude plan.*limit/i)
    await t.app.continuePhase(idOf(0), 'images')
    await until('the storyboard', () => t.started().includes('video1 storyboard'))
  } finally { await t.cleanup() }
})

test('after a limit one phase tries the plan first; the others follow once Claude answers', async () => {
  const real = global.setTimeout
  global.setTimeout = (run, ms, ...rest) => real(run, ms === 60 * 60 * 1000 ? 900 : ms, ...rest)
  const t = await videos(Array.from({ length: 5 }, () => READY_FOR_STORYBOARD), {}, 3)
  try {
    t.release(0, 'limit')
    t.app.startPhase(idOf(0), 'storyboard')
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    // Queued while the plan is held: none is started by hand, or that one would try at once.
    for (const n of [1, 2, 3]) await t.app.setRunMode(idOf(n), 'one-go')
    assert.match(t.waits()['1 storyboard'], /usage limit/)
    await until('the first try', () => t.started().length === 2)
    await settle()
    assert.deepEqual(t.running(), ['1 storyboard'], 'only one, though three may run')
    assert.match(t.waits()['2 storyboard'], /trying your Claude plan first/)
    // The limit still stands: this one goes back in the queue by itself, and no other was used up.
    t.release(1, 'limit')
    await until('it to wait again', () => t.waits()['1 storyboard'] !== undefined)
    assert.match(t.waits()['1 storyboard'], /usage limit/)
    assert.equal(t.project(1).phases.storyboard.status, 'paused')
    fs.rmSync(path.join(t.bin, 'release-video1'))
    // The person continues one: that one goes first, before those queued earlier. Claude answers now.
    fs.rmSync(path.join(t.bin, 'release-video0'))
    const before = t.started().length
    t.app.stopLongformForQuit === undefined || await t.app.continuePhase(idOf(0), 'storyboard')
    await until('the one continued', () => t.started().length > before)
    assert.equal(t.started()[before], 'video0 storyboard')
    fs.writeFileSync(path.join(t.bin, 'answer'), '')
    t.release(0)
    await until('three at once', () => t.running().length === 3 && !t.running().includes('0 storyboard'))
    assert.deepEqual(t.waits(), {})
  } finally {
    global.setTimeout = real
    await t.cleanup()
  }
})

test('a phase set to agy, and a Continue that only scans, take no place on Claude', async () => {
  const models = { storyboard: { provider: 'antigravity', model: 'gemini-test', effort: 'medium' } }
  const scanned = { ...READY_FOR_CHAPTERS, ch00: { status: 'blocked', rendered: true, reason: 'x' } }
  const t = await videos([READY_FOR_STORYBOARD, scanned, READY_FOR_CHAPTERS], { models }, 1)
  try {
    t.app.startPhase(idOf(2), 'sound')
    await until('sound', () => t.running().includes('2 sound'))
    t.app.startPhase(idOf(0), 'storyboard')
    assert.ok(t.running().includes('0 storyboard'), 'the agy storyboard starts beside it')
    const log = t.sent.length
    await t.app.continuePhase(idOf(1), 'ch00')
    await until('the scan to end', () => t.sent.slice(log).some(({ value }) => value.running?.some((run) => run.videoId === idOf(1) && run.phaseId === 'ch00')))
  } finally { await t.cleanup() }
})

test('a chapter whose HyperFrames can’t take turns is never made beside another video', async () => {
  const t = await videos([READY_FOR_CHAPTERS, READY_FOR_CHAPTERS, READY_FOR_CHAPTERS], {}, 5)
  try {
    const old = path.join(t.folders[1], 'video', 'ch00')
    fs.mkdirSync(old, { recursive: true })
    fs.writeFileSync(path.join(old, 'index.html'), '<!doctype html>')
    fs.writeFileSync(path.join(old, 'package.json'), JSON.stringify({ scripts: { render: 'npx --yes hyperframes@0.8.163 render' } }))
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'ch00')
    await until('two', () => t.running().length === 2)
    assert.deepEqual(t.running(), ['0 ch00', '2 ch00'])
    await t.app.stopPhase(idOf(0), 'ch00')
    await settle()
    assert.match(t.waits()['1 ch00'], /older HyperFrames/)
    await t.app.stopPhase(idOf(2), 'ch00')
    await until('the old one alone', () => t.running().includes('1 ch00'))
    t.app.startPhase(idOf(0), 'ch00')
    assert.match(t.waits()['0 ch00'], /older HyperFrames/)
  } finally { await t.cleanup() }
})

test('a chapter asked for while an earlier step is about to be made again waits for it, and says which', async () => {
  const t = await videos([{ ...READY_FOR_CHAPTERS, sound: DONE }, READY_FOR_CHAPTERS], {}, 5)
  try {
    // Images has only just been started: project.json still says it is done.
    t.app.startPhase(idOf(0), 'images')
    t.app.startPhase(idOf(0), 'ch00')
    assert.ok(!t.running().includes('0 ch00'))
    assert.match(t.waits()['0 ch00'] ?? '', /Waits for Images to finish/)
    // Voice waits for the voice lab.
    t.app.setVoiceLabBusy(true)
    t.app.startPhase(idOf(1), 'voice')
    t.app.startPhase(idOf(1), 'ch00')
    assert.match(t.waits()['1 ch00'] ?? '', /Waits for .*Voice.* to finish/)
    // Without the redo there is nothing to wait for.
    await t.app.stopPhase(idOf(1), 'voice')
    await until('the chapter', () => t.running().includes('1 ch00'))
  } finally {
    t.app.setVoiceLabBusy(false)
    await t.cleanup()
  }
})

test('the hold after a limit is kept over a restart, and then one phase tries first', async () => {
  const real = global.setTimeout
  global.setTimeout = (run, ms, ...rest) => real(run, ms > 30 * 60 * 1000 && ms <= 60 * 60 * 1000 ? 900 : ms, ...rest)
  const saved = (planHold) => ({ dir }) => fs.writeFileSync(path.join(dir, 'userData', 'longform', 'runner.json'), JSON.stringify({
    running: [], planHold, queue: [0, 1, 2].map((n) => ({ videoId: idOf(n), phaseId: 'storyboard', slot: 'claude', mode: 'start', by: 'chain', queuedAt: '2026-12-23T09:00:00.000Z' }))
  }))
  try {
    for (const until_ of [Date.now() + 50 * 60 * 1000, 5]) {
      const t = await videos(Array.from({ length: 3 }, () => READY_FOR_STORYBOARD), { runMode: 'one-go' }, 5, saved(until_))
      try {
        if (until_ > 5) {
          assert.deepEqual(t.running(), [])
          assert.match(t.waits()['0 storyboard'], /usage limit/)
        }
        await until('the first try', () => t.running().length === 1)
        await settle()
        assert.deepEqual(t.running(), ['0 storyboard'])
        assert.match(t.waits()['1 storyboard'], /trying your Claude plan first/)
        const file = JSON.parse(fs.readFileSync(path.join(t.dir, 'userData', 'longform', 'runner.json'), 'utf8'))
        assert.ok(file.planHold > 0, 'a quit during the try keeps it careful too')
      } finally { await t.cleanup() }
    }
  } finally { global.setTimeout = real }
})

test('after a limit, a phase the person stopped or a video that stops after each phase isn’t queued again', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD], {}, 5)
  try {
    await t.app.setRunMode(idOf(0), 'one-go')
    await t.app.setRunMode(idOf(1), 'one-go')
    await until('both', () => t.started().length === 2)
    // Stop after this phase, chosen while it runs.
    await t.app.setRunMode(idOf(1), 'phases')
    t.release(1, 'limit')
    await until('the pause', () => t.status(1, 'storyboard') === 'paused')
    await settle()
    assert.equal(t.waits()['1 storyboard'], undefined)
    // Stop, clicked at the moment the limit's pause is being saved.
    const { rename } = fs.promises
    let stopping = null
    fs.promises.rename = (from, to) => {
      if (!stopping && /video0.project\.json$/.test(to) && /"status": *"paused"/.test(fs.readFileSync(from, 'utf8'))) stopping = t.app.stopPhase(idOf(0), 'storyboard')
      return rename(from, to)
    }
    try {
      t.release(0, 'limit')
      await until('its end', () => !t.running().includes('0 storyboard'))
      assert.ok(stopping, 'the stop came while the pause was saved')
      await stopping
    } finally { fs.promises.rename = rename }
    await settle()
    assert.equal(t.waits()['0 storyboard'], undefined)
  } finally { await t.cleanup() }
})

test('the starter set of music waits for a Sound phase, which writes the library’s lists itself', async () => {
  const t = await videos([READY_FOR_CHAPTERS], {}, 5)
  try {
    t.app.setFreesoundKey('PretendKey1234567890')
    t.app.startPhase(idOf(0), 'sound')
    await until('sound', () => t.running().includes('0 sound'))
    await assert.rejects(t.app.addStarterMusic(), /Sound phase is running/)
  } finally { await t.cleanup() }
})

test('the phase the person continued stays first when the one that was trying ends without an answer', async () => {
  const t = await videos(Array.from({ length: 4 }, () => READY_FOR_STORYBOARD), {}, 5)
  try {
    t.release(0, 'limit')
    t.app.startPhase(idOf(0), 'storyboard')
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    await t.app.setRunMode(idOf(1), 'one-go')
    t.app.startPhase(idOf(2), 'storyboard')
    await until('its try', () => t.running().includes('2 storyboard'))
    t.app.startPhase(idOf(3), 'storyboard')
    await settle()
    assert.deepEqual(t.running(), ['2 storyboard'])
    await t.app.stopPhase(idOf(2), 'storyboard')
    await until('the next try', () => t.running().length === 1 && !t.running().includes('2 storyboard'))
    assert.deepEqual(t.running(), ['3 storyboard'], 'not the one queued earlier')
  } finally { await t.cleanup() }
})

test('a scan of a finished render, and review changes on an older HyperFrames, hold nothing back', async () => {
  const old = (folder) => {
    const chapter = path.join(folder, 'video', 'ch00')
    fs.mkdirSync(path.join(chapter, 'review'), { recursive: true })
    fs.writeFileSync(path.join(chapter, 'index.html'), '<!doctype html>')
    fs.writeFileSync(path.join(chapter, 'package.json'), JSON.stringify({ scripts: { render: 'npx --yes hyperframes@0.8.163 render' } }))
  }
  const scanned = { ...READY_FOR_CHAPTERS, ch00: { status: 'blocked', rendered: true, reason: 'x' } }
  const fixing = { ...READY_FOR_CHAPTERS, ch00: { status: 'interrupted', fixRun: true, task: 'animate', reason: 'x' } }
  const t = await videos([READY_FOR_CHAPTERS, fixing, scanned, READY_FOR_CHAPTERS], {}, 5, ({ folders }) => folders.slice(1, 3).forEach(old))
  try {
    t.app.startPhase(idOf(0), 'ch00')
    t.app.continuePhase(idOf(1), 'ch00')
    await until('both', () => t.running().length === 2)
    // Two are being made: the scan starts all the same, and a third video still waits.
    const sent = t.sent.length
    t.app.continuePhase(idOf(2), 'ch00')
    assert.ok(t.sent.slice(sent).some(({ value }) => value.running?.some((run) => run.videoId === idOf(2))), 'the scan starts at once')
    t.app.startPhase(idOf(3), 'ch00')
    assert.match(t.waits()['3 ch00'], /two is the most at once/)
  } finally { await t.cleanup() }
})

test('a step whose work was finished before it was cut short is done on Continue, never on an older log or a new start', async () => {
  const cutShort = (startedAt) => ({ ...READY_FOR_STORYBOARD, storyboard: { status: 'interrupted', task: 'storyboard', session: sessionOf(0), startedAt } })
  const minute = 60 * 1000, began = new Date(Date.now() - 30 * minute).toISOString()
  const t = await videos([cutShort(began), cutShort(began), cutShort(began)], {}, 5, ({ folders }) => folders.forEach((folder, n) => {
    fs.mkdirSync(path.join(folder, 'logs'), { recursive: true })
    const log = path.join(folder, 'logs', 'storyboard.json')
    fs.writeFileSync(log, JSON.stringify({ status: 'done' }))
    // The first two wrote it during this attempt; the third one's is from the attempt before.
    const at = new Date(Date.now() - (n === 2 ? 60 : 10) * minute)
    fs.utimesSync(log, at, at)
  }))
  try {
    for (const n of [0, 1, 2]) fs.writeFileSync(path.join(t.bin, `release-video${n}`), 'nothing')
    t.app.continuePhase(idOf(0), 'storyboard')
    t.app.startPhase(idOf(1), 'storyboard') // Start over: the old log says nothing about it
    t.app.continuePhase(idOf(2), 'storyboard')
    const saved = (n) => JSON.parse(fs.readFileSync(path.join(t.folders[n], 'project.json'), 'utf8')).phases.storyboard
    await until('all three', () => t.running().length === 0 && [0, 1, 2].every((n) => ['done', 'blocked'].includes(saved(n).status)))
    assert.equal(saved(0).status, 'done', saved(0).reason)
    for (const n of [1, 2]) {
      assert.equal(saved(n).status, 'blocked')
      assert.match(saved(n).reason, /without writing its log/)
    }
  } finally { await t.cleanup() }
})

test('Images starts no Claude when the storyboard asks for none, and does when it asks for one or can’t be read', async () => {
  const ready = { ...READY_FOR_STORYBOARD, storyboard: DONE, voice: DONE }
  const lists = ['[]', JSON.stringify([{ id: 'bg', kind: 'background' }]), '[']
  const t = await videos([ready, ready, ready], {}, 5, ({ folders }) => folders.forEach((folder, n) => {
    fs.mkdirSync(path.join(folder, 'storyboard'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'storyboard', 'assets.json'), lists[n])
  }))
  try {
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'images')
    const saved = (n) => JSON.parse(fs.readFileSync(path.join(t.folders[n], 'project.json'), 'utf8')).phases.images
    await until('the empty one', () => saved(0)?.status === 'done')
    assert.equal(saved(0).tokens ?? null, null)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.folders[0], 'assets', 'manifest.json'), 'utf8')), {})
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.folders[0], 'logs', 'images.json'), 'utf8')).status, 'done')
    await until('Claude for the next', () => t.events().some(({ what }) => what === 'start'))
    assert.equal(t.events().some(({ video }) => video === 'video0'), false)
    // Images take turns: one of the two has Claude or was sent back by it, the other waits.
    for (const n of [1, 2]) assert.notEqual(saved(n)?.status, 'done', saved(n)?.reason)
  } finally { await t.cleanup() }
})

test('with “Go easy on this PC” one video is made at a time, and turning it off starts the next', async () => {
  const t = await videos([READY_FOR_CHAPTERS, READY_FOR_CHAPTERS], {}, 5, ({ dir }) => {
    fs.writeFileSync(path.join(dir, 'userData', 'longform', 'settings.json'), JSON.stringify({ claudeAtOnce: 5, easyOnPc: true }))
  })
  try {
    t.app.startPhase(idOf(0), 'ch00')
    t.app.startPhase(idOf(1), 'ch00')
    await until('the first', () => t.running().length === 1)
    assert.match(t.waits()['1 ch00'], /Go easy on this PC” that is one at a time/)
    t.app.updateLongformSettings({ easyOnPc: false })
    t.app.applyRunLimits()
    await until('both', () => t.running().length === 2)
  } finally { await t.cleanup() }
})

test('nothing of a video starts while its music changes, or while a change that was cut short is still half done', async () => {
  const t = await videos([{ ...READY_FOR_STORYBOARD, storyboard: { status: 'interrupted', task: 'storyboard' } }, READY_FOR_STORYBOARD], {}, 5)
  try {
    let done
    const change = t.app.whileVoiceChanges(`video:${idOf(0)}`, () => new Promise((resolve) => { done = resolve }))
    assert.throws(() => t.app.continuePhase(idOf(0), 'storyboard'), /being changed/)
    await assert.rejects(t.app.setRunMode(idOf(0), 'one-go'), /being changed/)
    done()
    await change
    // Cut short: the sound plan is the new one, the rest isn't. The video's queued phase waits, the others go on.
    const at = (...parts) => path.join(t.folders[1], ...parts)
    for (const folder of [['audio'], ['.work', 'music']]) fs.mkdirSync(at(...folder), { recursive: true })
    await t.app.setRunMode(idOf(1), 'phases')
    t.app.setVoiceLabBusy(false)
    fs.writeFileSync(at('audio', 'cues.json'), 'new')
    fs.writeFileSync(at('.work', 'music', 'swap.json'), JSON.stringify({ id: 'x', files: [{ path: path.join('audio', 'cues.json'), text: 'old', wrote: 'new' }], old: null }))
    assert.throws(() => t.app.startPhase(idOf(1), 'storyboard'), /stopped halfway/)
    await assert.rejects(t.app.setRunMode(idOf(1), 'one-go'), /stopped halfway/)
    await t.app.tidyVideoMusic()
    assert.equal(fs.readFileSync(at('audio', 'cues.json'), 'utf8'), 'old')
    t.app.startPhase(idOf(1), 'storyboard')
    await until('its start', () => t.running().includes('1 storyboard'))
  } finally { await t.cleanup() }
})

test('a phase left in the queue waits at start-up until a half-done music change is put back, then starts', async () => {
  const t = await videos([READY_FOR_STORYBOARD], {}, 5, ({ dir, folders }) => {
    for (const folder of ['audio', path.join('.work', 'music')]) fs.mkdirSync(path.join(folders[0], folder), { recursive: true })
    fs.writeFileSync(path.join(folders[0], 'audio', 'cues.json'), 'new')
    fs.writeFileSync(path.join(folders[0], '.work', 'music', 'swap.json'), JSON.stringify({ id: 'x', files: [{ path: path.join('audio', 'cues.json'), text: 'old', wrote: 'new' }], old: null }))
    fs.writeFileSync(path.join(dir, 'userData', 'longform', 'runner.json'), JSON.stringify({ running: [], queue: [{ videoId: idOf(0), phaseId: 'storyboard', slot: 'claude', mode: 'start', by: 'user', queuedAt: '2026-12-23T09:00:00.000Z' }] }))
  })
  try {
    assert.deepEqual(t.running(), [])
    assert.match(t.waits()['0 storyboard'], /putting its files back/)
    await t.app.tidyVideoMusic()
    assert.equal(fs.readFileSync(path.join(t.folders[0], 'audio', 'cues.json'), 'utf8'), 'old')
    await until('its start', () => t.running().includes('0 storyboard'))
  } finally { await t.cleanup() }
})

test('a try that runs for minutes without an answer BridgeClip can read lets the others start', async () => {
  const real = global.setTimeout
  global.setTimeout = (run, ms, ...rest) => real(run, ms === 60 * 60 * 1000 ? 600 : ms === 3 * 60 * 1000 ? 900 : ms, ...rest)
  const t = await videos(Array.from({ length: 4 }, () => READY_FOR_STORYBOARD), {}, 3)
  try {
    t.release(0, 'limit')
    t.app.startPhase(idOf(0), 'storyboard')
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    for (const n of [1, 2, 3]) await t.app.setRunMode(idOf(n), 'one-go')
    await until('the first try', () => t.running().length === 1)
    await until('the rest', () => t.running().length === 3)
  } finally {
    global.setTimeout = real
    await t.cleanup()
  }
})

test('the hold after a limit ends by itself after an hour', async () => {
  const real = global.setTimeout
  global.setTimeout = (run, ms, ...rest) => real(run, ms === 60 * 60 * 1000 ? 1500 : ms, ...rest)
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD])
  try {
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'storyboard')
    await until('two runs', () => t.started().length === 2)
    t.release(0, 'limit')
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    assert.equal(t.started().length, 2)
    await until('the third to be tried', () => t.started().includes('video2 storyboard'))
  } finally {
    global.setTimeout = real
    await t.cleanup()
  }
})

test('agy, Images and Voice still take one video at a time, and each says so', async () => {
  const models = { research: { provider: 'antigravity', model: 'gemini-test', effort: 'medium' } }
  const ready = { ...READY_FOR_STORYBOARD, storyboard: DONE }
  const t = await videos([{}, {}, ready, ready], { models })
  try {
    for (const [first, second, phase, slot] of [[0, 1, 'research', /agy/], [2, 3, 'images', /images/], [2, 3, 'voice', /voice/]]) {
      t.app.startPhase(idOf(first), phase)
      t.app.startPhase(idOf(second), phase)
      assert.ok(t.running().includes(`${first} ${phase}`), phase)
      assert.ok(!t.running().includes(`${second} ${phase}`), phase)
      assert.match(t.waits()[`${second} ${phase}`], slot)
    }
  } finally { await t.cleanup() }
})

test('the page hears at once when the voice lab starts and ends while a Voice phase waits', async () => {
  const t = await videos([{ ...READY_FOR_STORYBOARD }])
  try {
    t.app.setVoiceLabBusy(true)
    t.app.startPhase(idOf(0), 'voice')
    assert.match(t.waits()['0 voice'], /Styles/)
    await t.app.stopPhase(idOf(0), 'voice')
    t.app.setVoiceLabBusy(false)
    t.sent.length = 0
    t.app.setVoiceLabBusy(true)
    assert.ok(t.sent.some((message) => message.channel === 'longform:runner'))
  } finally {
    t.app.setVoiceLabBusy(false)
    await t.cleanup()
  }
})

test('a quick render is one of the two videos being made, and holds back only its own video’s phases', async () => {
  const drawn = { ...READY_FOR_CHAPTERS, ch00: { ...DONE, rendered: true } }
  const t = await videos([drawn, READY_FOR_STORYBOARD, READY_FOR_CHAPTERS, READY_FOR_CHAPTERS, drawn], {}, 5)
  try {
    for (const n of [0, 4]) {
      const chapter = path.join(t.folders[n], 'video', 'ch00')
      fs.mkdirSync(chapter, { recursive: true })
      fs.writeFileSync(path.join(chapter, 'index.html'), '<!doctype html>')
      fs.writeFileSync(path.join(chapter, 'package.json'), JSON.stringify({ scripts: { render: 'npx --yes hyperframes@0.10.60 render' } }))
    }
    fs.writeFileSync(path.join(t.bin, 'busy-video0'), '')
    const quick = t.app.quickRender(idOf(0), 'ch00').catch((error) => error)
    t.app.startPhase(idOf(0), 'sound')
    t.app.startPhase(idOf(1), 'storyboard')
    t.app.startPhase(idOf(2), 'ch00')
    t.app.startPhase(idOf(3), 'ch00')
    assert.deepEqual(t.running(), ['1 storyboard', '2 ch00'])
    assert.match(t.waits()['0 sound'], /quick render/)
    assert.match(t.waits()['3 ch00'], /two is the most/i)
    await assert.rejects(t.app.quickRender(idOf(0), 'ch01'), /quick render of this video|no HyperFrames project/)
    await assert.rejects(t.app.quickRender(idOf(4), 'ch00'), /Two videos are being animated/)
    // It says when another render on the computer has its turn, and when its own has begun.
    await until('its wait', () => t.app.chapterDraft(idOf(0), 'ch00').waiting)
    t.app.stopQuickRender(idOf(0), 'ch00')
    assert.match((await quick).message, /stopped/)
    await until('the others', () => t.running().includes('0 sound') && t.running().includes('3 ch00'))
    await t.app.stopPhase(idOf(2), 'ch00')
    await assert.rejects(t.app.quickRender(idOf(0), 'ch00'), /this video is running/)
  } finally { await t.cleanup() }
})

test('a quit with two runs going leaves both to continue, and the third still queued', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD])
  try {
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'storyboard')
    await until('two sessions saved', () => [0, 1].every((n) => t.project(n).phases.storyboard?.session))
    t.app.stopLongformForQuit()
    await until('both to end', () => t.app.runnerSnapshot().running.length === 0)
    for (const n of [0, 1]) {
      const phase = t.project(n).phases.storyboard
      assert.deepEqual([phase.status, phase.session], ['interrupted', sessionOf(n)])
    }
    const saved = JSON.parse(fs.readFileSync(path.join(t.dir, 'userData', 'longform', 'runner.json'), 'utf8'))
    assert.deepEqual(saved.queue.map((entry) => [entry.videoId, entry.phaseId]), [[idOf(2), 'storyboard']])
    assert.equal(t.started().length, 2)
  } finally { await t.cleanup() }
})

test('a chapter leaves its motion kit for later while another video’s Style phase for the same style runs or is unfinished', async () => {
  const kit = "window.KIT = (function () {\n  var K = {};\n\n  // ---- a door ----\n  K.door = function (mount) { return mount; };\n\n  return K;\n})();\n"
  const t = await videos([{ research: DONE, style: DONE }, { ...READY_FOR_CHAPTERS, style: DONE }], { style: 'warm', newStyle: true })
  try {
    const style = path.join(t.dir, 'storage', 'styles', 'warm')
    fs.mkdirSync(style, { recursive: true })
    fs.writeFileSync(path.join(style, 'style.json'), '{}')
    fs.mkdirSync(path.join(t.folders[1], 'style', 'kit'), { recursive: true })
    fs.writeFileSync(path.join(t.folders[1], 'style', 'kit', 'kit.js'), kit)
    const video = { id: idOf(1), folder: t.folders[1], title: 'Test 1', createdAt: '2026-12-22T09:00:00.000Z' }
    t.app.startPhase(idOf(0), 'style')
    await until('the style run', () => t.started().includes('video0 style'))
    await t.app.syncKitAfterChapter(video, 'ch00')
    assert.equal(fs.existsSync(path.join(style, 'kit', 'kit.js')), false, 'nothing lands in a style being made')
    // Stopped halfway, it is still half made.
    await t.app.stopPhase(idOf(0), 'style')
    await until('the stop', () => t.status(0, 'style') === 'interrupted')
    await t.app.syncKitAfterChapter(video, 'ch00')
    assert.equal(fs.existsSync(path.join(style, 'kit', 'kit.js')), false)
    t.release(0)
    await t.app.continuePhase(idOf(0), 'style')
    await until('the style to end', () => t.project(0).phases.style.status === 'done')
    await t.app.syncKitAfterChapter(video, 'ch00')
    assert.equal(fs.existsSync(path.join(style, 'kit', 'kit.js')), true, 'and it is copied afterwards')
  } finally { await t.cleanup() }
})

test('every run is told, and Claude Code is made, to leave the other video’s programs alone', async () => {
  const t = await videos([READY_FOR_STORYBOARD])
  try {
    const prompt = t.app.taskPrompt({ task: 'animate', videoFolder: t.folders[0], chapter: 'ch00' }, null)
    assert.match(prompt, /another video/i)
    assert.match(prompt, /process id/i)
    assert.match(prompt, /free port/i)
    assert.match(prompt, /hyperframes@/i)
    const args = t.app.claudeTaskArgs({ task: 'animate', prompt, model: 'opus', effort: 'high', storageFolder: t.dir, mcpConfig: 'x', resumeSession: null })
    // What earlier Animate runs really ran.
    for (const rule of ['Bash(taskkill //F //IM:*)', 'Bash(taskkill //F //T //IM:*)', 'Bash(taskkill //IM:*)', 'Bash(taskkill.exe /f /t /im:*)', 'Bash(taskkill //t //f //im:*)', 'Bash(taskkill /T /IM:*)', 'Bash(pkill:*)', 'Bash(killall:*)']) assert.ok(args.includes(rule), rule)
    assert.ok(args.indexOf('Bash(pkill:*)') < args.indexOf('--setting-sources'))
  } finally { await t.cleanup() }
})

test('a usage limit or a Stop on one video leaves the other one running', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD])
  try {
    t.app.startPhase(idOf(0), 'storyboard')
    t.app.startPhase(idOf(1), 'storyboard')
    await until('two runs', () => t.started().length === 2)
    t.release(0, 'limit')
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    assert.deepEqual(t.running(), ['1 storyboard'])
    // Starting one by hand is trying again.
    t.app.startPhase(idOf(2), 'storyboard')
    await until('the third', () => t.started().length === 3)
    await t.app.stopPhase(idOf(2), 'storyboard')
    await until('the stop', () => t.status(2, 'storyboard') === 'interrupted')
    assert.deepEqual(t.running(), ['1 storyboard'])
    t.release(1)
    await until('the finish', () => t.status(1, 'storyboard') === 'done')
  } finally { await t.cleanup() }
})

test('past the plan’s limit a step waits; with extra usage allowed it goes on and says so (BUG-248)', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD], {}, 1)
  try {
    const reset = Math.floor(Date.now() / 1000) + 3600
    fs.writeFileSync(path.join(t.bin, 'extra-video0'), String(reset))
    for (const n of [0, 1]) t.app.startPhase(idOf(n), 'storyboard')
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    const paused = t.app.getVideo(idOf(0)).phases.find((phase) => phase.id === 'storyboard')
    assert.match(paused.reason, /paid extra usage, which is off/)
    assert.equal(t.project(0).phases.storyboard.session, sessionOf(0), 'Continue goes on in the same session')
    assert.ok(!t.events().some((event) => event.what === 'end'), 'BridgeClip ended it')
    // The others wait for the reset, as after any limit.
    await settle()
    assert.deepEqual(t.started(), ['video0 storyboard'])
    assert.deepEqual(t.app.runnerSnapshot().queued.map((entry) => entry.planHeld), [true])

    assert.throws(() => t.app.updateLongformSettings({ extraUsage: 'yes' }), /Invalid setting/)
    assert.equal(t.app.updateLongformSettings({ extraUsage: true }).extraUsage, true)
    t.app.applyRunLimits() // as the page's save does
    await until('the one that waited', () => t.started().includes('video1 storyboard'))
    t.release(1)
    await until('its end', () => ['done', 'waiting-approval'].includes(t.status(1, 'storyboard')))
    t.app.continuePhase(idOf(0), 'storyboard')
    await until('it to go on', () => t.app.runnerSnapshot().running.some((run) => run.videoId === idOf(0) && run.extraUsage))
    assert.equal(t.started().filter((run) => run === 'video0 storyboard').length, 2)
    // Switched off while it pays: it stops there and waits, as if it had never been allowed.
    t.app.updateLongformSettings({ extraUsage: false })
    t.app.applyRunLimits()
    await until('the stop', () => t.status(0, 'storyboard') === 'paused')
    assert.match(t.app.getVideo(idOf(0)).phases.find((phase) => phase.id === 'storyboard').reason, /paid extra usage, which is off/)
    t.app.updateLongformSettings({ extraUsage: true })
    t.app.applyRunLimits()
    t.app.continuePhase(idOf(0), 'storyboard')
    await until('it to go on again', () => t.app.runnerSnapshot().running.some((run) => run.videoId === idOf(0) && run.extraUsage))
    t.release(0)
    await until('the end', () => ['done', 'waiting-approval'].includes(t.status(0, 'storyboard')))
  } finally { await t.cleanup() }
})

test('a step whose closing words the plan refused is done, and the others wait for the reset (BUG-269)', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD], {}, 1)
  try {
    const reset = Math.floor(Date.now() / 1000) + 3600
    // A finished log from an earlier run, rewritten by nobody, is not this run's.
    fs.mkdirSync(path.join(t.folders[1], 'logs'), { recursive: true })
    for (const n of [0, 1, 2]) t.app.startPhase(idOf(n), 'storyboard')
    await until('one run', () => t.started().length === 1)
    t.release(0, `limit-done@${reset}`)
    await until('the first to be done', () => ['done', 'waiting-approval'].includes(t.status(0, 'storyboard')))
    await settle()
    assert.equal(t.started().length, 1, 'the others wait')
    assert.deepEqual(t.app.runnerSnapshot().queued.map((entry) => entry.planHeld), [true, true])

    fs.writeFileSync(path.join(t.folders[1], 'logs', 'storyboard.json'), JSON.stringify({ status: 'done' }))
    t.app.tryPlanNow(idOf(1), 'storyboard')
    await until('the second run', () => t.started().includes('video1 storyboard'))
    t.release(1, `limit@${reset}`)
    await until('the pause', () => t.status(1, 'storyboard') === 'paused')
  } finally { await t.cleanup() }
})

test('a step ends although a program it left behind holds its output open (BUG-268)', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD])
  try {
    for (const n of [0, 1]) {
      fs.writeFileSync(path.join(t.bin, `left-video${n}`), '')
      t.app.startPhase(idOf(n), 'storyboard')
    }
    await until('both runs', () => t.started().length === 2)
    const began = Date.now()
    t.release(0)
    t.app.stopPhase(idOf(1), 'storyboard')
    await until('the stop', () => t.status(1, 'storyboard') === 'interrupted', 15000)
    await until('the end', () => ['done', 'waiting-approval'].includes(t.status(0, 'storyboard')), 15000)
    assert.ok(Date.now() - began < 15000)
  } finally { await t.cleanup() }
})

test('Continue says what a step still needs, as Start does (BUG-270)', async () => {
  const t = await videos([{ research: DONE, script: { status: 'interrupted' }, storyboard: { status: 'interrupted', task: 'storyboard', startedAt: '2026-12-22T10:00:00.000Z' } }])
  try {
    assert.throws(() => t.app.continuePhase(idOf(0), 'storyboard'), /Storyboard needs Script.* finished first/)
    assert.deepEqual(t.app.runnerSnapshot().queued, [])
  } finally { await t.cleanup() }
})

test('Continue waits its turn behind a step that waits for a limit to reset (BUG-270)', async () => {
  const later = new Date(Date.now() + 3600_000).toISOString()
  const t = await videos([{ ...READY_FOR_CHAPTERS, images: { status: 'paused', task: 'images', resumeAfter: later }, ch00: { status: 'interrupted', task: 'animate', startedAt: '2026-12-22T10:00:00.000Z' } }])
  try {
    await until('the wait to be set again', () => t.status(0, 'images') === 'paused')
    t.app.continuePhase(idOf(0), 'ch00')
    assert.equal(t.status(0, 'ch00'), 'queued')
    assert.match(t.waits()['0 ch00'] ?? '', /Images/)
  } finally { await t.cleanup() }
})
