'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// docs/LONGFORM_SHORTS_PLAN.md Phase 2: vertical shorts of 30 s to 2 min. A project.json without `format` is a
// 16:9 video exactly as before; a vertical one needs skill 1.9.0 or newer, with both agy copies the same.

/** A storage folder with a "default" style, the skill at `version` and its two agy copies, and the runner loaded. */
function shortsApp(t, version = '1.10.0', copies = [version, version]) {
  const { dir, cleanup } = tempDir('bridgeclip-shorts-')
  const env = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ARMAAN_LONGFORM_ROOT: process.env.ARMAAN_LONGFORM_ROOT }
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(path.join(storage, 'styles', 'default'), { recursive: true })
  fs.writeFileSync(path.join(storage, 'styles', 'default', 'style.json'), '{}')
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  const copyDirs = [path.join(dir, '.gemini', 'skills', 'armaan-longform'), path.join(dir, '.gemini', 'antigravity', 'skills', 'armaan-longform')]
  const setVersions = (main, both) => {
    fs.mkdirSync(skill, { recursive: true })
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)')
    fs.writeFileSync(path.join(skill, 'VERSION'), `${main}\n`)
    copyDirs.forEach((copy, index) => {
      fs.mkdirSync(copy, { recursive: true })
      fs.writeFileSync(path.join(copy, 'VERSION'), `${both[index]}\n`)
    })
  }
  setVersions(version, copies)
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HOME: dir, USERPROFILE: dir, ARMAAN_LONGFORM_ROOT: storage })
  const refuse = (name) => () => { throw new Error(`nothing may start in this test: ${name}`) }
  const noProcess = { spawn: refuse('spawn'), exec: refuse('exec'), execFile: refuse('execFile'), execSync: refuse('execSync'), execFileSync: refuse('execFileSync'), spawnSync: refuse('spawnSync'), fork: refuse('fork') }
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * from './src/main/longform/runner'
    export { loadLongformSettings } from './src/main/longform/settings'
    export { youtubeView } from './src/main/longform/youtube-view'
    export { scriptView } from './src/main/longform/script'
    export { setCaptions } from './src/main/longform/captions'
  `, { electron, child_process: noProcess, 'node:child_process': noProcess })
  t.after(() => {
    try { app.stopLongformForQuit() } catch { /* nothing was started */ }
    for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    cleanup()
  })
  const models = app.loadLongformSettings().tasks
  const request = (fields) => ({ topic: 'Why octopuses taste with their arms', targetMinutes: 7, audience: '', angle: '', notes: '', style: 'default', newStyle: false, voice: null,
    researchMode: 'auto', runMode: 'phases', autonomous: false, youtube: false, models, ...fields })
  const project = (video) => JSON.parse(fs.readFileSync(path.join(video.folder, 'project.json'), 'utf8'))
  return { app, request, project, setVersions }
}

test('a video made without a format is a 16:9 video, exactly as before', async (t) => {
  const { app, request, project } = shortsApp(t, '1.8.0')
  const video = await app.createVideo(request({}))
  const file = project(video)
  assert.equal('format' in file, false, 'no format field is written for a 16:9 video')
  assert.deepEqual(file.output, { width: 1920, height: 1080, fps: 30 })
  assert.equal(file.targetMinutes, 7)
  assert.equal(video.format, 'landscape')
  assert.match(fs.readFileSync(path.join(video.folder, 'brief.md'), 'utf8'), /- Length: about 7 minutes\n/)
  // The 16:9 lengths are unchanged: whole minutes from 5 to 10, and nothing shorter.
  for (const minutes of [0.5, 4, 11, 6.5]) {
    await assert.rejects(app.createVideo(request({ targetMinutes: minutes })), /Choose a length between 5 and 10 minutes\./, String(minutes))
  }
  await assert.rejects(app.createVideo(request({ format: 'landscape', targetMinutes: 2 })), /between 5 and 10 minutes/)
  // A 16:9 video never checks the skill's version: 1.8.0 still runs it.
  app.startPhase(video.id, 'research')
  assert.equal(app.getVideo(video.id).phases.find((phase) => phase.id === 'research').status, 'queued')
})

test('a vertical short has its own lengths, a 1080×1920 frame and says so in its brief', async (t) => {
  const { app, request, project } = shortsApp(t)
  const video = await app.createVideo(request({ format: 'vertical', targetMinutes: 0.5 }))
  const file = project(video)
  assert.equal(file.format, 'vertical')
  assert.equal(file.targetMinutes, 0.5)
  assert.deepEqual(file.output, { width: 1080, height: 1920, fps: 30 })
  assert.equal(video.format, 'vertical')
  assert.equal(video.targetMinutes, 0.5)
  const brief = fs.readFileSync(path.join(video.folder, 'brief.md'), 'utf8')
  assert.match(brief, /- Format: vertical short \(9:16, 1080×1920\)\n/)
  assert.match(brief, /- Length: about 30 s\n/)
  for (const minutes of [0.75, 1, 1.5, 2]) assert.equal((await app.createVideo(request({ format: 'vertical', targetMinutes: minutes, topic: `Short ${minutes}` }))).targetMinutes, minutes)
  for (const minutes of [0.25, 3, 5, 1.25]) {
    await assert.rejects(app.createVideo(request({ format: 'vertical', targetMinutes: minutes })), /Choose a short’s length: 30 s, 45 s, 1 min, 1\.5 min or 2 min\./, String(minutes))
  }
  await assert.rejects(app.createVideo(request({ format: 'square' })), /Invalid video request/)
})

test('the silent tail after the last word is 2 s for a 16:9 video, as before, and 0.5 s for a short', () => {
  const voice = loadMain("export * from './src/main/longform/voice/chapters'")
  const words = [{ w: 'Hello', start: 0.2, end: 0.6, p: 'p01' }, { w: 'there', start: 0.7, end: 1.1, p: 'p01' }, { w: 'friend', start: 1.6, end: 2.0, p: 'p02' }]
  const chapters = [{ id: 'ch00', title: 'Cold open', paragraphs: ['p01'] }, { id: 'ch01', title: 'Next', paragraphs: ['p02'] }]
  const landscape = voice.chapterCuts(chapters, words, 2.1)
  assert.deepEqual(landscape.problems, [])
  assert.equal(landscape.file.chapters[1].tailSilence, 2)
  assert.equal(landscape.file.chapters.reduce((sum, cut) => sum + cut.frames, 0), Math.round((2.1 + 2) * 30))
  assert.match(landscape.file.note, /The last chapter adds a 2 s silent tail\./)
  const short = voice.chapterCuts(chapters, words, 2.1, 0.5)
  assert.deepEqual(short.problems, [])
  assert.equal(short.file.chapters[1].tailSilence, 0.5)
  assert.equal(short.file.chapters.reduce((sum, cut) => sum + cut.frames, 0), Math.round((2.1 + 0.5) * 30))
  assert.match(short.file.note, /The last chapter adds a 0\.5 s silent tail\./)
  // The voice task takes the tail from the project's format: only "vertical" gets the short one.
  assert.deepEqual(['vertical', undefined, 'landscape', 'square', null].map(voice.tailSilenceFor), [0.5, 2, 2, 2, 2])
  // A one-chapter short: ch00 is the cold open and the last chapter, so it carries the tail.
  const one = voice.chapterCuts([{ id: 'ch00', title: 'Cold open', paragraphs: ['p01', 'p02'] }], words, 2.1, 0.5)
  assert.deepEqual(one.problems, [])
  assert.equal(one.file.chapters.length, 1)
  assert.equal(one.file.chapters[0].tailSilence, 0.5)
  assert.equal(one.file.chapters[0].frames, Math.round((2.1 + 0.5) * 30))
})

test('Director review maps a drawn spot into the frame: 16:9 as before, a short with one scale and the picture centred', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-shorts-review-')
  t.after(cleanup)
  const { electron } = fakeElectron(dir)
  const review = loadMain("export { frameBox, tallBox, wideBox } from './src/main/longform/review-preview'", { electron })
  // 16:9: the iframe's own x and y scales, the formula Director review always used.
  const frame = { left: 40, top: 30, width: 960, height: 540 }
  const drawn = { x: 40 + 480, y: 30 + 270, w: 96, h: 54 }
  assert.deepEqual(review.wideBox(drawn, frame, 1920, 1080), { x: (drawn.x - 40) * 2, y: (drawn.y - 30) * 2, w: 192, h: 108 })
  // A rect a little off 16:9 keeps separate x and y scales, exactly as before (one scale would give other numbers).
  const off = { left: 10, top: 20, width: 961, height: 539 }
  const spot = { x: 10 + 500, y: 20 + 300, w: 50, h: 40 }
  const before = { x: 500 * (1920 / 961), y: 300 * (1080 / 539), w: 50 * (1920 / 961), h: 40 * (1080 / 539) }
  assert.deepEqual(review.wideBox(spot, off, 1920, 1080), before)
  assert.deepEqual(review.frameBox(spot, off, 1920, 1080), before, 'a wide picture goes through wideBox')
  assert.notDeepEqual(review.tallBox(spot, off, 1920, 1080), before)
  assert.deepEqual(review.frameBox({ x: 400, y: 225, w: 0, h: 0 }, { left: 0, top: 0, width: 800, height: 450 }, 1080, 1920), { x: 540, y: 960, w: 0, h: 0 }, 'a tall picture goes through tallBox')
  // A short whose iframe is exactly the picture: the centre is the centre, a 27×48 box is 108×192.
  assert.deepEqual(review.tallBox({ x: 100 + 135, y: 50 + 240, w: 27, h: 48 }, { left: 100, top: 50, width: 270, height: 480 }, 1080, 1920), { x: 540, y: 960, w: 108, h: 192 })
  // A short letterboxed in a wide iframe: the picture is 253.125 wide, centred, so its left edge is at 273.4375.
  const wide = { left: 0, top: 0, width: 800, height: 450 }
  assert.deepEqual(review.tallBox({ x: 400, y: 225, w: 0, h: 0 }, wide, 1080, 1920), { x: 540, y: 960, w: 0, h: 0 })
  assert.deepEqual(review.tallBox({ x: 273.4375, y: 0, w: 0, h: 0 }, wide, 1080, 1920), { x: 0, y: 0, w: 0, h: 0 })
})

/** A PNG's signature and IHDR chunk: enough for the size check, which reads only the header. */
function pngHeader(width, height) {
  const png = Buffer.alloc(33)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png, 0)
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)
  return png
}

test('YouTube files: a 16:9 video still needs chapters and a thumbnail; a short needs neither and shows its cover', async (t) => {
  const { app, request } = shortsApp(t)
  const upload = (video, files) => {
    const folder = path.join(video.folder, 'upload')
    fs.mkdirSync(folder, { recursive: true })
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), content)
  }
  const shared = {
    'title-options.md': '1. Octopus arms can taste\n', 'description.md': 'Each arm tastes what it touches.', 'tags.txt': 'octopus, ocean',
    'captions.srt': '1\n00:00:00,000 --> 00:00:01,500\nOctopus arms taste.\n', 'pinned-comment.md': 'Which arm tastes best?', 'checklist.md': '- [ ] Upload'
  }

  const landscape = await app.createVideo(request({ youtube: true }))
  upload(landscape, shared)
  let view = app.youtubeView(landscape.id)
  assert.equal(view.format, 'landscape')
  assert.ok(view.problems.includes('upload/ is missing chapters.txt'), view.problems.join(' | '))
  assert.ok(view.problems.includes('upload/ has no thumbnail'))
  upload(landscape, { 'chapters.txt': '00:00 Start\n', 'cover.png': pngHeader(1080, 1920) })
  view = app.youtubeView(landscape.id)
  assert.ok(view.problems.some((problem) => /chapters\.txt has 1 chapter; YouTube needs at least 3/.test(problem)))
  assert.equal(view.cover, null, 'a 16:9 video doesn’t read cover.png')

  // Made for an earlier cut (BUG-212): said first, and only while it is so.
  const projectFile = path.join(landscape.folder, 'project.json')
  const phases = (ending, review = {}) => {
    const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'))
    Object.assign(project.phases, { ending: { status: 'done', ...ending }, review: { status: 'done', ...review } })
    fs.writeFileSync(projectFile, JSON.stringify(project))
    return app.youtubeView(landscape.id).problems
  }
  assert.ok(!phases({}).some((problem) => /earlier version|was changed/.test(problem)))
  assert.match(phases({ outOfDate: true })[0], /from an earlier version of the video.*Redo Ending/)
  assert.match(phases({ outOfDate: true }, { outOfDate: true })[0], /Run Review again, then redo Ending/)
  assert.match(phases({ status: 'interrupted', outOfDate: true })[0], /from an earlier version/, 'a redo that was stopped left the old files')

  const short = await app.createVideo(request({ format: 'vertical', targetMinutes: 1, youtube: true, topic: 'Octopus arms, short' }))
  upload(short, shared)
  view = app.youtubeView(short.id)
  assert.equal(view.format, 'vertical')
  assert.deepEqual(view.problems, [], 'no chapters.txt and no thumbnail are fine for a Short')
  assert.equal(view.cover, null)
  assert.equal(view.chapters, null)
  upload(short, { 'cover.png': pngHeader(1080, 1920), 'chapters.txt': '00:00 Start\n' })
  view = app.youtubeView(short.id)
  assert.equal(view.cover.name, 'cover.png')
  assert.ok(view.cover.file)
  assert.equal(view.chapters, null, 'a Short has no chapters, so a stray chapters.txt is not shown or checked')
  assert.deepEqual(view.problems, [])
  upload(short, { 'cover.png': pngHeader(1280, 720) })
  assert.deepEqual(app.youtubeView(short.id).problems, ['cover.png is not 1080×1920'])
})

/** The New video form and the Projects list, rendered statically (no effects run). `frame` is what the kept form says (BUG-209). */
function renderLongform(frame = 'landscape') {
  const { buildSync } = require('esbuild')
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const bundled = buildSync({
    stdin: {
      contents: `export { NewVideoPage } from './src/renderer/longform/NewVideoPage';
        export { ProjectsPage } from './src/renderer/longform/ProjectsPage';
        export { CaptionsSwitch } from './src/renderer/longform/CaptionsSwitch';
        export { useLongformStore } from './src/renderer/longform/use-longform-store';
        export { useVideosStore } from './src/renderer/longform/use-videos-store';
        export { useDraftsStore, NEW_VIDEO_DRAFT } from './src/renderer/longform/use-drafts-store';
        export { lengthLabel } from './src/shared/longform-videos';`,
      resolveDir: path.resolve(__dirname, '..', '..'),
      loader: 'ts'
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', write: false,
    loader: { '.svg': 'dataurl', '.css': 'empty' },
    define: { __APP_VERSION__: JSON.stringify(require('../../package.json').version) }
  }).outputFiles[0].text
  globalThis.window = globalThis.window ?? { bridgeclip: {} }
  // The Frame control's onChange is kept, so a test can press it.
  const handlers = {}
  const runtime = require('react/jsx-runtime')
  const keep = (make) => (type, props, key) => {
    if (props && props.label === 'Frame' && typeof props.onChange === 'function') handlers.frame = props.onChange
    return make(type, props, key)
  }
  const jsxFor = { ...runtime, jsx: keep(runtime.jsx), jsxs: keep(runtime.jsxs) }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', bundled)(mod, mod.exports, (id) => (id === 'react/jsx-runtime' ? jsxFor : require(id)))
  if (frame === 'vertical') mod.exports.useDraftsStore.getState().keep(mod.exports.NEW_VIDEO_DRAFT, { format: 'vertical', minutes: '1' })
  const form = () => mod.exports.useDraftsStore.getState().drafts[mod.exports.NEW_VIDEO_DRAFT]
  // zustand 5 shows a store's initial state on a static render; for one render, its live state is shown instead.
  const html = (element) => {
    const real = React.useSyncExternalStore
    React.useSyncExternalStore = (subscribe, snapshot) => real(subscribe, snapshot, snapshot)
    try { return renderToStaticMarkup(element) } finally { React.useSyncExternalStore = real }
  }
  return { ...mod.exports, html, React, form, handlers }
}

test('the New video form offers a 16:9 video or a vertical short, each with its own lengths', () => {
  const landscape = renderLongform('landscape')
  const page = (app) => app.React.createElement(app.NewVideoPage, { onOpenVideo: () => {}, onOpenSettings: () => {} })
  let html = landscape.html(page(landscape))
  assert.match(html, /aria-label="Frame"/)
  assert.match(html, />16:9 video</)
  assert.match(html, />Vertical short</)
  assert.match(html, /aria-label="Length in minutes"/)
  for (const minutes of ['5', '6', '7', '8', '9', '10']) assert.match(html, new RegExp(`>${minutes}</`), minutes)
  assert.match(html, /aria-checked="true"[^>]*>7</, '7 minutes is chosen')
  assert.doesNotMatch(html, />30 s</)
  assert.doesNotMatch(html, /aria-label="Captions"/, 'a 16:9 video has no Captions switch')
  // Pressing Vertical short sets the frame and resets the length to 1 minute; pressing 16:9 back resets it to 7.
  landscape.handlers.frame('vertical')
  assert.deepEqual([landscape.form().format, landscape.form().minutes], ['vertical', '1'])
  assert.match(landscape.html(page(landscape)), /aria-checked="true"[^>]*>1 min</)
  landscape.handlers.frame('landscape')
  assert.equal(landscape.form(), undefined, 'as empty as at the start, so nothing is kept')
  assert.match(landscape.html(page(landscape)), /aria-checked="true"[^>]*>7</)

  const vertical = renderLongform('vertical')
  const copies = (version) => [{ dir: 'a', version, matches: version === '1.9.0' }, { dir: 'b', version, matches: version === '1.9.0' }]
  vertical.useLongformStore.setState({ skill: { found: true, dir: 'x', version: '1.8.0', copies: copies('1.8.0') } })
  html = vertical.html(page(vertical))
  for (const label of ['30 s', '45 s', '1 min', '1.5 min', '2 min']) assert.match(html, new RegExp(`>${label.replace('.', '\\.')}</`), label)
  assert.match(html, /aria-checked="true"[^>]*>1 min</, '1 minute is chosen')
  assert.match(html, /9:16, 1080×1920, for YouTube Shorts\./)
  assert.match(html, /role="switch" aria-checked="true" aria-label="Captions"/, 'a short has the Captions switch, on')
  // Captions are on, so the form asks for the skill that burns them in.
  assert.match(html, /Vertical shorts with captions need version 1\.10\.0 or newer of the armaan-longform skill \(installed: 1\.8\.0\)/)
  // The same rule as main: an agy copy that isn't the skill's version is shown too, before Create.
  vertical.useLongformStore.setState({ skill: { found: true, dir: 'x', version: '1.10.0', copies: [{ dir: 'a', version: '1.10.0', matches: true }, { dir: 'b', version: '1.9.0', matches: false }] } })
  assert.match(vertical.html(page(vertical)), /agy reads two copies of the skill/)
  vertical.useLongformStore.setState({ skill: { found: true, dir: 'x', version: '1.10.0', copies: [{ dir: 'a', version: '1.10.0', matches: true }, { dir: 'b', version: '1.10.0', matches: true }] } })
  assert.doesNotMatch(vertical.html(page(vertical)), /Shorts need the armaan-longform skill updated/, '1.10.0 is newer than 1.9.0')
  // A 16:9 video never shows it, whatever the skill.
  landscape.useLongformStore.setState({ skill: { found: true, dir: 'x', version: '1.8.0', copies: copies('1.8.0') } })
  assert.doesNotMatch(landscape.html(page(landscape)), /Shorts need/)
})

test('the video page’s Captions switch can change until Review starts, then is locked', () => {
  const app = renderLongform()
  const render = (reviewStarted) => app.html(app.React.createElement(app.CaptionsSwitch, { videoId: 'v', burn: true, reviewStarted }))
  let html = render(false)
  assert.doesNotMatch(html, /disabled/)
  assert.match(html, /Can change until the Review phase starts/)
  html = render(true)
  assert.match(html, /role="switch"[^>]*disabled/)
  assert.match(html, /The Review phase has started, and it is where captions are burned in/)
})

test('the Projects list says a short’s length in seconds or minutes and marks it as a short', () => {
  const app = renderLongform()
  const base = { title: '', topic: '', slug: '', folder: 'C:/x', folderExists: true, createdAt: '2026-12-16T09:00:00.000Z', runMode: 'phases', status: 'idle', phasesDone: 0, phasesTotal: 10, current: null }
  app.useVideosStore.setState({
    openVideoId: null,
    videos: [
      { ...base, id: 'a', title: 'A short', targetMinutes: 0.5, format: 'vertical' },
      { ...base, id: 'b', title: 'A video', targetMinutes: 7, format: 'landscape' }
    ]
  })
  const html = app.html(app.React.createElement(app.ProjectsPage, { onNavigate: () => {}, onOpenStyle: () => {} }))
  const rows = html.split('<li>').slice(1)
  assert.equal(rows.length, 2)
  assert.match(rows[0], />30 s</)
  assert.match(rows[0], />Short</)
  assert.match(rows[1], />7 min</)
  assert.doesNotMatch(rows[1], />Short</)
  assert.deepEqual([0.5, 0.75, 1, 1.5, 2, 7].map(app.lengthLabel), ['30 s', '45 s', '1 min', '1.5 min', '2 min', '7 min'])
})

const ENGINE_PYTHON = path.join(__dirname, '..', '..', 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3')

test('a chapter render is scanned at the video’s own shape: 240x135 for 16:9, as before, 135x240 for a short', { skip: !fs.existsSync(ENGINE_PYTHON) && 'needs the engine Python' }, async (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-shorts-scan-')
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  t.after(() => {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    cleanup()
  })
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HOME: dir, USERPROFILE: dir })
  // A stand-in frame_scan.py that prints the arguments it was given.
  const scripts = path.join(dir, 'claude', 'skills', 'armaan-longform', 'scripts')
  fs.mkdirSync(scripts, { recursive: true })
  fs.writeFileSync(path.join(scripts, 'frame_scan.py'), 'import json, sys\nprint("ARGS " + json.dumps(sys.argv[1:]))\n')
  const { electron } = fakeElectron(dir)
  fs.mkdirSync(path.join(dir, 'userData'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'userData', 'settings.json'), JSON.stringify({ version: 6, openrouterApiKey: '', zernioApiKey: '', outputDirectory: path.join(dir, 'out'), pythonPath: ENGINE_PYTHON }))
  const render = loadMain("export { scanChapterRender } from './src/main/longform/chapter-render'", { electron })
  const argsFor = async (format) => {
    const folder = path.join(dir, `video-${format ?? 'none'}`)
    fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
    fs.mkdirSync(path.join(folder, 'video'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch00.mp4'), 'render')
    fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'One', frames: 60 }] }))
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
      schema: 2, createdAt: '2026-11-21T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: format ? 1 : 5, style: 'default', ...(format ? { format } : {}),
      newStyle: false, autonomous: false, runMode: 'phases', youtube: { enabled: false }, models: {}, tasks: {}, approvals: {}, phases: {}
    }))
    const scan = await render.scanChapterRender(folder, 'ch00')
    const line = scan.detail.split('\n').find((text) => text.startsWith('ARGS '))
    assert.ok(line, scan.detail)
    return JSON.parse(line.slice(5))
  }
  assert.deepEqual(await argsFor(undefined), ['renders/chapters/ch00.mp4', '--frames', '60'])
  assert.deepEqual(await argsFor('vertical'), ['renders/chapters/ch00.mp4', '--frames', '60', '--size', '135x240'])
})

test('a vertical short needs skill 1.9.0 (1.10.0 with captions) and both agy copies the same, when it is made and before each phase', async (t) => {
  const { app, request, setVersions } = shortsApp(t, '1.8.0', ['1.8.0', '1.8.0'])
  const short = (fields) => request({ format: 'vertical', targetMinutes: 1, ...fields })
  const status = (video) => app.getVideo(video.id).phases.find((phase) => phase.id === 'research').status
  await assert.rejects(app.createVideo(short({ captions: false })), /Vertical shorts need version 1\.9\.0 or newer of the armaan-longform skill \(installed: 1\.8\.0\)\./)
  setVersions('1.9.0', ['1.9.0', '1.8.0'])
  await assert.rejects(app.createVideo(short({ captions: false })), /agy reads two copies of the skill/)
  setVersions('1.9.0', ['1.9.0', '1.9.0'])
  // Captions are on unless turned off, and burning them in needs 1.10.0.
  await assert.rejects(app.createVideo(short({})), /Vertical shorts with captions need version 1\.10\.0 or newer of the armaan-longform skill \(installed: 1\.9\.0\)\./)
  const plain = await app.createVideo(short({ captions: false, topic: 'A short without captions' }))
  setVersions('1.10.0', ['1.10.0', '1.10.0'])
  const captioned = await app.createVideo(short({ topic: 'A short with captions' }))
  // The skill went back after the shorts were made: a short that needs more than it has starts nothing.
  setVersions('1.9.0', ['1.9.0', '1.9.0'])
  assert.throws(() => app.startPhase(captioned.id, 'research'), /Vertical shorts with captions need version 1\.10\.0 or newer/)
  assert.equal(status(captioned), 'ready')
  app.startPhase(plain.id, 'research')
  assert.equal(status(plain), 'queued', '1.9.0 is enough for a short without captions')
  setVersions('1.10.0', ['1.10.0', '1.10.0'])
  app.startPhase(captioned.id, 'research')
  assert.equal(status(captioned), 'queued')
})

test('captions: on by default for a short, written to project.json and the brief, switchable until Review starts; never for 16:9', async (t) => {
  const { app, request, project, setVersions } = shortsApp(t)
  const brief = (video) => fs.readFileSync(path.join(video.folder, 'brief.md'), 'utf8')
  const on = await app.createVideo(request({ format: 'vertical', targetMinutes: 0.5, topic: 'Captions on' }))
  assert.deepEqual(project(on).captions, { burn: true })
  assert.equal(on.captions, true)
  assert.match(brief(on), /- Captions burned in: yes\n/)
  const off = await app.createVideo(request({ format: 'vertical', targetMinutes: 0.5, captions: false, topic: 'Captions off' }))
  assert.deepEqual(project(off).captions, { burn: false })
  assert.match(brief(off), /- Captions burned in: no\n/)
  const wide = await app.createVideo(request({ captions: true, topic: 'A 16:9 video' }))
  assert.equal('captions' in project(wide), false, 'a 16:9 video never gets captions, even when asked')
  assert.equal(wide.captions, null)
  assert.doesNotMatch(brief(wide), /Captions/)
  await assert.rejects(app.createVideo(request({ format: 'vertical', targetMinutes: 1, captions: 'yes', topic: 'Bad captions' })), /Invalid video request/)

  // The switch: off and on again while nothing runs; not for 16:9; not with a non-boolean.
  assert.equal((await app.setCaptions(on.id, false)).captions, false)
  assert.deepEqual(project(on).captions, { burn: false })
  assert.match(brief(on), /- Captions burned in: no\n/, 'the brief says the new setting')
  assert.equal((await app.setCaptions(on.id, true)).captions, true)
  await assert.rejects(app.setCaptions(wide.id, true), /only for vertical shorts/)
  await assert.rejects(app.setCaptions(on.id, 'off'), /Invalid captions setting/)
  // Turning them on needs a skill that burns them in; turning them off doesn't.
  setVersions('1.9.0', ['1.9.0', '1.9.0'])
  await assert.rejects(app.setCaptions(off.id, true), /with captions need version 1\.10\.0 .*Or turn the captions off: this version makes shorts without them\./)
  assert.equal((await app.setCaptions(on.id, false)).captions, false)
  setVersions('1.10.0', ['1.10.0', '1.10.0'])
  // Refused while a phase of the video is queued.
  app.startPhase(on.id, 'research')
  await assert.rejects(app.setCaptions(on.id, true), /Stop it first, then change the captions/)
  // A Review that never ran (refused at pickup, or stopped while queued) has no start time: the captions can still change.
  const save = (video, review) => {
    const file = project(video)
    file.phases.review = review
    fs.writeFileSync(path.join(video.folder, 'project.json'), JSON.stringify(file))
  }
  save(off, { status: 'blocked', reason: 'Vertical shorts with captions need version 1.10.0 or newer.' })
  assert.equal((await app.setCaptions(off.id, true)).captions, true)
  save(off, { status: 'interrupted', reason: 'Stopped before it started.' })
  assert.equal((await app.setCaptions(off.id, false)).captions, false)
  // Once Review has really started, whatever its result, they can't.
  save(off, { status: 'blocked', startedAt: '2026-12-16T10:00:00.000Z', reason: 'Loudness check failed.' })
  await assert.rejects(app.setCaptions(off.id, true), /The Review phase has started for this short/)
  assert.deepEqual(project(off).captions, { burn: false })
  // BUG-056(a): once a redo/style apply marks Review out of date, captions can change again.
  save(off, { status: 'done', startedAt: '2026-12-16T10:00:00.000Z', outOfDate: true })
  assert.equal((await app.setCaptions(off.id, true)).captions, true)
  // BUG-056(b): CRLF brief.md files are updated in place while preserving CRLF line endings.
  const briefPath = path.join(off.folder, 'brief.md')
  fs.writeFileSync(briefPath, '# Brief\r\n- Captions burned in: yes\r\n- Next: ok\r\n')
  assert.equal((await app.setCaptions(off.id, false)).captions, false)
  assert.equal(fs.readFileSync(briefPath, 'utf8'), '# Brief\r\n- Captions burned in: no\r\n- Next: ok\r\n')
})

test('slugify appends -video for Windows reserved device names (BUG-056)', (t) => {
  const dir = tempDir('bridgeclip-slug-')
  t.after(() => dir.cleanup())
  const { slugify } = loadMain("export { slugify } from './src/main/longform/videos'", { electron: fakeElectron(dir.dir).electron })
  assert.equal(slugify('CON!'), 'con-video')
  assert.equal(slugify('Nul?'), 'nul-video')
  assert.equal(slugify('COM¹'), 'com1-video')
  assert.equal(slugify('LPT0'), 'lpt0-video')
  assert.equal(slugify(''), 'video')
})

test('a short queued on skill 1.9.0 is refused when the runner gets to it on an older skill, before anything starts', async (t) => {
  const { app, request, project, setVersions } = shortsApp(t)
  const video = await app.createVideo(request({ format: 'vertical', targetMinutes: 1, captions: false }))
  app.startPhase(video.id, 'research')
  assert.equal(app.getVideo(video.id).phases.find((phase) => phase.id === 'research').status, 'queued')
  // The skill went back to 1.8.0 while the phase waited: the runner's own check (one-go chains, Continue, timers) refuses it.
  setVersions('1.8.0', ['1.8.0', '1.8.0'])
  app.startLongformRunner(() => null)
  let research = null
  for (let tries = 0; tries < 100 && research?.status !== 'blocked'; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    research = project(video).phases.research
  }
  assert.equal(research?.status, 'blocked')
  assert.match(research.reason, /Vertical shorts need version 1\.9\.0 or newer/, 'refused by the version check, not by a failed start')
})

test('the script’s spoken length uses the skill’s pace: 150 words a minute for 16:9, 165 for a short', async (t) => {
  const { app, request } = shortsApp(t)
  const words = Array.from({ length: 330 }, (_, i) => `word${i}`).join(' ')
  const script = `# Octopus arms\n\n## Cold open\n\n<!-- p01 -->\n${words}\n`
  const write = (video) => {
    fs.mkdirSync(path.join(video.folder, 'script'), { recursive: true })
    fs.writeFileSync(path.join(video.folder, 'script', 'script.md'), script)
  }
  const landscape = await app.createVideo(request({}))
  const short = await app.createVideo(request({ format: 'vertical', targetMinutes: 2, topic: 'Octopus arms, short' }))
  write(landscape)
  write(short)
  const wide = app.scriptView(landscape.id)
  const tall = app.scriptView(short.id)
  assert.equal(wide.words, 330)
  assert.deepEqual([wide.wordsPerMinute, wide.estimatedSeconds], [150, 132])
  assert.deepEqual([tall.wordsPerMinute, tall.estimatedSeconds], [165, 120], '330 words is exactly a 2-minute short')
})

