'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Long-form motion kit (docs/LONGFORM_NEXT_PLAN.md Phase 5): the first fill from a video's chapter kits,
// the catalog, and copying a video's kit back into the style only when nothing would be overwritten.

const KIT_CH00 = `window.KIT = (function () {
  var K = {};

  // ---- seeded random (mulberry32) ----
  K.rng = function (seed) { return function () { return 0.5; }; };

  // ---- idle bob (finite yoyo) ----
  K.bob = function (tl, el, t0, dur, amp, period, y0) {
    return tl;
  };

  // =====================================================================================
  // Chapter drawings go below this line: characters, props, silhouettes. They are the chapter's own and are not templates.
  // =====================================================================================

  return K;
})();
`

const KIT_CH01 = KIT_CH00.replace('  return K;', `  // ---- ch01 drawings ----

  K.door = function (mount, id, x, y, w, h) {
    return mount;
  };
  K.run = function (tl, sel, pts, t0, speed) { return tl; };

  // ---- characters: all poses stacked; cx = feet centre ----
  K.CHR = { pip: 1 };
  K.char = function (mount, id, who) { return K.CHR[who]; };

  // ---- purple fog: three soft bands ----
  K.FOG = [
    { x: -300, y: 620 },
    { x: 250, y: 780 }
  ];
  K.fog = function (tl, mount, id, dur, off) { return K.FOG; };

  // ---- ch01 drawings: a sliding door ----
  K.slide = function (mount) { return mount; };

  return K;`)

function workspace() {
  const { dir, cleanup } = tempDir('bridgeclip-kit-')
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(path.join(storage, 'styles'), { recursive: true })
  const before = process.env.ARMAAN_LONGFORM_ROOT
  process.env.ARMAAN_LONGFORM_ROOT = storage
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * as kit from './src/main/longform/style-kit'
    export * as chat from './src/main/longform/style-chat'
    export * as versions from './src/main/longform/style-versions'
    export * as busy from './src/main/longform/style-busy'
    export { longformDataFolder } from './src/main/longform/settings'
  `, { electron })
  const videos = []
  /** A video in BridgeClip's list that uses `style`, with chapter kits and, optionally, a style copy. */
  const addVideo = (style, title, chapters = {}) => {
    const folder = path.join(storage, 'projects', title.toLowerCase().replace(/\W+/g, '-'))
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({ topic: title, style, phases: {} }))
    for (const [chapter, js] of Object.entries(chapters)) {
      fs.mkdirSync(path.join(folder, 'video', chapter, 'assets', 'js'), { recursive: true })
      fs.writeFileSync(path.join(folder, 'video', chapter, 'assets', 'js', 'kit.js'), js)
    }
    const entry = { id: randomUUID(), folder, title, createdAt: new Date().toISOString() }
    videos.push(entry)
    fs.writeFileSync(path.join(app.longformDataFolder(), 'videos.json'), JSON.stringify(videos))
    return entry
  }
  /** What a new video's style copy does: copy the style (kit included) and record which kit it starts from. */
  const copyStyleInto = (style, video) => {
    fs.cpSync(path.join(storage, 'styles', style), path.join(video.folder, 'style'), { recursive: true, filter: (source) => !/[\\/]\.(chat|versions)([\\/]|$)/.test(source) })
    app.kit.recordKitBase(video.folder)
  }
  return {
    app, storage, addVideo, copyStyleInto,
    cleanup: () => {
      if (before === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
      else process.env.ARMAAN_LONGFORM_ROOT = before
      cleanup()
    }
  }
}

const read = (file) => fs.readFileSync(file, 'utf8')
const marker = (video) => JSON.parse(read(path.join(video.folder, 'runner', 'style-kit.json')))

/** A piece added to a video's kit by a chapter, with its catalog entry and a preview. */
function addPiece(video, name) {
  const kit = path.join(video.folder, 'style', 'kit')
  const js = read(path.join(kit, 'kit.js')).replace('  // =====', `  // ---- a ${name} card; settings: mount, id ----\n  K.${name} = function (mount, id) { return mount; };\n\n  // =====`)
  fs.writeFileSync(path.join(kit, 'kit.js'), js)
  fs.appendFileSync(path.join(kit, 'kit.md'), `\n## K.${name}\n- Use: a ${name} card\n- Settings: mount, id\n- Added in: ch02 of ${video.title}\n- Preview: previews/${name}.png\n`)
  fs.mkdirSync(path.join(kit, 'previews'), { recursive: true })
  fs.writeFileSync(path.join(kit, 'previews', `${name}.png`), Buffer.from('89504e470d0a1a0a', 'hex'))
}

