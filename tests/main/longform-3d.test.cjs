'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Long-form 3D (docs/LONGFORM_NEXT_PLAN.md Phase 6): style.json's look3d, its starting values from the
// palette, the storyboard's 3D tag, and the 3D test's checks before anything renders.

const PALETTE = {
  deep: { hex: '#0B1140', shadow: '#060A2B', role: 'deep background' },
  primary: { hex: '#243CDB', shadow: '#1828A0', role: 'royal blue, cell houses' },
  energy: { hex: '#22D7DA', shadow: '#139AA8', role: 'cyan, insulin' },
  warm: { hex: '#FF851D', role: 'orange, sugar' },
  highlight: { hex: '#FFD244', shadow: '#D49A12', role: 'yellow, reveals' }
}

function workspace({ skill = true } = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-3d-')
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(path.join(storage, 'styles'), { recursive: true })
  const claude = path.join(dir, 'claude')
  const skillDir = path.join(claude, 'skills', 'armaan-longform')
  fs.mkdirSync(path.join(skillDir, 'templates', 'chapter'), { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: armaan-longform\n---\n')
  fs.writeFileSync(path.join(skillDir, 'VERSION'), skill ? '1.6.0\n' : '1.5.0\n')
  if (skill) fs.writeFileSync(path.join(skillDir, 'templates', 'chapter', 'three-kit.js'), 'export function threeShot() {}\n')
  const before = { root: process.env.ARMAAN_LONGFORM_ROOT, claude: process.env.CLAUDE_CONFIG_DIR }
  process.env.ARMAAN_LONGFORM_ROOT = storage
  process.env.CLAUDE_CONFIG_DIR = claude
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * as look from './src/shared/longform-look3d'
    export * as three from './src/main/longform/style-3d'
    export * as chat from './src/main/longform/style-chat'
    export * as versions from './src/main/longform/style-versions'
    export { styleLibrary } from './src/main/longform/styles'
    export { storyboardView } from './src/main/longform/storyboard'
    export { longformDataFolder } from './src/main/longform/settings'
    export { renderWorkers } from './src/main/longform/hyperframes-cli'
  `, { electron })
  const makeStyle = (name, extra = {}) => {
    app.chat.createStyle(name, name)
    const file = path.join(storage, 'styles', name, 'style.json')
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), palette: PALETTE, ...extra }, null, 2))
    return path.join(storage, 'styles', name)
  }
  return {
    app, storage, makeStyle,
    cleanup: () => {
      for (const [key, value] of [['ARMAAN_LONGFORM_ROOT', before.root], ['CLAUDE_CONFIG_DIR', before.claude]]) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

const palette = Object.entries(PALETTE).map(([key, value]) => ({ key, shadow: !!value.shadow, role: value.role }))

test('look3d: missing parts take the defaults, wrong ones are reported, and colours must be palette roles', () => {
  const { app, cleanup } = workspace()
  try {
    assert.deepEqual(app.look.checkedLook3d(undefined, palette), { look: null, problems: [] })
    const plain = app.look.checkedLook3d({}, palette)
    assert.deepEqual(plain.look, app.look.LOOK3D_DEFAULTS)
    assert.deepEqual(plain.problems, [])

    const odd = app.look.checkedLook3d({
      shadeSteps: [10, 400],
      outline: { color: 'ink.shadow', width: 2 },
      light: { direction: [1, 2] },
      roles: { body: 'warm.shadow', glow: 'highlight', 'bad name!': 'deep' },
      limits: { shotsPerChapter: 2, maxSeconds: 0 }
    }, palette)
    assert.deepEqual(odd.look.shadeSteps, app.look.LOOK3D_DEFAULTS.shadeSteps)
    assert.equal(odd.look.outline.width, app.look.LOOK3D_DEFAULTS.outline.width)
    assert.equal(odd.look.roles.glow, 'highlight')
    assert.equal(odd.look.limits.shotsPerChapter, 2)
    assert.equal(odd.look.limits.maxSeconds, 12)
    const said = odd.problems.join(' | ')
    for (const part of ['shadeSteps', 'outline.color names “ink”', 'outline.width', 'light.direction', 'shadow of “warm”', 'odd name', 'limits.maxSeconds']) assert.match(said, new RegExp(part.replace(/[.]/g, '\\.')))
  } finally {
    cleanup()
  }
})

// A style with its own 3D engine (kit/ricks3d, kit/fern3d) builds every shot in 3D, from hundreds of meshes.
test('limits a style with its own 3D engine needs are kept, and absurd ones are still reported', () => {
  const { app, cleanup } = workspace()
  try {
    const own = app.look.checkedLook3d({ limits: { shotsPerChapter: 12, maxSeconds: 30, maxBodies: 400, maxPieces: 300 } }, [])
    assert.deepEqual(own.look.limits, { shotsPerChapter: 12, maxSeconds: 30, maxBodies: 400, maxPieces: 300 })
    assert.deepEqual(own.problems.filter((problem) => problem.includes('limits.')), [])
    const absurd = app.look.checkedLook3d({ limits: { shotsPerChapter: 21, maxBodies: 501 } }, [])
    assert.equal(absurd.look.limits.shotsPerChapter, app.look.LOOK3D_DEFAULTS.limits.shotsPerChapter)
    assert.equal(absurd.problems.filter((problem) => problem.includes('limits.')).length, 2)
  } finally {
    cleanup()
  }
})

test('a starting look maps the default roles to the palette, by name, then by what each colour is for', () => {
  const { app, cleanup } = workspace()
  try {
    const same = app.look.defaultLook3d(palette)
    assert.deepEqual(same.roles, { background: 'deep', body: 'primary', accent: 'highlight', particles: 'energy', warm: 'warm' })
    assert.equal(same.outline.color, 'deep.shadow')
    const other = app.look.defaultLook3d([
      { key: 'paper', shadow: false, role: 'light surfaces' },
      { key: 'night', shadow: false, role: 'dark background' },
      { key: 'sea', shadow: true, role: 'main colour' },
      { key: 'sun', shadow: true, role: 'yellow accent' },
      { key: 'spark', shadow: false, role: 'particle sparks' },
      { key: 'clay', shadow: false, role: 'orange warnings' }
    ])
    assert.deepEqual(other.roles, { background: 'night', body: 'sea', accent: 'sun', particles: 'spark', warm: 'clay' })
    // The background has no shadow colour: the outline takes the background itself.
    assert.equal(other.outline.color, 'night')
    // A starting look always passes its own checks.
    const otherPalette = ['paper', 'night', 'sea', 'sun', 'spark', 'clay'].map((key) => ({ key, shadow: key === 'sea' || key === 'sun' }))
    assert.deepEqual(app.look.checkedLook3d(other, otherPalette).problems, [])
  } finally {
    cleanup()
  }
})

test('Add a 3D look writes a starting look into style.json, keeps the rest, and is one version', async () => {
  const { app, makeStyle, cleanup } = workspace()
  try {
    const folder = makeStyle('blue', { direction: 'flat and bright' })
    await app.versions.ensureBaseline(folder)
    let summary = app.styleLibrary().find((style) => style.name === 'blue')
    assert.equal(summary.look3d, null)
    const list = await app.three.addStyleLook3d('blue')
    summary = list.find((style) => style.name === 'blue')
    assert.deepEqual(summary.look3d.roles, { background: 'deep', body: 'primary', accent: 'highlight', particles: 'energy', warm: 'warm' })
    assert.deepEqual(summary.look3dProblems, [])
    const saved = JSON.parse(fs.readFileSync(path.join(folder, 'style.json'), 'utf8'))
    assert.equal(saved.direction, 'flat and bright')
    assert.deepEqual(saved.palette, PALETTE)
    assert.equal(saved.look3d.limits.maxSeconds, 12)
    assert.equal(app.versions.styleVersions(folder).versions.at(-1).message, 'Added a 3D look')
    await assert.rejects(app.three.addStyleLook3d('blue'), /already has a 3D look/)
  } finally {
    cleanup()
  }
})

test('the 3D test is refused before rendering without a 3D look, or with a skill older than 1.6.0', async () => {
  const { app, makeStyle, cleanup } = workspace()
  try {
    makeStyle('plain')
    await assert.rejects(app.three.makeStyleTest3d('plain'), /no 3D look yet/)
  } finally {
    cleanup()
  }
  const old = workspace({ skill: false })
  try {
    old.makeStyle('looked', { look3d: {} })
    await assert.rejects(old.app.three.makeStyleTest3d('looked'), /1\.6\.0 or newer/)
  } finally {
    old.cleanup()
  }
})

test('a chapter with 3D shots renders on two workers unless its log says otherwise', () => {
  const { app, storage, cleanup } = workspace()
  try {
    const folder = path.join(storage, 'projects', 'cells')
    for (const chapter of ['ch01', 'ch02', 'ch03']) {
      fs.mkdirSync(path.join(folder, 'video', chapter, 'assets', 'js'), { recursive: true })
      fs.mkdirSync(path.join(folder, 'video', chapter, 'compositions'), { recursive: true })
      fs.writeFileSync(path.join(folder, 'video', chapter, 'index.html'), '<!doctype html>')
      fs.writeFileSync(path.join(folder, 'video', chapter, 'compositions', 's01.html'), '<template><div></div></template>')
    }
    fs.writeFileSync(path.join(folder, 'video', 'ch01', 'assets', 'js', 'three-kit.js'), 'export function threeShot() {}')
    fs.writeFileSync(path.join(folder, 'video', 'ch01', 'compositions', 's02.html'), '<template><script type="module">import { threeShot } from "./assets/js/three-kit.js";</script></template>')
    // A kit left behind by a redo that dropped the 3D shot doesn't count.
    fs.writeFileSync(path.join(folder, 'video', 'ch03', 'assets', 'js', 'three-kit.js'), 'export function threeShot() {}')
    assert.equal(app.renderWorkers(folder, 'ch01'), 2)
    assert.equal(app.renderWorkers(folder, 'ch02'), null)
    assert.equal(app.renderWorkers(folder, 'ch03'), null)
    fs.mkdirSync(path.join(folder, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'logs', 'animate.json'), JSON.stringify({ chapters: { ch01: { renderWorkers: 3 } } }))
    assert.equal(app.renderWorkers(folder, 'ch01'), 3)
  } finally {
    cleanup()
  }
})

test('the storyboard marks 3D shots', () => {
  const { app, storage, cleanup } = workspace()
  try {
    const folder = path.join(storage, 'projects', 'cells')
    fs.mkdirSync(path.join(folder, 'storyboard'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({ topic: 'Cells', style: 'blue', phases: {} }))
    fs.writeFileSync(path.join(folder, 'storyboard', 'storyboard.json'), JSON.stringify({
      fps: 30,
      chapters: [{ id: 'ch01', kind: 'chapter', title: 'Inside', shots: [
        { id: 'ch01-s01', narration: 'A cell.', '3d': true, camera: 'orbit around the cell' },
        { id: 'ch01-s02', narration: 'Its doors.' },
        { id: 'ch01-s03', narration: 'Not quite.', '3d': 'yes' }
      ] }]
    }))
    const id = randomUUID()
    fs.writeFileSync(path.join(app.longformDataFolder(), 'videos.json'), JSON.stringify([{ id, folder, title: 'Cells', createdAt: new Date().toISOString() }]))
    const view = app.storyboardView(id)
    assert.deepEqual(view.chapters[0].shots.map((shot) => shot.threeD), [true, false, false])
  } finally {
    cleanup()
  }
})
