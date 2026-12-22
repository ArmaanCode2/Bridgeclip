'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// Long-form planned flash frames and the wasted-run guard (docs/LONGFORM_NEXT_PLAN.md Phase 7).

const VIDEO_ID = '00000000-0000-4000-8000-000000000007'
const PYTHON = path.join(ROOT, 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
const REAL_SCAN = path.join(os.homedir(), '.claude', 'skills', 'armaan-longform', 'scripts', 'frame_scan.py')
const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
const CAN_SCAN = HAS_FFMPEG && fs.existsSync(PYTHON) && fs.existsSync(REAL_SCAN)

/** A video with chapter ch01 in the runner's registry, its own skill (with the real frame_scan.py when present) and settings. */
function guardVideo(chapterOne = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-guard-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  fs.writeFileSync(path.join(skill, 'VERSION'), '1.7.0\n')
  if (fs.existsSync(REAL_SCAN)) fs.copyFileSync(REAL_SCAN, path.join(skill, 'scripts', 'frame_scan.py'))
  const configBefore = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  fs.mkdirSync(path.join(dir, 'userData'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'userData', 'settings.json'), JSON.stringify({ version: 6, openrouterApiKey: '', zernioApiKey: '', outputDirectory: path.join(dir, 'out'), pythonPath: PYTHON }))
  const app = loadMain(`
    export * from './src/main/longform/runner'
    export { scanChapterRender } from './src/main/longform/chapter-render'
  `, { electron })
  fs.mkdirSync(path.join(folder, 'video', 'ch01'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open' }, { id: 'ch01', title: 'One', frames: 60 }] }))
  fs.writeFileSync(path.join(folder, 'video', 'ch01', 'index.html'), '<!doctype html><div id="root"></div>')
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-11-21T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
    phases: { storyboard: { status: 'done' }, voice: { status: 'done' }, images: { status: 'done' }, ...(Object.keys(chapterOne).length ? { ch01: chapterOne } : {}) }
  }))
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-11-21T09:00:00.000Z' }]))
  const project = () => JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8'))
  return {
    app, dir, folder, project,
    cleanup: () => {
      app.forgetVideo(VIDEO_ID)
      if (configBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = configBefore
      cleanup()
    }
  }
}

/** Two seconds at 30 fps of one colour, with frame `flash` all another: one real one-frame flash (or, black on white, a lost frame). */
function flashVideo(file, flash, colours = { background: '0x0b1140', flash: 'white' }) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${colours.background}:s=320x180:r=30:d=2`,
    '-vf', `drawbox=x=0:y=0:w=iw:h=ih:color=${colours.flash}:t=fill:enable='eq(n,${flash})'`, '-pix_fmt', 'yuv420p', file])
  assert.equal(made.status, 0, made.stderr?.toString())
}

function writeLog(folder, entry) {
  fs.mkdirSync(path.join(folder, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'logs', 'animate.json'), JSON.stringify({ chapters: { ch01: entry } }))
}

test('a one-frame flash the animate task planned counts as clean; any other flag does not', { skip: !CAN_SCAN && 'needs ffmpeg, the engine Python and the skill’s frame_scan.py' }, async () => {
  const { app, folder, cleanup } = guardVideo()
  try {
    flashVideo(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 30)
    // Not planned: the flash is a glitch, as before.
    let scan = await app.scanChapterRender(folder, 'ch01')
    assert.equal(scan.ok, false)
    assert.equal(scan.glitch, true)
    assert.match(scan.detail, /frame 30\s+diff to previous/)

    // Planned one frame off: within ±1, so the render is clean and says which frames.
    writeLog(folder, { status: 'done', flashes: [31] })
    scan = await app.scanChapterRender(folder, 'ch01')
    assert.equal(scan.ok, true)
    assert.equal(scan.glitch, false)
    assert.deepEqual(scan.plannedFlashes, [30])

    // Planned somewhere else: still a glitch.
    writeLog(folder, { status: 'done', flashes: [45] })
    scan = await app.scanChapterRender(folder, 'ch01')
    assert.equal(scan.glitch, true)
    assert.equal(scan.plannedFlashes, undefined)

    // A lost image (a dark frame) next to a planned flash is never excused.
    flashVideo(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 30, { background: 'white', flash: 'black' })
    writeLog(folder, { status: 'done', flashes: [30] })
    scan = await app.scanChapterRender(folder, 'ch01')
    assert.match(scan.detail, /very dark frames \(mean < 8\): 30\b/)
    assert.equal(scan.glitch, true)
    assert.equal(scan.plannedFlashes, undefined)

    // A frame count that doesn't match is never excused by a planned flash.
    flashVideo(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 30)
    writeLog(folder, { status: 'done', flashes: [30] })
    fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch01', title: 'One', frames: 75 }] }))
    scan = await app.scanChapterRender(folder, 'ch01')
    assert.equal(scan.ok, false)
    assert.match(scan.detail, /FRAME COUNT: expected 75, got 60/)
  } finally {
    cleanup()
  }
})

/** A fake Claude Code first on PATH: per mode.txt it logs the chapter done with or without writing a new render. */
function fakeClaude(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'mode.txt'), 'norender')
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
fs.appendFileSync(path.join(__dirname, 'runs.txt'), 'run\\n')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-2222-4333-8444-555555555577' }))
const mode = fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim()
if (mode === 'render') {
  fs.mkdirSync(path.join(process.cwd(), 'renders', 'chapters'), { recursive: true })
  fs.writeFileSync(path.join(process.cwd(), 'renders', 'chapters', 'ch01.mp4'), 'a new render ' + Date.now())
}
fs.mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true })
fs.writeFileSync(path.join(process.cwd(), 'logs', 'animate.json'), JSON.stringify({ chapters: { ch01: { status: 'done', render: 'renders/chapters/ch01.mp4' } } }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }))
`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0\\fake-claude.js" %*\r\n')
  else {
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-claude.js'))})\n`)
    fs.chmodSync(path.join(bin, 'claude'), 0o755)
  }
  const pathBefore = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${pathBefore}`
  return {
    mode: (next) => fs.writeFileSync(path.join(bin, 'mode.txt'), next),
    runs: () => { try { return fs.readFileSync(path.join(bin, 'runs.txt'), 'utf8').trim().split('\n').length } catch { return 0 } },
    restore: () => { process.env.PATH = pathBefore }
  }
}

async function until(what, check, timeout = 60000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('two runs in a row that leave no new render block the chapter; the earlier render comes back to keep; a new render resets the count', async () => {
  const built = { status: 'done', rendered: true, startedAt: '2026-11-21T08:00:00.000Z', finishedAt: '2026-11-21T08:30:00.000Z' }
  const { app, dir, folder, project, cleanup } = guardVideo(built)
  fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'the earlier render')
  const claude = fakeClaude(dir)
  // The runner's live status: project.json says blocked a moment before the run has let go of the chapter.
  const settled = () => ['blocked', 'done', 'interrupted', 'paused'].includes(app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01')?.status)
  try {
    app.startLongformRunner(() => null)

    // Redo 1: the earlier render is moved aside and the task makes none. One run, no block of its own.
    app.startPhase(VIDEO_ID, 'ch01')
    await until('the first run', () => claude.runs() === 1 && settled())
    let phase = project().phases.ch01
    assert.equal(phase.noRenderRuns, 1)
    assert.doesNotMatch(phase.reason ?? '', /runs made no new render/)

    // Redo 2: again nothing. Blocked, with the earlier render back in place so it can be kept.
    app.startPhase(VIDEO_ID, 'ch01')
    await until('the second run', () => claude.runs() === 2 && settled())
    phase = project().phases.ch01
    assert.equal(phase.status, 'blocked')
    assert.equal(phase.noRenderRuns, 2)
    assert.equal(phase.reason, '2 runs made no new render. Open the chapter: Keep it, or Redo with a note.')
    assert.equal(fs.readFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'utf8'), 'the earlier render')
    // Continue only scans what is there, as it is (it is older than the run): no third Claude run.
    assert.equal(phase.rendered, true)
    app.continuePhase(VIDEO_ID, 'ch01')
    await until('the scan', () => settled() && project().phases.ch01.reason !== phase.reason)
    assert.equal(claude.runs(), 2)
    assert.doesNotMatch(project().phases.ch01.reason, /older than this run/)

    // A stopped run that had already rendered, continued: the task rightly doesn't render again, and that isn't a wasted run.
    claude.mode('norender')
    const projectFile = path.join(folder, 'project.json')
    const data = JSON.parse(fs.readFileSync(projectFile, 'utf8'))
    data.phases.ch01 = { status: 'interrupted', task: 'animate', session: '11111111-2222-4333-8444-555555555577', startedAt: new Date(Date.now() - 60_000).toISOString(), rendered: false }
    fs.writeFileSync(projectFile, JSON.stringify(data))
    fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'rendered by the stopped run')
    app.continuePhase(VIDEO_ID, 'ch01')
    await until('the continued run', () => claude.runs() === 3 && settled())
    assert.equal(project().phases.ch01.noRenderRuns, undefined)

    // A run that makes a new render starts the count again.
    claude.mode('render')
    app.startPhase(VIDEO_ID, 'ch01')
    await until('the fourth run', () => claude.runs() === 4 && settled())
    phase = project().phases.ch01
    assert.equal(phase.noRenderRuns, undefined)
    assert.match(fs.readFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'utf8'), /^a new render/)
  } finally {
    app.stopLongformForQuit()
    claude.restore()
    cleanup()
  }
})

test('a run that makes no new render leaves the chapter marked for making again; a new render clears the mark (BUG-050)', async () => {
  const { app, dir, folder, project, cleanup } = guardVideo({ status: 'interrupted', task: null, session: null, inputsChanged: true, outOfDate: true, reason: 'Storyboard was redone.' })
  fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
  const oldRender = path.join(folder, 'renders', 'chapters', 'ch01.mp4')
  fs.writeFileSync(oldRender, 'made from the old storyboard')
  fs.utimesSync(oldRender, new Date('2026-11-21T08:30:00Z'), new Date('2026-11-21T08:30:00Z'))
  const claude = fakeClaude(dir)
  const settled = () => ['blocked', 'done', 'interrupted', 'paused'].includes(app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01')?.status)
  try {
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'ch01')
    await until('the first run', () => claude.runs() === 1 && settled())
    assert.equal(project().phases.ch01.noRenderRuns, 1)
    assert.equal(project().phases.ch01.inputsChanged, true)
    assert.throws(() => app.renderChapter(VIDEO_ID, 'ch01'), /An earlier phase changed/, 'the old sources are not rendered as current')

    // Again nothing new: the old render is put back. Continue would only scan it and call the chapter current.
    app.startPhase(VIDEO_ID, 'ch01')
    await until('the second run', () => claude.runs() === 2 && settled())
    assert.equal(project().phases.ch01.restoredRender, true)
    assert.throws(() => app.continuePhase(VIDEO_ID, 'ch01'), /An earlier phase changed.*Redo the chapter.*Keep this render/)
    assert.equal(project().phases.ch01.status, 'blocked')
    assert.equal(project().phases.ch01.inputsChanged, true)

    claude.mode('render')
    app.startPhase(VIDEO_ID, 'ch01')
    await until('the run that renders', () => claude.runs() === 3 && settled())
    assert.equal(project().phases.ch01.inputsChanged, undefined)
  } finally {
    app.stopLongformForQuit()
    claude.restore()
    cleanup()
  }
})