test('the first fill copies the newest chapter kit and writes the catalog from its comments', async () => {
  const { app, storage, addVideo, cleanup } = workspace()
  try {
    app.chat.createStyle('warm', 'Warm')
    const video = addVideo('warm', 'Insulin', { ch00: KIT_CH00, ch01: KIT_CH01 })
    const other = addVideo('other', 'Other style', { ch00: KIT_CH00 })
    let view = app.kit.styleKit('warm')
    assert.equal(view.hasKit, false)
    assert.deepEqual(view.candidates.map((entry) => [entry.title, entry.chapters]), [['Insulin', 2]])

    const folder = path.join(storage, 'styles', 'warm')
    await app.versions.ensureBaseline(folder)
    view = await app.kit.fillStyleKit('warm', video.id, false)
    assert.equal(read(path.join(folder, 'kit', 'kit.js')), KIT_CH01)
    assert.deepEqual(view.pieces.map((piece) => piece.name), ['rng', 'bob', 'door', 'run', 'char', 'fog', 'slide'])
    const byName = Object.fromEntries(view.pieces.map((piece) => [piece.name, piece]))
    assert.equal(byName.rng.use, 'seeded random (mulberry32)')
    assert.equal(byName.bob.settings, 'tl, el, t0, dur, amp, period, y0')
    // A section heading describes no piece, and a piece without its own comment gets none.
    assert.equal(byName.door.use, '')
    assert.equal(byName.run.use, '')
    // A constant between a heading and its function keeps the heading; a section heading with a colon keeps its description.
    assert.equal(byName.char.use, 'characters: all poses stacked; cx = feet centre')
    assert.equal(byName.slide.use, 'a sliding door')
    assert.equal(byName.fog.use, 'purple fog: three soft bands')
    assert.equal(byName.rng.addedIn, 'ch00 of Insulin')
    assert.equal(byName.door.addedIn, 'ch01 of Insulin')
    assert.match(read(path.join(folder, 'kit', 'kit.md')), /^## K\.door\n- Use: \(not described yet\)\n- Settings: mount, id, x, y, w, h\n- Added in: ch01 of Insulin$/m)
    assert.match(app.versions.styleVersions(folder).versions.at(-1).message, /^Kit filled from “Insulin” \(7 pieces\)$/)

    // A kit the style already has is replaced only when confirmed.
    await assert.rejects(app.kit.fillStyleKit('warm', video.id, false), /already has a motion kit/)
    await app.kit.fillStyleKit('warm', video.id, true)
    // A video that uses another style can't fill this one.
    await assert.rejects(app.kit.fillStyleKit('warm', other.id, true), /doesn’t use this style/)
  } finally {
    cleanup()
  }
})

test('after a chapter, the video’s new pieces go into the style when its kit is still the one the video started from', async () => {
  const { app, storage, addVideo, copyStyleInto, cleanup } = workspace()
  try {
    app.chat.createStyle('warm', 'Warm')
    const source = addVideo('warm', 'Insulin', { ch00: KIT_CH00, ch01: KIT_CH01 })
    await app.kit.fillStyleKit('warm', source.id, false)
    const folder = path.join(storage, 'styles', 'warm')
    await app.versions.ensureBaseline(folder)
    const video = addVideo('warm', 'Sleep')
    copyStyleInto('warm', video)
    assert.match(marker(video).base, /^[0-9a-f]{64}$/)

    // Nothing new: nothing copied, no version.
    const versionsBefore = app.versions.styleVersions(folder).versions.length
    await app.kit.syncKitAfterChapter(video, 'ch00')
    assert.equal(app.versions.styleVersions(folder).versions.length, versionsBefore)

    // The task wrote a catalog with only its new piece: the style keeps the other pieces' sections.
    fs.writeFileSync(path.join(video.folder, 'style', 'kit', 'kit.md'), '# Motion kit\n')
    addPiece(video, 'badge')
    await app.kit.syncKitAfterChapter(video, 'ch02')
    assert.equal(read(path.join(folder, 'kit', 'kit.js')), read(path.join(video.folder, 'style', 'kit', 'kit.js')))
    const catalog = read(path.join(folder, 'kit', 'kit.md'))
    assert.match(catalog, /^## K\.rng\n- Use: seeded random/m)
    assert.match(catalog, /^## K\.badge\n- Use: a badge card/m)
    assert.ok(fs.existsSync(path.join(folder, 'kit', 'previews', 'badge.png')))
    assert.equal(app.versions.styleVersions(folder).versions.at(-1).message, 'Kit from “Sleep” ch02')
    // The record holds what the style holds now, and what the video's kit was when copied.
    assert.equal(marker(video).base, app.kit.kitHash(path.join(folder, 'kit')))
    assert.equal(marker(video).copied, app.kit.kitHash(path.join(video.folder, 'style', 'kit')))
    const afterCopy = app.versions.styleVersions(folder).versions.length
    await app.kit.syncKitAfterChapter(video, 'ch03')
    assert.equal(app.versions.styleVersions(folder).versions.length, afterCopy)
    assert.equal(marker(video).pending, null)

    // A later chapter whose kit lacks one of the style's pieces waits instead of dropping it.
    const videoJs = path.join(video.folder, 'style', 'kit', 'kit.js')
    fs.writeFileSync(videoJs, read(videoJs).replace(/ {2}K\.slide = function[^\n]*\n/, ''))
    await app.kit.syncKitAfterChapter(video, 'ch04')
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.slide/)
    assert.equal(marker(video).pending.reason, 'missing')
    assert.deepEqual(app.kit.styleKit('warm').pending[0].drops, ['slide'])
    const badge = app.kit.styleKit('warm').pieces.find((piece) => piece.name === 'badge')
    assert.equal(badge.use, 'a badge card')
    assert.equal(badge.addedIn, 'ch02 of Sleep')
    assert.ok(badge.preview, 'the preview is shown')
  } finally {
    cleanup()
  }
})

test('a vertical short’s kit stays in the short: never copied into the style, never offered to fill it (shorts plan D9)', async () => {
  const { app, storage, addVideo, copyStyleInto, cleanup } = workspace()
  try {
    app.chat.createStyle('warm', 'Warm')
    const source = addVideo('warm', 'Insulin', { ch00: KIT_CH00, ch01: KIT_CH01 })
    await app.kit.fillStyleKit('warm', source.id, false)
    const folder = path.join(storage, 'styles', 'warm')
    await app.versions.ensureBaseline(folder)
    const styleJs = read(path.join(folder, 'kit', 'kit.js'))
    const short = addVideo('warm', 'Short one', { ch00: KIT_CH00, ch01: KIT_CH01 })
    const projectFile = path.join(short.folder, 'project.json')
    fs.writeFileSync(projectFile, JSON.stringify({ ...JSON.parse(read(projectFile)), format: 'vertical' }))
    copyStyleInto('warm', short)

    const versionsBefore = app.versions.styleVersions(folder).versions.length
    addPiece(short, 'badge')
    await app.kit.syncKitAfterChapter(short, 'ch02')
    assert.equal(read(path.join(folder, 'kit', 'kit.js')), styleJs, 'the style’s kit is unchanged')
    assert.equal(app.versions.styleVersions(folder).versions.length, versionsBefore)
    assert.equal(marker(short).pending ?? null, null, 'nothing waits for the person either')
    const view = app.kit.styleKit('warm')
    assert.deepEqual(view.pending, [])
    assert.deepEqual(view.candidates.map((entry) => entry.title), ['Insulin'], 'a short is not offered to fill the kit')
    await assert.rejects(app.kit.fillStyleKit('warm', short.id, true), /A vertical short’s kit is sized for its tall frame/)
  } finally {
    cleanup()
  }
})

test('a style kit changed since the video started is never overwritten: the copy waits for the person', async () => {
  const { app, storage, addVideo, copyStyleInto, cleanup } = workspace()
  try {
    app.chat.createStyle('warm', 'Warm')
    const source = addVideo('warm', 'Insulin', { ch00: KIT_CH00, ch01: KIT_CH01 })
    await app.kit.fillStyleKit('warm', source.id, false)
    const folder = path.join(storage, 'styles', 'warm')
    const first = addVideo('warm', 'Sleep')
    const second = addVideo('warm', 'Hearts')
    copyStyleInto('warm', first)
    copyStyleInto('warm', second)

    addPiece(first, 'badge')
    await app.kit.syncKitAfterChapter(first, 'ch01')
    const afterFirst = read(path.join(folder, 'kit', 'kit.js'))
    assert.match(afterFirst, /K\.badge/)

    // The second video started from the older kit: its piece doesn't replace the first video's.
    addPiece(second, 'heart')
    await app.kit.syncKitAfterChapter(second, 'ch03')
    assert.equal(read(path.join(folder, 'kit', 'kit.js')), afterFirst)
    assert.deepEqual(marker(second).pending && [marker(second).pending.reason, marker(second).pending.chapter], ['changed', 'ch03'])
    const view = app.kit.styleKit('warm')
    assert.deepEqual(view.pending.map((entry) => [entry.title, entry.reason]), [['Hearts', 'changed']])

    // Using it would drop the first video's piece: refused until the person agrees to that.
    assert.deepEqual(view.pending[0].drops, ['badge'])
    await assert.rejects(app.kit.addVideoKitToStyle('warm', second.id, false), /doesn’t have 1 of the style’s pieces \(K\.badge\)/)
    assert.equal(read(path.join(folder, 'kit', 'kit.js')), afterFirst)
    // The person chooses: the second video's kit becomes the style's, and the wait ends.
    await app.kit.addVideoKitToStyle('warm', second.id, true)
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.heart/)
    assert.equal(marker(second).pending, null)
    assert.deepEqual(app.kit.styleKit('warm').pending, [])
  } finally {
    cleanup()
  }
})

test('the copy waits while the Style workspace holds the style, and a video with no record copies only into a style with no kit', async () => {
  const { app, storage, addVideo, copyStyleInto, cleanup } = workspace()
  try {
    app.chat.createStyle('warm', 'Warm')
    const source = addVideo('warm', 'Insulin', { ch00: KIT_CH00, ch01: KIT_CH01 })
    await app.kit.fillStyleKit('warm', source.id, false)
    const folder = path.join(storage, 'styles', 'warm')
    const video = addVideo('warm', 'Sleep')
    copyStyleInto('warm', video)
    addPiece(video, 'badge')
    app.busy.markStyleChatting('warm', true)
    await app.kit.syncKitAfterChapter(video, 'ch01')
    app.busy.markStyleChatting('warm', false)
    assert.doesNotMatch(read(path.join(folder, 'kit', 'kit.js')), /K\.badge/)
    assert.equal(marker(video).pending.reason, 'busy')
    // The next chapter tries again.
    await app.kit.syncKitAfterChapter(video, 'ch02')
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.badge/)
    assert.equal(marker(video).pending, null)

    // No record of the starting kit (a video made before Phase 5, or a new style's video).
    const old = addVideo('warm', 'Old')
    copyStyleInto('warm', old)
    fs.rmSync(path.join(old.folder, 'runner', 'style-kit.json'))
    addPiece(old, 'clock')
    await app.kit.syncKitAfterChapter(old, 'ch01')
    assert.doesNotMatch(read(path.join(folder, 'kit', 'kit.js')), /K\.clock/)
    assert.equal(marker(old).pending.reason, 'unknown')

    app.chat.createStyle('fresh', 'Fresh')
    const made = addVideo('fresh', 'New style video')
    copyStyleInto('fresh', made)
    fs.rmSync(path.join(made.folder, 'runner', 'style-kit.json'))
    fs.mkdirSync(path.join(made.folder, 'style', 'kit'), { recursive: true })
    fs.writeFileSync(path.join(made.folder, 'style', 'kit', 'kit.js'), KIT_CH00)
    await app.kit.syncKitAfterChapter(made, 'ch00')
    assert.equal(read(path.join(storage, 'styles', 'fresh', 'kit', 'kit.js')), KIT_CH00)
  } finally {
    cleanup()
  }
})

