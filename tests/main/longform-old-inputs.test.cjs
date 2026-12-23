'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-201: a step's work that is out of date counted as finished, so old voice, pictures or chapters went into a
// new video that then looked current. Now nothing is made from it until the person redoes it or keeps it.
// Except in the last test nothing here starts the runner, so queued steps stay queued.

const VIDEO_ID = '00000000-0000-4000-8000-000000000201'
const APPROVED = { at: '2026-11-21T09:30:00.000Z', by: 'user', note: '' }
const DONE = { status: 'done', startedAt: '2026-11-21T09:00:00.000Z', finishedAt: '2026-11-21T09:10:00.000Z' }
const OLD = { ...DONE, outOfDate: true, inputsChanged: true }
const PENDING = { status: 'pending' }

/** A video with one chapter whose pictures are all there, in Run in one go, stopping for approvals. */
function oldVideo({ phases = {}, approvals = {}, ...rest } = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-old-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH }
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HOME: dir, USERPROFILE: dir })
  const app = loadMain(`
    export * from './src/main/longform/runner'
    export { activityEntries } from './src/main/longform/activity'
    export { resolveCli } from './src/main/assistant/cli-process'
  `, { electron })
  const write = (name, value) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true })
    fs.writeFileSync(path.join(folder, name), JSON.stringify(value))
  }
  write('video/chapters.json', { chapters: [{ id: 'ch01', title: 'One', frames: 60 }] })
  write('storyboard/storyboard.json', { chapters: [{ id: 'ch01', shots: [{ id: 'ch01-s01' }] }] })
  write('storyboard/assets.json', [{ id: 'pic', usedIn: ['ch01-s01'] }])
  write('assets/manifest.json', { pic: { status: 'done' } })
  write('project.json', {
    schema: 2, createdAt: '2026-11-21T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: false, runMode: 'one-go', youtube: { enabled: false }, models: {}, tasks: {}, ...rest,
    approvals: { sources: APPROVED, script: APPROVED, storyboard: APPROVED, final: null, ...approvals },
    phases: { research: DONE, script: DONE, storyboard: DONE, voice: DONE, images: DONE, sound: DONE, ch01: DONE, review: PENDING, ...phases }
  })
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-11-21T09:00:00.000Z' }]))
  const view = (id) => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === id)
  return {
    app, dir, folder, write, view,
    project: () => JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8')),
    status: (id) => view(id)?.status,
    cleanup: () => {
      app.stopLongformForQuit()
      app.forgetVideo(VIDEO_ID)
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

test('Run in one go doesn’t start a step made from out-of-date work, and Keep as it is lets it go on', async () => {
  const { app, project, status, view, cleanup } = oldVideo({ phases: { voice: OLD, sound: PENDING, ch01: PENDING } })
  try {
    await app.setRunMode(VIDEO_ID, 'one-go')
    assert.equal(status('sound'), 'ready')
    assert.equal(status('ch01'), 'ready')
    assert.deepEqual(view('sound').oldInputs, ['voice'])
    assert.equal(app.getVideo(VIDEO_ID).status, 'held', 'the list says that the video waits for the person')

    await app.keepSteps(VIDEO_ID, ['voice'])
    assert.deepEqual([status('sound'), status('ch01')], ['queued', 'queued'])
    const voice = project().phases.voice
    assert.deepEqual([voice.outOfDate, voice.kept, voice.inputsChanged], [false, true, true], 'a later redo is still told to make everything again')
    assert.ok(app.activityEntries().some((entry) => entry.phaseId === 'voice' && entry.event === 'kept'))
  } finally { cleanup() }
})

test('Review is neither started nor continued with an out-of-date chapter, and it says which one', async () => {
  for (const review of [PENDING, { status: 'interrupted', task: 'review', startedAt: '2026-11-21T10:00:00.000Z' }]) {
    const { app, status, cleanup } = oldVideo({ runMode: 'phases', phases: { ch01: OLD, review } })
    try {
      const go = () => review === PENDING ? app.startPhase(VIDEO_ID, 'review') : app.continuePhase(VIDEO_ID, 'review')
      assert.throws(go, /Chapter 1: One is out of date/)
      assert.notEqual(status('review'), 'queued')
      await app.keepSteps(VIDEO_ID, ['ch01'])
      go()
      assert.equal(status('review'), 'queued')
    } finally { cleanup() }
  }
})

test('old work further up holds a step too, but what is being made again now only makes it wait its turn', async () => {
  const { app, status, cleanup } = oldVideo({ runMode: 'phases', phases: { script: OLD, storyboard: DONE, sound: PENDING } })
  try {
    assert.throws(() => app.startPhase(VIDEO_ID, 'sound'), /Script is out of date/)
    app.startPhase(VIDEO_ID, 'script')
    assert.equal(status('script'), 'queued')
    app.startPhase(VIDEO_ID, 'sound')
    assert.equal(status('sound'), 'queued')
  } finally { cleanup() }
})

test('no chapter starts on the pictures of a half-made Images step whose storyboard or style changed', async () => {
  for (const images of [{ status: 'interrupted', outOfDate: true, inputsChanged: true }, { status: 'interrupted', styleRedo: true }]) {
    const { app, status, cleanup } = oldVideo({ phases: { images, ch01: PENDING, storyboard: OLD }, approvals: { storyboard: null } })
    try {
      await app.keepSteps(VIDEO_ID, ['storyboard'])
      assert.equal(status('ch01'), 'ready', 'every picture its shots name is there')
      assert.throws(() => app.startPhase(VIDEO_ID, 'ch01'), /Images is out of date.*Finish it first, with Continue or by starting over/)
      await assert.rejects(app.keepSteps(VIDEO_ID, ['images']), /Images isn’t (finished|out of date)/)
    } finally { cleanup() }
  }
})

test('kept Images still hold a chapter that needs a picture they don’t have', async () => {
  const { app, status, view, write, cleanup } = oldVideo({ runMode: 'phases', phases: { images: OLD, ch01: PENDING } })
  try {
    write('assets/manifest.json', {})
    await app.keepSteps(VIDEO_ID, ['images'])
    assert.equal(status('ch01'), 'locked')
    assert.deepEqual(view('ch01').needs, ['Images'])
    // One that Images could not make holds nothing up, as after an Images step that is current.
    write('assets/manifest.json', { pic: { status: 'failed' } })
    assert.equal(status('ch01'), 'ready')
  } finally { cleanup() }
})

test('keeping a storyboard gives its approval, and approving an out-of-date one keeps it', async () => {
  for (const act of [(app) => app.keepSteps(VIDEO_ID, ['storyboard']), (app) => app.approve(VIDEO_ID, 'storyboard', '')]) {
    const { app, project, status, cleanup } = oldVideo({ phases: { storyboard: OLD, images: PENDING, sound: PENDING, ch01: PENDING }, approvals: { storyboard: null } })
    try {
      await act(app)
      assert.equal(project().approvals.storyboard.by, 'user')
      assert.deepEqual([project().phases.storyboard.outOfDate, project().phases.storyboard.kept], [false, true])
      assert.equal(status('images'), 'queued', 'the chain goes on')
    } finally { cleanup() }
  }
})

test('nothing is approved while what it was made from is out of date', async () => {
  const { app, project, cleanup } = oldVideo({ phases: { script: OLD, storyboard: OLD }, approvals: { storyboard: null } })
  try {
    await assert.rejects(app.approve(VIDEO_ID, 'storyboard', ''), /made from Script/)
    assert.equal(project().approvals.storyboard, null)
  } finally { cleanup() }
})

test('Keep as it is refuses the final video and a step that is current', async () => {
  const { app, project, cleanup } = oldVideo({ phases: { ch01: OLD, review: { ...DONE, outOfDate: true } } })
  try {
    await assert.rejects(app.keepSteps(VIDEO_ID, ['ch01', 'review']), /run Review again/)
    assert.equal(project().phases.ch01.outOfDate, true, 'all or nothing')
    await assert.rejects(app.keepSteps(VIDEO_ID, ['voice']), /Voice isn’t out of date/)
    await assert.rejects(app.keepSteps(VIDEO_ID, []), /Invalid/)
    await assert.rejects(app.keepSteps(VIDEO_ID, ['../x']), /Invalid/)
  } finally { cleanup() }
})

/** A fake Claude Code first on PATH that writes its prompts down and finishes every task it is given. */
function fakeClaude(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
const prompt = args[args.indexOf('-p') + 1]
fs.appendFileSync(path.join(__dirname, 'prompts.jsonl'), JSON.stringify(prompt) + '\\n')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-2222-4333-8444-555555555201' }))
const task = (prompt.match(/task=(\\w+)/) || [])[1]
fs.mkdirSync('logs', { recursive: true })
fs.writeFileSync(path.join('logs', task + '.json'), JSON.stringify({ status: 'done' }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }))
`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0\\fake-claude.js" %*\r\n')
  else {
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-claude.js'))})\n`)
    fs.chmodSync(path.join(bin, 'claude'), 0o755)
  }
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
  return { bin, prompts: () => { try { return fs.readFileSync(path.join(bin, 'prompts.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) } catch { return [] } } }
}

test('a kept step that is redone later is made again from the current files, and is no longer a kept one', async () => {
  const { app, dir, project, status, cleanup } = oldVideo({ runMode: 'phases', phases: { sound: OLD } })
  const claude = fakeClaude(dir)
  try {
    const cli = await app.resolveCli('claude')
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin))), 'the claude found must be the test’s fake')
    await app.keepSteps(VIDEO_ID, ['sound'])
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'sound')
    const end = Date.now() + 30000
    while (!(claude.prompts().length > 0 && ['done', 'blocked'].includes(status('sound')))) {
      if (Date.now() > end) throw new Error('Timed out waiting for Sound')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.match(claude.prompts()[0], /An earlier phase changed/)
    const sound = project().phases.sound
    assert.equal(sound.status, 'done', sound.reason)
    assert.deepEqual([sound.kept, sound.inputsChanged, sound.outOfDate], [undefined, undefined, false])
  } finally { cleanup() }
})