test('a short keeps its frame through the runner’s writes, and a one-chapter script gives ch00, Review and Ending', async (t) => {
  const { app, request, project } = shortsApp(t)
  const video = await app.createVideo(request({ format: 'vertical', targetMinutes: 0.5, youtube: true }))
  app.startPhase(video.id, 'research')
  await app.setRunMode(video.id, 'one-go')
  const file = project(video)
  assert.equal(file.format, 'vertical', 'project.json still says vertical after the runner wrote it')
  assert.deepEqual(file.output, { width: 1080, height: 1920, fps: 30 })
  assert.equal(file.targetMinutes, 0.5)
  assert.equal(file.runMode, 'one-go', 'the run-mode write is in the file, so the file was rewritten')

  // A 30-second script has one ## heading, the cold open: one chapter phase, then Review and Ending.
  fs.mkdirSync(path.join(video.folder, 'script'), { recursive: true })
  fs.writeFileSync(path.join(video.folder, 'script', 'script.md'), '# Octopus arms\n\n## Cold open\n\nEach arm of an octopus can taste what it touches.\n')
  const ids = app.getVideo(video.id).phases.map((phase) => phase.id)
  const after = ids.slice(ids.indexOf('sound') + 1)
  assert.deepEqual(after, ['ch00', 'review', 'ending'])
  assert.equal(app.getVideo(video.id).phases.find((phase) => phase.id === 'ch00').kind, 'chapter')
})