// ---- Engine folders beside kit.js (kit/<name>/, loaded as assets/js/<name>/) ----

const KIT_ENGINE = KIT_CH00.replace('  // =====', `  // ---- toon: one shot in the 3D world ----
  K.toon = function (id, o) { return import(new URL((o.base || "assets/js/toon3d/") + "world.js", document.baseURI).href); };

  // =====`)

/** A style whose kit draws with kit/toon3d, and a video that started from it. */
function engineWorkspace() {
  const space = workspace()
  space.app.chat.createStyle('toon', 'Toon')
  const folder = path.join(space.storage, 'styles', 'toon')
  const engine = path.join(folder, 'kit', 'toon3d')
  fs.mkdirSync(path.join(engine, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'kit', 'kit.js'), KIT_ENGINE)
  fs.writeFileSync(path.join(folder, 'kit', 'kit.md'), '# Motion kit\n')
  fs.writeFileSync(path.join(engine, 'world.js'), 'world 1')
  fs.writeFileSync(path.join(engine, 'lib', 'three.js'), 'three')
  // A tool folder kit.js never loads: it stays the style's own business.
  fs.mkdirSync(path.join(folder, 'kit', 'maptools'))
  fs.writeFileSync(path.join(folder, 'kit', 'maptools', 'render.py'), 'tool 1')
  const video = space.addVideo('toon', 'Sleep')
  space.copyStyleInto('toon', video)
  return { ...space, folder, engine, video, own: path.join(video.folder, 'style', 'kit', 'toon3d') }
}

