'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// Render chapter renders only the shots that changed, and joins them into the earlier render. A small fix
// used to cost a whole render: 33 minutes for a 69-second Short.

const VIDEO_ID = '00000000-0000-4000-8000-0000000000aa'
const PYTHON = path.join(ROOT, 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
const PARTS = { mode: 'parts', why: 'only s02 changed', frames: 180, parts: [{ from: 60, to: 120, start: 'x', end: 'y', shots: ['s02'] }] }

/** A chapter with an old render, a skill whose scripts answer as told, and a HyperFrames that writes its name. */
function chapter({ plan = PARTS, join = { ok: true }, renders = () => true, cutShort = false, planTakes = 0 } = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-part-render-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const scripts = path.join(dir, 'claude', 'skills', 'armaan-longform', 'scripts')
  fs.mkdirSync(scripts, { recursive: true })
  fs.writeFileSync(path.join(scripts, '..', 'SKILL.md'), '# test\n')
  fs.writeFileSync(path.join(scripts, '..', 'VERSION'), '1.13.0\n')
  const calls = path.join(dir, 'calls.txt')
  if (plan) {
    fs.writeFileSync(path.join(scripts, 'part_render.py'), [
      'import json, sys', `open(${JSON.stringify(calls)}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')`,
      `plan, join = json.loads(${JSON.stringify(JSON.stringify(plan))}), json.loads(${JSON.stringify(JSON.stringify(join))})`,
      `if sys.argv[1] == 'plan': __import__('time').sleep(${planTakes}); print(json.dumps(plan))`,
      "if sys.argv[1] == 'snapshot': print(json.dumps({'ok': True, 'continues': __import__('os').path.exists(sys.argv[2] + '/cut-short')}))",
      "if sys.argv[1] == 'join':",
      "    if join['ok']: open(sys.argv[3], 'w').write('joined')",
      '    print(json.dumps(join)); sys.exit(0 if join["ok"] else 1)', ''
    ].join('\n'))
  }
  fs.writeFileSync(path.join(scripts, 'frame_scan.py'), 'print("frames decoded: 180\\nverdict: clean")\n')
  const configBefore = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  fs.mkdirSync(path.join(dir, 'userData', 'longform'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'userData', 'settings.json'), JSON.stringify({ version: 6, openrouterApiKey: '', zernioApiKey: '', outputDirectory: path.join(dir, 'out'), pythonPath: PYTHON }))
  const rendered = []
  const app = loadMain("export * from './src/main/longform/runner'", {
    electron,
    './hyperframes-cli': {
      RENDER_WAITS: 'waiting', canRenderParts: () => true, rendersTakeTurns: () => true, renderWorkers: () => 2,
      chapterSource: (video, id) => path.join(video, 'video', id),
      renderChapterVideo: async ({ part, output, continues }) => {
        rendered.push(part ? `${part.start}-${part.end}` : continues ? 'the rest' : 'whole')
        if (!renders(part)) return { ok: false, detail: 'it stopped' }
        fs.writeFileSync(output, part ? 'part' : 'whole')
        return { ok: true, detail: '' }
      }
    }
  })
  fs.mkdirSync(path.join(folder, 'video', 'ch00'), { recursive: true })
  fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch00.mp4'), 'old')
  fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open', frames: 180 }] }))
  fs.writeFileSync(path.join(folder, 'video', 'ch00', 'index.html'), '<!doctype html>')
  if (cutShort) fs.writeFileSync(path.join(folder, 'video', 'ch00', 'cut-short'), '')
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-12-23T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
    phases: { research: { status: 'done' }, script: { status: 'done' }, storyboard: { status: 'done' }, voice: { status: 'done' }, images: { status: 'done' }, ch00: { status: 'blocked', renderPending: true, startedAt: '2026-12-23T10:00:00.000Z' } }
  }))
  fs.writeFileSync(path.join(dir, 'userData', 'longform', 'videos.json'), JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-12-23T09:00:00.000Z' }]))
  const phase = () => JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8')).phases.ch00
  return {
    rendered,
    scripts: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []),
    result: () => fs.readFileSync(path.join(folder, 'renders', 'chapters', 'ch00.mp4'), 'utf8'),
    left: () => fs.readdirSync(path.join(folder, '.work')).filter((name) => name.includes('part-')),
    run: async () => {
      app.startLongformRunner(() => null)
      app.renderChapter(VIDEO_ID, 'ch00')
      // It starts as blocked without a reason; the run ends as done, or blocked with one.
      const over = ({ status, reason }) => status === 'done' || (status === 'blocked' && !!reason) || status === 'interrupted'
      for (let i = 0; i < 160 && !over(phase()); i++) await new Promise((resolve) => setTimeout(resolve, 50))
      return phase()
    },
    stopWhilePlanning: async () => {
      const before = JSON.stringify(phase())
      app.startLongformRunner(() => null)
      app.renderChapter(VIDEO_ID, 'ch00')
      for (let i = 0; i < 100 && !fs.existsSync(calls); i++) await new Promise((resolve) => setTimeout(resolve, 50))
      await app.stopPhase(VIDEO_ID, 'ch00')
      const live = () => app.getVideo(VIDEO_ID).phases.find((entry) => entry.id === 'ch00').status
      for (let i = 0; i < 100 && ['running', 'stopping', 'queued'].includes(live()); i++) await new Promise((resolve) => setTimeout(resolve, 50))
      return { same: JSON.stringify(phase()) === before, status: live() }
    },
    cleanup: () => {
      app.forgetVideo(VIDEO_ID)
      app.stopLongformForQuit()
      if (configBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = configBefore
      cleanup()
    }
  }
}

