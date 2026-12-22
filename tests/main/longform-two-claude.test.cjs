'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Two videos may each have a Claude phase running. One video's phases share its files, two chapters would
// both render, and two new styles may be the same folder, so those still wait for each other.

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
const timer = setInterval(() => {
  if (!fs.existsSync(path.join(__dirname, 'release-' + video))) return
  clearInterval(timer)
  const limit = fs.readFileSync(path.join(__dirname, 'release-' + video), 'utf8') === 'limit'
  if (!limit) {
    fs.mkdirSync('logs', { recursive: true })
    fs.writeFileSync(path.join('logs', task + '.json'), JSON.stringify({ status: 'done' }))
  }
  say('end')
  console.log(JSON.stringify(limit
    ? { type: 'result', subtype: 'error', is_error: true, result: 'Claude usage limit reached', session_id: session }
    : { type: 'result', subtype: 'success', is_error: false, session_id: session, usage: { output_tokens: 100 + Number(video.slice(-1)) } }))
  if (limit) process.exitCode = 1
}, 20)
`)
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

/** One video per entry of `phases`, each with those phases, in an app whose Claude Code is the fake one. */
async function videos(phases, extra = {}) {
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
    export { setVoiceLabBusy } from './src/main/longform/qwen-turn'
    export { syncKitAfterChapter } from './src/main/longform/style-kit'
    export { taskPrompt } from './src/main/longform/task-common'
    export { claudeTaskArgs } from './src/main/longform/claude-task'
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
  fs.writeFileSync(registry, JSON.stringify(folders.map((folder, n) => ({ id: idOf(n), folder, title: `Test ${n}`, createdAt: '2026-12-22T09:00:00.000Z' }))))
  for (const name of ['claude', 'agy']) {
    const cli = await app.resolveCli(name)
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(bin))), `the ${name} found is not the test's fake`)
  }
  const sent = []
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

test('two videos never animate at once, and the second one’s other steps go on meanwhile', async () => {
  const t = await videos([READY_FOR_CHAPTERS, READY_FOR_CHAPTERS])
  try {
    t.app.startPhase(idOf(0), 'ch00')
    t.app.startPhase(idOf(1), 'ch00')
    t.app.startPhase(idOf(1), 'sound')
    await until('two runs', () => t.started().length === 2)
    await settle()
    assert.deepEqual(t.running(), ['0 ch00', '1 sound'])
    assert.match(t.waits()['1 ch00'], /this video/i)
    // Sound is over: the chapter still waits for the other video's.
    t.release(1)
    await until('sound to finish', () => t.status(1, 'sound') === 'done')
    await settle()
    assert.deepEqual(t.running(), ['0 ch00'])
    assert.match(t.waits()['1 ch00'], /animation/i)
    // Stopping the first lets the second start.
    await t.app.stopPhase(idOf(0), 'ch00')
    await until('the second chapter', () => t.started().filter((run) => run === 'video1 animate').length === 1)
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

test('the hold after a limit ends when Images, which also runs on Claude, is continued', async () => {
  const t = await videos([{ ...READY_FOR_STORYBOARD, storyboard: DONE }, READY_FOR_STORYBOARD])
  try {
    t.release(0, 'limit')
    t.app.startPhase(idOf(0), 'images')
    await until('the pause', () => t.status(0, 'images') === 'paused')
    fs.rmSync(path.join(t.bin, 'release-video0'))
    // Queued by a chain or a timer, not by hand: a run in one go.
    await t.app.setRunMode(idOf(1), 'one-go')
    await until('the held phase', () => t.waits()['1 storyboard'] !== undefined)
    assert.match(t.waits()['1 storyboard'], /Claude plan.*limit/i)
    await t.app.continuePhase(idOf(0), 'images')
    await until('the storyboard', () => t.started().includes('video1 storyboard'))
  } finally { await t.cleanup() }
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

test('a quick render holds back every video’s Claude phase until it is over', async () => {
  const t = await videos([{ ...READY_FOR_CHAPTERS, ch00: { ...DONE, rendered: true } }, READY_FOR_STORYBOARD])
  try {
    const chapter = path.join(t.folders[0], 'video', 'ch00')
    fs.mkdirSync(chapter, { recursive: true })
    fs.writeFileSync(path.join(chapter, 'index.html'), '<!doctype html>')
    fs.writeFileSync(path.join(chapter, 'package.json'), JSON.stringify({ scripts: { render: 'npx --yes hyperframes@0.0.1 render' } }))
    const quick = t.app.quickRender(idOf(0), 'ch00').catch((error) => error)
    t.app.startPhase(idOf(1), 'storyboard')
    assert.deepEqual(t.running(), [])
    assert.match(t.waits()['1 storyboard'], /quick render/)
    t.app.stopQuickRender(idOf(0), 'ch00')
    await quick
    await until('the storyboard', () => t.started().includes('video1 storyboard'))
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
    for (const rule of ['Bash(taskkill //F //IM:*)', 'Bash(taskkill //F //T //IM:*)', 'Bash(taskkill //IM:*)', 'Bash(pkill:*)', 'Bash(killall:*)']) assert.ok(args.includes(rule), rule)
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