test('an engine file a video added or changed comes into the style with its pieces, and can be undone', async () => {
  const { app, folder, engine, own, video, cleanup } = engineWorkspace()
  try {
    await app.versions.ensureBaseline(folder)
    assert.deepEqual(Object.keys(marker(video).engine).sort(), ['toon3d/lib/three.js', 'toon3d/world.js'])
    assert.equal(app.kit.kitWaiting(video.folder), false)
    addPiece(video, 'boat')
    fs.writeFileSync(path.join(own, 'boat.js'), 'boat')
    fs.writeFileSync(path.join(own, 'world.js'), 'world 1 and a boat')
    fs.writeFileSync(path.join(video.folder, 'style', 'kit', 'maptools', 'render.py'), 'tool 2')
    assert.equal(app.kit.kitWaiting(video.folder), true)
    await app.kit.syncKitAfterChapter(video, 'ch01')
    assert.equal(read(path.join(engine, 'boat.js')), 'boat')
    assert.equal(read(path.join(engine, 'world.js')), 'world 1 and a boat')
    assert.equal(read(path.join(folder, 'kit', 'maptools', 'render.py')), 'tool 1')
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.boat/)
    assert.equal(marker(video).pending, null)
    assert.equal(app.kit.kitWaiting(video.folder), false)

    // Only an engine file changed: it still comes over.
    fs.writeFileSync(path.join(own, 'boat.js'), 'a better boat')
    await app.kit.syncKitAfterChapter(video, 'ch02')
    assert.equal(read(path.join(engine, 'boat.js')), 'a better boat')

    const versions = app.versions.styleVersions(folder).versions
    await app.versions.restoreVersion(folder, versions[0].n)
    assert.equal(read(path.join(engine, 'world.js')), 'world 1')
  } finally {
    cleanup()
  }
})

