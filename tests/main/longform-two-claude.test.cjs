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
  const before = Object.fromEntries(['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'PATH'].map((name) => [name, process.env[name]]))
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HOME: dir, USERPROFILE: dir, PATH: `${bin}${path.delimiter}${before.PATH}` })
  const app = loadMain("export * from './src/main/longform/runner'; export { resolveCli } from './src/main/assistant/cli-process'", { electron })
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
  app.startLongformRunner(() => null)
  const events = () => { try { return fs.readFileSync(path.join(bin, 'runs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) } catch { return [] } }
  return {
    app, events,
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
      Object.assign(process.env, before)
      if (before.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR
      if (before.HOME === undefined) delete process.env.HOME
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
    t.app.stopPhase(idOf(0), 'ch00')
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

test('a usage limit or a Stop on one video leaves the other one running', async () => {
  const t = await videos([READY_FOR_STORYBOARD, READY_FOR_STORYBOARD, READY_FOR_STORYBOARD])
  try {
    t.app.startPhase(idOf(0), 'storyboard')
    t.app.startPhase(idOf(1), 'storyboard')
    await until('two runs', () => t.started().length === 2)
    t.release(0, 'limit')
    await until('the pause', () => t.status(0, 'storyboard') === 'paused')
    assert.deepEqual(t.running(), ['1 storyboard'])
    t.app.startPhase(idOf(2), 'storyboard')
    await until('the third', () => t.started().length === 3)
    t.app.stopPhase(idOf(2), 'storyboard')
    await until('the stop', () => t.status(2, 'storyboard') === 'interrupted')
    assert.deepEqual(t.running(), ['1 storyboard'])
    t.release(1)
    await until('the finish', () => t.status(1, 'storyboard') === 'done')
  } finally { await t.cleanup() }
})