const skip = !fs.existsSync(PYTHON) && 'needs the engine Python'

test('only the changed shot is rendered, joined into the earlier render, and noted for next time', { skip }, async () => {
  const it = chapter()
  try {
    const phase = await it.run()
    assert.equal(phase.status, 'done', phase.reason)
    // The times come from the checked frames, never from the script's text.
    assert.deepEqual(it.rendered, ['2.000000-4.000000'])
    assert.equal(it.result(), 'joined')
    const calls = it.scripts()
    assert.deepEqual(calls.map(([command]) => command), ['plan', 'snapshot', 'join', 'done'])
    assert.match(calls[2][1], /previous[\\/]ch00\.mp4$/)
    assert.match(calls[2][4], /^60:120:.*part-0\.mp4$/)
    assert.deepEqual(it.left(), [])
  } finally { it.cleanup() }
})

test('Stop while it works out what changed leaves the render and the step as they were', { skip }, async () => {
  const it = chapter({ planTakes: 20 })
  try {
    assert.deepEqual(await it.stopWhilePlanning(), { same: true, status: 'blocked' })
    assert.equal(it.result(), 'old')
    assert.deepEqual(it.rendered, [])
    assert.deepEqual(it.scripts().map(([command]) => command), ['plan'])
  } finally { it.cleanup() }
})

test('a part that fails, a join that is refused, or no plan renders the whole chapter', { skip }, async () => {
  for (const [options, expected] of [
    [{ join: { ok: false, why: 'the parts don’t fit' } }, ['2.000000-4.000000', 'whole']],
    [{ renders: (part) => !part }, ['2.000000-4.000000', 'whole']],
    [{ plan: { mode: 'whole', why: 'there is no record', parts: [] } }, ['whole']],
    [{ plan: { ...PARTS, parts: [{ from: 60, to: 999 }] } }, ['whole']],
    [{ plan: null }, ['whole']],
    // The PC switched off during a whole render of the same sources: only the rest is made.
    [{ plan: { mode: 'whole', why: 'there is no record', parts: [] }, cutShort: true }, ['the rest']]
  ]) {
    const it = chapter(options)
    try {
      const phase = await it.run()
      assert.equal(phase.status, 'done', phase.reason)
      assert.deepEqual(it.rendered, expected)
      assert.equal(it.result(), 'whole')
    } finally { it.cleanup() }
  }
})

test('a plan is read only when every part is in order and inside the chapter', () => {
  const { dir, cleanup } = tempDir('bridgeclip-part-plan-')
  try {
    const app = loadMain("export { readPlan } from './src/main/longform/part-render'; export * from './src/main/longform/hyperframes-cli'", { electron: fakeElectron(dir).electron })
    assert.equal(app.readPlan(`noise\n${JSON.stringify(PARTS)}`).renderFrames, 60)
    for (const bad of ['', 'null', '[]', JSON.stringify({ ...PARTS, frames: 1.5 }), JSON.stringify({ ...PARTS, parts: [{ from: 60, to: 120 }, { from: 90, to: 130 }] }), JSON.stringify({ ...PARTS, parts: [{ from: '60', to: 120 }] })]) {
      assert.equal(app.readPlan(bad), null, bad)
    }
    const output = path.join(dir, 'out.mp4')
    assert.deepEqual(app.renderArgs('delivery', output, 2, { keyFrames: true, part: { start: '2.000000', end: '4.000000' } }).slice(6), [output, '--workers', '2', '--keyframe-interval', '1', '--start', '2.000000', '--end', '4.000000'])
    assert.throws(() => app.renderArgs('delivery', output, null, { part: { start: '2 --x', end: '4.000000' } }), /Invalid part/)
    const source = path.join(dir, 'video', 'ch00')
    fs.mkdirSync(source, { recursive: true })
    fs.writeFileSync(path.join(source, 'index.html'), '<!doctype html>')
    for (const [version, can] of [['0.9.64', false], ['0.9.65', true], ['0.8.163', false], ['0.10.1', true], ['1.0.0', true]]) {
      fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ scripts: { render: `npx --yes hyperframes@${version} render` } }))
      assert.equal(app.canRenderParts(dir, 'ch00'), can, version)
    }
  } finally { cleanup() }
})