test('an older video’s engine never replaces the style’s newer one, by itself or by the person’s choice', async () => {
  const { app, folder, engine, own, video, cleanup } = engineWorkspace()
  try {
    // The style's engine got better after the video started: a file changed, one is new, one is gone.
    fs.writeFileSync(path.join(engine, 'world.js'), 'world 2 with sunlight')
    fs.writeFileSync(path.join(engine, 'sunlight.js'), 'sun')
    fs.rmSync(path.join(engine, 'lib', 'three.js'))
    assert.equal(app.kit.kitWaiting(video.folder), false)
    addPiece(video, 'badge')
    await app.kit.syncKitAfterChapter(video, 'ch01')
    const improved = () => {
      assert.equal(read(path.join(engine, 'world.js')), 'world 2 with sunlight')
      assert.equal(read(path.join(engine, 'sunlight.js')), 'sun')
      assert.equal(fs.existsSync(path.join(engine, 'lib', 'three.js')), false)
    }
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.badge/)
    improved()

    // The style's kit.js changed too: the copy waits, and the button keeps the engine as well.
    fs.appendFileSync(path.join(folder, 'kit', 'kit.js'), '// changed\n')
    addPiece(video, 'card')
    await app.kit.syncKitAfterChapter(video, 'ch02')
    assert.equal(marker(video).pending.reason, 'changed')
    assert.deepEqual(app.kit.styleKit('toon').pending[0].keeps, [])
    await app.kit.addVideoKitToStyle('toon', video.id, false)
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.card/)
    improved()
    assert.equal(read(path.join(own, 'world.js')), 'world 1', 'the video’s own copy is never touched')
  } finally {
    cleanup()
  }
})