// `null`: a script edit took the stopped run back to its start.
for (const task of ['storyboard', null]) test(`a step kept while an earlier one was stopped half-way is out of date again once that one goes on${task ? '' : ' from its start'}`, async () => {
  const half = { status: 'interrupted', task, startedAt: '2026-11-21T10:00:00.000Z', reason: 'Stopped by you.' }
  const { app, dir, project, cleanup } = oldVideo({ runMode: 'phases', phases: { storyboard: half, ch01: OLD }, approvals: { storyboard: null } })
  const claude = fakeClaude(dir)
  try {
    const cli = await app.resolveCli('claude')
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin))), 'the claude found must be the test’s fake')
    await app.keepSteps(VIDEO_ID, ['ch01'])
    assert.equal(project().phases.ch01.kept, true)
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'storyboard')
    const end = Date.now() + 30000
    while (!claude.prompts().length) {
      if (Date.now() > end) throw new Error('Timed out waiting for Storyboard')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.deepEqual([project().phases.ch01.outOfDate, project().phases.ch01.kept], [true, undefined], 'its storyboard is a new one now')
  } finally { cleanup() }
})

for (const [name, change, after] of [
  ['take no Keep back: they only add the pictures still missing', {}, [false, true]],
  ['for another storyboard put a kept chapter out of date', { task: null, startedAt: null, outOfDate: true, inputsChanged: true }, [true, undefined]],
  ['for another style put a kept chapter out of date', { task: null, styleRedo: true }, [true, undefined]]
]) test(`Images that go on ${name}`, async () => {
  const half = { status: 'interrupted', task: 'images', startedAt: '2026-11-21T10:00:00.000Z', reason: 'agy’s limit.', ...change }
  const { app, project, status, write, cleanup } = oldVideo({ runMode: 'phases', phases: { images: half, ch01: OLD } })
  try {
    // Nothing to make, so the step ends without any AI.
    write('storyboard/assets.json', [])
    await app.keepSteps(VIDEO_ID, ['ch01'])
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'images')
    const end = Date.now() + 30000
    while (!['done', 'blocked'].includes(status('images'))) {
      if (Date.now() > end) throw new Error('Timed out waiting for Images')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.equal(status('images'), 'done', project().phases.images.reason)
    assert.deepEqual([project().phases.ch01.outOfDate, project().phases.ch01.kept], after)
  } finally { cleanup() }
})