test('a video recorded before engines were kept doesn’t start waiting, and only fills what the style lacks', async () => {
  const { app, folder, engine, own, video, cleanup } = engineWorkspace()
  try {
    const file = path.join(video.folder, 'runner', 'style-kit.json')
    const old = marker(video)
    delete old.engine
    fs.writeFileSync(file, JSON.stringify(old))
    fs.writeFileSync(path.join(engine, 'world.js'), 'world 2')
    fs.writeFileSync(path.join(own, 'extra.js'), 'extra')
    assert.equal(app.kit.kitWaiting(video.folder), false)
    await app.kit.syncKitAfterChapter(video, 'ch01')
    assert.deepEqual(marker(video), old)
    assert.equal(fs.existsSync(path.join(engine, 'extra.js')), false)

    addPiece(video, 'badge')
    await app.kit.syncKitAfterChapter(video, 'ch02')
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.badge/)
    assert.equal(read(path.join(engine, 'world.js')), 'world 2')
    assert.equal(read(path.join(engine, 'extra.js')), 'extra')
    assert.equal(marker(video).pending, null)
    assert.ok(marker(video).engine['toon3d/world.js'])
  } finally {
    cleanup()
  }
})

test('an engine file both sides changed waits for the person, and the style keeps its own', async () => {
  const { app, folder, engine, own, video, cleanup } = engineWorkspace()
  try {
    fs.writeFileSync(path.join(engine, 'world.js'), 'world 2')
    fs.writeFileSync(path.join(own, 'world.js'), 'world 1 and a boat')
    addPiece(video, 'boat')
    await app.kit.syncKitAfterChapter(video, 'ch01')
    assert.equal(marker(video).pending.reason, 'changed')
    assert.doesNotMatch(read(path.join(folder, 'kit', 'kit.js')), /K\.boat/)
    assert.deepEqual(app.kit.styleKit('toon').pending[0].keeps, ['toon3d/world.js'])
    await app.kit.addVideoKitToStyle('toon', video.id, false)
    assert.match(read(path.join(folder, 'kit', 'kit.js')), /K\.boat/)
    assert.equal(read(path.join(engine, 'world.js')), 'world 2')
    assert.equal(app.kit.kitWaiting(video.folder), false)
    await app.kit.syncKitAfterChapter(video, 'ch02')
    assert.equal(marker(video).pending, null)
  } finally {
    cleanup()
  }
})

test('an engine folder that is a link is refused, and nothing is half copied', async () => {
  const { app, storage, folder, engine, own, video, cleanup } = engineWorkspace()
  try {
    const outside = path.join(storage, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'secret.js'), 'secret')
    fs.symlinkSync(outside, path.join(own, 'more'), 'junction')
    addPiece(video, 'badge')
    const before = read(path.join(folder, 'kit', 'kit.js'))
    await app.kit.syncKitAfterChapter(video, 'ch01')
    await assert.rejects(app.kit.addVideoKitToStyle('toon', video.id, false), /plain file|link/)
    assert.equal(read(path.join(folder, 'kit', 'kit.js')), before)
    assert.equal(fs.existsSync(path.join(engine, 'more')), false)

    // The style's own folder is a link: nothing is written through it.
    fs.rmSync(path.join(own, 'more'))
    fs.mkdirSync(path.join(own, 'more'))
    fs.writeFileSync(path.join(own, 'more', 'secret.js'), 'from the video')
    fs.symlinkSync(outside, path.join(engine, 'more'), 'junction')
    await app.kit.syncKitAfterChapter(video, 'ch02')
    assert.equal(read(path.join(outside, 'secret.js')), 'secret')
    assert.equal(read(path.join(folder, 'kit', 'kit.js')), before)
  } finally {
    cleanup()
  }
})

test('the first fill brings the engine folder the chapter’s kit loads', async () => {
  const { app, storage, addVideo, cleanup } = workspace()
  try {
    app.chat.createStyle('fresh', 'Fresh')
    const source = addVideo('fresh', 'Boats', { ch00: KIT_ENGINE })
    const js = path.join(source.folder, 'video', 'ch00', 'assets', 'js')
    for (const [name, text] of [['toon3d/world.js', 'world'], ['toon3d/lib/three.js', 'three'], ['other/x.js', 'x']]) {
      fs.mkdirSync(path.dirname(path.join(js, name)), { recursive: true })
      fs.writeFileSync(path.join(js, name), text)
    }
    await app.kit.fillStyleKit('fresh', source.id, false)
    const kit = path.join(storage, 'styles', 'fresh', 'kit')
    assert.equal(read(path.join(kit, 'toon3d', 'world.js')), 'world')
    assert.equal(read(path.join(kit, 'toon3d', 'lib', 'three.js')), 'three')
    assert.equal(fs.existsSync(path.join(kit, 'other')), false)

    // Filling again from an older chapter keeps the style's own engine files.
    fs.writeFileSync(path.join(kit, 'toon3d', 'world.js'), 'better world')
    await app.kit.fillStyleKit('fresh', source.id, true)
    assert.equal(read(path.join(kit, 'toon3d', 'world.js')), 'better world')
  } finally {
    cleanup()
  }
})

test('a piece the style has in a newer version is named before a video’s kit takes its place (BUG-262)', async () => {
  const { app, storage, addVideo, copyStyleInto, cleanup } = workspace()
  try {
    app.chat.createStyle('warm', 'Warm')
    const source = addVideo('warm', 'Insulin', { ch00: KIT_CH00, ch01: KIT_CH01 })
    await app.kit.fillStyleKit('warm', source.id, false)
    const js = path.join(storage, 'styles', 'warm', 'kit', 'kit.js')
    const video = addVideo('warm', 'Sleep')
    copyStyleInto('warm', video)
    // Only a comment and spacing differ: not another version.
    fs.writeFileSync(js, read(js).replace('  K.slide = function (mount) { return mount; };', '  // smoother\n\n  K.slide = function (mount) { return [mount, 1]; };').replace('  K.run =', '    K.run ='))
    addPiece(video, 'boat')
    await app.kit.syncKitAfterChapter(video, 'ch02')
    let view = app.kit.styleKit('warm')
    assert.deepEqual(view.pending.map(({ drops, replaces }) => ({ drops, replaces })), [{ drops: [], replaces: ['slide'] }])
    assert.deepEqual(view.candidates.map(({ title, drops, replaces }) => ({ title, drops, replaces })), [{ title: 'Insulin', drops: [], replaces: ['slide'] }], 'Fill again says it too')

    // The style's kit is as the video took it: what differs is the video's own newer work.
    copyStyleInto('warm', video)
    const own = path.join(video.folder, 'style', 'kit', 'kit.js')
    fs.writeFileSync(own, read(own).replace('return [mount, 1]', 'return [mount, 2]').replace(/ {2}K\.run = .*\n/, ''))
    await app.kit.syncKitAfterChapter(video, 'ch03')
    view = app.kit.styleKit('warm')
    assert.deepEqual(view.pending.map(({ reason, drops, replaces }) => ({ reason, drops, replaces })), [{ reason: 'missing', drops: ['run'], replaces: [] }])
  } finally {
    cleanup()
  }
})

test('a bracket in a comment or in text doesn’t hide a changed piece (BUG-262)', () => {
  const { app, storage, cleanup } = workspace()
  try {
    const mine = path.join(storage, 'mine')
    const theirs = path.join(storage, 'theirs')
    const kit = (size) => ['(function () {', '  K.dot = function (m) {', '    draw(m, ")"); // 1) first', '  };', '  K.line = function (m) {', `    draw(m, ${size});`, '  };', '})();', ''].join('\n')
    for (const [folder, size] of [[mine, 2], [theirs, 1]]) {
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, 'kit.js'), kit(size))
    }
    assert.deepEqual(app.kit.replacedPieces(mine, path.join(theirs, 'kit.js')), ['line'])
    assert.deepEqual(app.kit.replacedPieces(mine, path.join(mine, 'kit.js')), [])
  } finally {
    cleanup()
  }
})
