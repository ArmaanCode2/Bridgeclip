'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// Long-form video links on the board and Apply style to a video (docs/LONGFORM_NEXT_PLAN.md Phase 9).
// No network: yt-dlp and the file download are replaced; ffmpeg and ffprobe are the engine's own.

const execFileAsync = promisify(execFile)
const PYTHON = path.join(ROOT, 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
const exe = (name) => path.join(ROOT, 'engine-bin', process.platform === 'win32' ? `${name}.exe` : name)
const CAN_RUN = fs.existsSync(PYTHON) && fs.existsSync(exe('ffmpeg')) && fs.existsSync(exe('ffprobe'))

const PHASES = ['research', 'style', 'script', 'storyboard', 'voice', 'images', 'sound', 'ch00', 'ch01', 'review', 'ending']

function workspace() {
  const { dir, cleanup } = tempDir('bridgeclip-apply-')
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(path.join(storage, 'styles'), { recursive: true })
  const before = process.env.ARMAAN_LONGFORM_ROOT
  process.env.ARMAAN_LONGFORM_ROOT = storage
  fs.mkdirSync(path.join(dir, 'userData'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'userData', 'settings.json'), JSON.stringify({ version: 6, openrouterApiKey: '', zernioApiKey: '', outputDirectory: path.join(dir, 'out'), pythonPath: PYTHON }))
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * as apply from './src/main/longform/apply-style'
    export * as refs from './src/main/longform/style-refs'
    export * as video from './src/main/longform/board-video'
    export * as busy from './src/main/longform/style-busy'
    export * as chat from './src/main/longform/style-chat'
    export * as styles from './src/main/longform/styles'
    export { longformDataFolder } from './src/main/longform/settings'
  `, { electron })

  /** A style in the library, with a voice clip, a kit and workspace folders that must not travel. */
  const addStyle = (name, title) => {
    const folder = path.join(storage, 'styles', name)
    for (const sub of ['voice', 'kit', '.chat', '.versions']) fs.mkdirSync(path.join(folder, sub), { recursive: true })
    fs.writeFileSync(path.join(folder, 'style.json'), JSON.stringify({ title, palette: {}, fonts: {} }))
    fs.writeFileSync(path.join(folder, 'voice', 'ref.wav'), `${name} voice`)
    fs.writeFileSync(path.join(folder, 'kit', 'kit.js'), `// ${name} kit\nwindow.KIT = (function () { var K = {}; return K; })();\n`)
    fs.writeFileSync(path.join(folder, '.chat', 'conversation.json'), '{}')
    return folder
  }
  const videos = []
  /** A finished video using `style`, with its own style copy; `ownVoice` gives it a saved voice. */
  const addVideo = (title, style, { ownVoice = false, newStyle = false, styleDone = true } = {}) => {
    const folder = path.join(storage, 'projects', title.toLowerCase().replace(/\W+/g, '-'))
    fs.mkdirSync(path.join(folder, 'style'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'style', 'style.json'), JSON.stringify({ title: `${style} copy` }))
    fs.mkdirSync(path.join(folder, 'video'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open' }, { id: 'ch01', title: 'One' }] }))
    if (ownVoice) {
      fs.mkdirSync(path.join(folder, 'voice'), { recursive: true })
      fs.writeFileSync(path.join(folder, 'voice', 'ref.wav'), 'own voice')
    }
    const phases = Object.fromEntries(PHASES.map((id) => [id, { status: id === 'style' && !styleDone ? 'pending' : 'done' }]))
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
      schema: 2, topic: title, slug: path.basename(folder), style, newStyle, autonomous: true, runMode: 'auto', youtube: { enabled: true },
      voice: ownVoice ? { voice: 'voice/ref.wav', preset: 'mine' } : { voice: 'style/voice/ref.wav', preset: null },
      approvals: {}, tasks: {}, phases
    }))
    const entry = { id: randomUUID(), folder, title, createdAt: new Date().toISOString() }
    videos.push(entry)
    fs.writeFileSync(path.join(app.longformDataFolder(), 'videos.json'), JSON.stringify(videos))
    return entry
  }
  const project = (video) => JSON.parse(fs.readFileSync(path.join(video.folder, 'project.json'), 'utf8'))
  return {
    app, dir, storage, addStyle, addVideo, project,
    cleanup: () => {
      if (before === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
      else process.env.ARMAAN_LONGFORM_ROOT = before
      cleanup()
    }
  }
}

const outOfDate = (project) => PHASES.filter((id) => project.phases[id]?.outOfDate === true)

test('Apply style replaces the video’s copy, keeps the old one, and puts the storyboard, images, voice and what follows out of date', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('old-look', 'Old')
    addStyle('new-look', 'New')
    const video = addVideo('First video', 'old-look')
    assert.deepEqual(app.apply.applyStyleChoices('new-look').map((entry) => [entry.title, entry.style]), [['First video', 'old-look']])

    const preview = await app.apply.applyStylePreview('new-look', video.id)
    assert.equal(preview.refused, null)
    assert.equal(preview.keepsVoice, false)
    assert.equal(preview.voiceSame, false)
    assert.equal(preview.kitWaiting, false)
    assert.deepEqual(preview.restarted, [])
    assert.deepEqual(preview.phases, ['Storyboard', 'Voice', 'Images', 'Sound', 'Review', 'Ending'])
    assert.equal(preview.chapters, 2)
    assert.equal(outOfDate(project(video)).length, 0, 'the preview changes nothing')

    const done = await app.apply.applyStyleToVideo('new-look', video.id)
    assert.equal(done.chapters, 2)
    const copy = path.join(video.folder, 'style')
    assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'style.json'), 'utf8')).title, 'New')
    assert.equal(fs.readFileSync(path.join(copy, 'voice', 'ref.wav'), 'utf8'), 'new-look voice')
    assert.equal(fs.existsSync(path.join(copy, '.chat')), false)
    assert.equal(fs.existsSync(path.join(copy, '.versions')), false)
    const previous = fs.readdirSync(path.join(video.folder, '.work', 'previous'))
    assert.equal(previous.length, 1)
    assert.equal(JSON.parse(fs.readFileSync(path.join(video.folder, '.work', 'previous', previous[0], 'style.json'), 'utf8')).title, 'old-look copy')
    assert.ok(fs.existsSync(path.join(video.folder, 'runner', 'style-kit.json')), 'the kit base is recorded')
    const saved = project(video)
    assert.equal(saved.style, 'new-look')
    assert.equal(saved.newStyle, false)
    assert.deepEqual(outOfDate(saved), ['storyboard', 'voice', 'images', 'sound', 'ch00', 'ch01', 'review', 'ending'])
    // Each is told on its next run to make everything again for the new style.
    assert.deepEqual(PHASES.filter((id) => saved.phases[id]?.styleRedo === true), ['storyboard', 'voice', 'images', 'sound', 'ch00', 'ch01', 'review', 'ending'])
    assert.equal(typeof saved.styleApplied, 'string')
    assert.deepEqual(fs.readdirSync(path.join(video.folder, '.work')).filter((name) => name.startsWith('style-incoming') || name === 'apply-style.json'), [])

    // A second check lists what is out of date, also what already was.
    assert.deepEqual((await app.apply.applyStylePreview('old-look', video.id)).phases, ['Storyboard', 'Voice', 'Images', 'Sound', 'Review', 'Ending'])
    // The same style again, file for file: nothing would change.
    assert.match((await app.apply.applyStylePreview('new-look', video.id)).refused, /exact copy of the style/)
    await assert.rejects(app.apply.applyStyleToVideo('new-look', video.id), /exact copy of the style/)

    // Only the last 3 old copies stay.
    for (let round = 0; round < 3; round++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      await app.apply.applyStyleToVideo(round % 2 ? 'new-look' : 'old-look', video.id)
    }
    assert.equal(fs.readdirSync(path.join(video.folder, '.work', 'previous')).length, 3)
  } finally {
    cleanup()
  }
})

test('a video with its own saved voice keeps it, and Voice stays finished', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('old-look', 'Old')
    addStyle('new-look', 'New')
    const video = addVideo('Own voice', 'old-look', { ownVoice: true })
    const preview = await app.apply.applyStylePreview('new-look', video.id)
    assert.equal(preview.keepsVoice, true)
    assert.deepEqual(preview.phases, ['Storyboard', 'Images', 'Sound', 'Review', 'Ending'])
    await app.apply.applyStyleToVideo('new-look', video.id)
    assert.deepEqual(outOfDate(project(video)), ['storyboard', 'images', 'sound', 'ch00', 'ch01', 'review', 'ending'])
    assert.equal(fs.readFileSync(path.join(video.folder, 'voice', 'ref.wav'), 'utf8'), 'own voice')
  } finally {
    cleanup()
  }
})

test('Apply is refused while the style is being changed and while a new style is still being made; a made one becomes a library style', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('new-look', 'New')
    const video = addVideo('Busy', 'new-look')
    app.busy.markStyleChatting('new-look', true)
    await assert.rejects(app.apply.applyStyleToVideo('new-look', video.id), /chat is changing this style/)
    app.busy.markStyleChatting('new-look', false)

    addStyle('own-style', 'Own')
    const making = addVideo('Making', 'own-style', { newStyle: true, styleDone: false })
    assert.match((await app.apply.applyStylePreview('new-look', making.id)).refused, /still making its own new style/)
    await assert.rejects(app.apply.applyStyleToVideo('new-look', making.id), /still making its own new style/)
    assert.equal(project(making).style, 'own-style')

    const made = addVideo('Made', 'own-style', { newStyle: true })
    await app.apply.applyStyleToVideo('new-look', made.id)
    assert.equal(project(made).newStyle, false)
    await assert.rejects(app.apply.applyStylePreview('no-such-style', made.id))
  } finally {
    cleanup()
  }
})

// ---- Video links --------------------------------------------------------------------------------------------

/** The engine's ffmpeg and ffprobe for real; yt-dlp answers from `fake`. */
function runner(fake) {
  return async (tool, args, options) => {
    if (tool === 'yt-dlp') return fake(args, options)
    const { stdout } = await execFileAsync(exe(tool), args, { timeout: options.timeout, signal: options.signal, windowsHide: true, encoding: 'utf8' })
    return stdout
  }
}

function sampleVideo(dir) {
  const file = path.join(dir, 'sample.mp4')
  execFileSync(exe('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=12:size=640x360:rate=10', '-pix_fmt', 'yuv420p', '-y', file])
  return file
}

/** A yt-dlp that knows one video: its details for --print, the sample file for a download. */
const youtube = (sample, details) => async (args) => {
  if (args.includes('--skip-download')) return JSON.stringify({ title: 'Me at the zoo', duration: 12, is_live: false, live_status: 'not_live', ...details }) + '\n'
  const out = args[args.indexOf('-o') + 1]
  if (sample) fs.copyFileSync(sample, out.replace('%(ext)s', 'mp4'))
  return ''
}

test('a YouTube link becomes 6 frames spread over the video, with the link and their times', { skip: !CAN_RUN && 'needs the engine’s Python, ffmpeg and ffprobe' }, async () => {
  const { app, dir, storage, addStyle, cleanup } = workspace()
  try {
    const sample = sampleVideo(dir)
    assert.equal(app.video.videoLinkKind('https://youtu.be/jNQXAC9IVRw'), 'youtube')
    assert.equal(app.video.videoLinkKind('https://example.com/clip.webm?x=1'), 'file')
    assert.equal(app.video.videoLinkKind('https://example.com/page'), null)

    const work = path.join(dir, 'work')
    fs.mkdirSync(work)
    let asked = []
    const found = await app.video.videoFrames('https://youtu.be/jNQXAC9IVRw', work, 6, undefined, runner(async (args, options) => { asked.push(args); return youtube(sample)(args, options) }))
    assert.equal(found.source, 'https://www.youtube.com/watch?v=jNQXAC9IVRw')
    assert.equal(found.title, 'Me at the zoo')
    assert.equal(found.frames.length, 6)
    assert.deepEqual(found.frames.map((frame) => frame.at.toFixed(1)), ['1.0', '3.0', '5.0', '7.0', '9.0', '11.0'])
    assert.ok(found.frames.every((frame) => frame.bytes[0] === 0xff && frame.bytes[1] === 0xd8), 'JPGs')
    for (const args of asked) {
      for (const flag of ['--ignore-config', '--no-playlist', '--no-cache-dir']) assert.ok(args.includes(flag), flag)
      assert.equal(args[args.indexOf('--use-extractors') + 1], 'youtube')
      // No proxy from the environment, and the bundled ffmpeg.
      assert.equal(args[args.indexOf('--proxy') + 1], '')
      assert.ok(args.includes('--ffmpeg-location'))
    }
    assert.ok(asked[1].includes('--max-filesize'))

    // Through the board: the frames are link pictures, the board is drawn, and the download is gone.
    addStyle('look', 'Look')
    const view = await app.refs.addBoardVideo('look', 'https://www.youtube.com/watch?v=jNQXAC9IVRw', runner(youtube(sample)))
    assert.equal(view.refs.length, 6)
    assert.ok(view.refs.every((ref) => ref.kind === 'link' && ref.source === 'https://www.youtube.com/watch?v=jNQXAC9IVRw'))
    assert.equal(view.refs[0].title, '0:01 · Me at the zoo')
    assert.ok(fs.existsSync(path.join(storage, 'styles', 'look', 'refs', 'inputs', 'board.png')))
    assert.deepEqual(fs.readdirSync(path.join(app.longformDataFolder(), 'style-work', 'look')), [])
  } finally {
    cleanup()
  }
})

test('live, too long, too large and disguised videos are refused, and a direct link is downloaded only from public addresses', { skip: !CAN_RUN && 'needs the engine’s Python, ffmpeg and ffprobe' }, async () => {
  const { app, dir, cleanup } = workspace()
  try {
    const sample = sampleVideo(dir)
    let round = 0
    const fresh = () => { const work = path.join(dir, `work-${round++}`); fs.mkdirSync(work); return work }
    const link = 'https://www.youtube.com/watch?v=jNQXAC9IVRw'
    await assert.rejects(app.video.videoFrames(link, fresh(), 6, undefined, runner(youtube(sample, { is_live: true }))), /Live and upcoming videos/)
    await assert.rejects(app.video.videoFrames(link, fresh(), 6, undefined, runner(youtube(sample, { duration: 3601 }))), /up to 60 minutes/)
    // --max-filesize skips a big file and still exits 0: nothing downloaded.
    await assert.rejects(app.video.videoFrames(link, fresh(), 6, undefined, runner(youtube(null))), /over 300 MB/)

    // A "video file" that is really a playlist pointing elsewhere is never handed to ffmpeg.
    const playlist = async (_url, file) => { fs.writeFileSync(file, '#EXTM3U\n#EXTINF:1,\nfile:///C:/Windows/win.ini\n') }
    await assert.rejects(app.video.videoFrames('https://example.com/clip.mp4', fresh(), 6, undefined, runner(async () => ''), playlist), /isn’t an MP4, MOV or WebM/)
    const copy = async (_url, file) => { fs.copyFileSync(sample, file) }
    const direct = await app.video.videoFrames('https://example.com/films/clip.mp4', fresh(), 3, undefined, runner(async () => ''), copy)
    assert.equal(direct.title, 'clip.mp4')
    assert.equal(direct.frames.length, 3)

    await assert.rejects(app.video.downloadVideoFile('http://127.0.0.1/clip.mp4', path.join(dir, 'x.mp4')), /Only public web addresses/)
    await assert.rejects(app.video.downloadVideoFile('http://192.168.1.4/clip.mp4', path.join(dir, 'x.mp4')), /Only public web addresses/)
  } finally {
    cleanup()
  }
})

test('the board must have room for the frames, one video link runs per style, and Stop stops it', { skip: !CAN_RUN && 'needs the engine’s Python, ffmpeg and ffprobe' }, async () => {
  const { app, storage, addStyle, cleanup } = workspace()
  try {
    addStyle('look', 'Look')
    const inputs = path.join(storage, 'styles', 'look', 'refs', 'inputs')
    fs.mkdirSync(inputs, { recursive: true })
    const full = Array.from({ length: 55 }, (_, index) => ({ id: index.toString(16).padStart(8, '0'), kind: 'image', name: `pic-${index.toString(16).padStart(8, '0')}.png`, source: null, title: null, colours: [], fonts: [], starred: false, addedAt: new Date().toISOString() }))
    fs.writeFileSync(path.join(inputs, 'board.json'), JSON.stringify(full))
    await assert.rejects(app.refs.addBoardVideo('look', 'https://youtu.be/jNQXAC9IVRw', runner(youtube(null))), /room for 5/)
    fs.writeFileSync(path.join(inputs, 'board.json'), '[]')

    // A yt-dlp that waits until it's stopped.
    const waiting = async (_args, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
    const first = app.refs.addBoardVideo('look', 'https://youtu.be/jNQXAC9IVRw', runner(waiting))
    await new Promise((resolve) => setTimeout(resolve, 50))
    await assert.rejects(app.refs.addBoardVideo('look', 'https://youtu.be/jNQXAC9IVRw', runner(waiting)), /already being read/)
    app.refs.stopBoardVideo('look')
    await assert.rejects(first, /^Error: Stopped\.$/)
    assert.deepEqual(fs.readdirSync(path.join(app.longformDataFolder(), 'style-work', 'look')), [])
    assert.equal(JSON.parse(fs.readFileSync(path.join(inputs, 'board.json'), 'utf8')).length, 0)
  } finally {
    cleanup()
  }
})

// ---- Review fixes (2026-11-23) ------------------------------------------------------------------------------

test('Script goes out of date when the characters differ, and the voice stays when it is the same', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    const next = addStyle('bolt-look', 'Bolt')
    fs.mkdirSync(path.join(next, 'characters', 'bolt', 'cut'), { recursive: true })
    fs.writeFileSync(path.join(next, 'characters', 'bolt', 'cut', 'idle.png'), 'bolt')
    const video = addVideo('Octo video', 'octo-look')
    fs.mkdirSync(path.join(video.folder, 'style', 'characters', 'octo', 'cut'), { recursive: true })
    fs.writeFileSync(path.join(video.folder, 'style', 'characters', 'octo', 'cut', 'idle.png'), 'octo')
    // The same voice clip as the style's.
    fs.mkdirSync(path.join(video.folder, 'style', 'voice'), { recursive: true })
    fs.writeFileSync(path.join(video.folder, 'style', 'voice', 'ref.wav'), 'bolt-look voice')

    const preview = await app.apply.applyStylePreview('bolt-look', video.id)
    assert.equal(preview.voiceSame, true)
    // Script, and everything after it: Voice too, since the narration follows the script.
    assert.deepEqual(preview.phases, ['Script', 'Storyboard', 'Voice', 'Images', 'Sound', 'Review', 'Ending'])
    await app.apply.applyStyleToVideo('bolt-look', video.id)
    const saved = project(video)
    assert.ok(outOfDate(saved).includes('script'))
    assert.equal(saved.approvals.script, null)
  } finally {
    cleanup()
  }
})

test('the voice stays when only the look changes and the voice clip is the same', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('new-look', 'New')
    const video = addVideo('Same voice', 'old-look')
    fs.mkdirSync(path.join(video.folder, 'style', 'voice'), { recursive: true })
    fs.writeFileSync(path.join(video.folder, 'style', 'voice', 'ref.wav'), 'new-look voice')
    const preview = await app.apply.applyStylePreview('new-look', video.id)
    assert.equal(preview.voiceSame, true)
    assert.deepEqual(preview.phases, ['Storyboard', 'Images', 'Sound', 'Review', 'Ending'])
    await app.apply.applyStyleToVideo('new-look', video.id)
    assert.equal(project(video).phases.voice.outOfDate, false)
  } finally {
    cleanup()
  }
})

test('unfinished phases lose their old-style work, so Continue and Keep can’t carry it on', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('new-look', 'New')
    const video = addVideo('Half done', 'old-look')
    const file = path.join(video.folder, 'project.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.phases.images = { status: 'interrupted', task: 'images', session: randomUUID() }
    raw.phases.ch01 = { status: 'blocked', task: 'animate', session: randomUUID(), rendered: true, scan: { verdict: 'glitch' }, reason: 'A flagged frame' }
    fs.writeFileSync(file, JSON.stringify(raw))

    const preview = await app.apply.applyStylePreview('new-look', video.id)
    assert.equal(preview.restarted.length, 2)
    assert.ok(preview.restarted.includes('Images'))
    await app.apply.applyStyleToVideo('new-look', video.id)
    const saved = project(video)
    for (const id of ['images', 'ch01']) {
      assert.equal(saved.phases[id].session, null, id)
      assert.equal(saved.phases[id].rendered, false, id)
      assert.equal(saved.phases[id].styleRedo, true, id)
    }
    assert.equal(saved.phases.ch01.scan, undefined)
  } finally {
    cleanup()
  }
})

test('Apply is refused while another video’s Style phase still makes the style, and for links in the style', async () => {
  const { app, addStyle, addVideo, cleanup } = workspace()
  try {
    addStyle('fresh-look', 'Fresh')
    // Its Style phase hasn't finished (paused on an image limit, stopped, or not started): the characters may be missing.
    addVideo('Maker', 'fresh-look', { newStyle: true, styleDone: false })
    const target = addVideo('Target', 'old-look')
    assert.match((await app.apply.applyStylePreview('fresh-look', target.id)).refused, /still being made/)
    await assert.rejects(app.apply.applyStyleToVideo('fresh-look', target.id), /still being made/)

    // A junction inside the style is never copied into a video.
    const linked = addStyle('linked-look', 'Linked')
    const outside = path.join(path.dirname(path.dirname(linked)), 'outside')
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'x')
    fs.symlinkSync(outside, path.join(linked, 'refs-link'), 'junction')
    assert.match((await app.apply.applyStylePreview('linked-look', target.id)).refused, /link to another folder/)
    await assert.rejects(app.apply.applyStyleToVideo('linked-look', target.id), /link to another folder/)
    assert.equal(fs.existsSync(path.join(target.folder, 'style', 'refs-link')), false)
  } finally {
    cleanup()
  }
})

test('the board stays out of a video’s copy, and kit pieces waiting to go back are warned about', async () => {
  const { app, addStyle, addVideo, cleanup } = workspace()
  try {
    const style = addStyle('new-look', 'New')
    fs.mkdirSync(path.join(style, 'refs', 'inputs'), { recursive: true })
    fs.writeFileSync(path.join(style, 'refs', 'inputs', 'board.json'), '[]')
    fs.writeFileSync(path.join(style, 'refs', 'style-sample.png'), 'sample')
    const video = addVideo('Kit video', 'old-look')
    fs.mkdirSync(path.join(video.folder, 'runner'), { recursive: true })
    fs.writeFileSync(path.join(video.folder, 'runner', 'style-kit.json'), JSON.stringify({ base: null, copied: null, pending: { reason: 'busy', chapter: 'ch01', at: new Date().toISOString() } }))
    assert.equal((await app.apply.applyStylePreview('new-look', video.id)).kitWaiting, true)
    await app.apply.applyStyleToVideo('new-look', video.id)
    assert.ok(fs.existsSync(path.join(video.folder, 'style', 'refs', 'style-sample.png')))
    assert.equal(fs.existsSync(path.join(video.folder, 'style', 'refs', 'inputs')), false)
  } finally {
    cleanup()
  }
})

test('at start, an Apply cut off before project.json was written is put back; a finished one is kept', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('new-look', 'New')
    const cut = addVideo('Cut off', 'old-look')
    // What a crash between the folder swap and the project write leaves: the new copy in style/, the old one in previous.
    const stamp = '2026-11-23T10-00-00-000Z'
    fs.mkdirSync(path.join(cut.folder, '.work', 'previous'), { recursive: true })
    fs.renameSync(path.join(cut.folder, 'style'), path.join(cut.folder, '.work', 'previous', `style-${stamp}`))
    fs.mkdirSync(path.join(cut.folder, 'style'))
    fs.writeFileSync(path.join(cut.folder, 'style', 'style.json'), JSON.stringify({ title: 'New' }))
    fs.writeFileSync(path.join(cut.folder, '.work', 'apply-style.json'), JSON.stringify({ stamp, style: 'new-look' }))
    assert.match((await app.apply.applyStylePreview('new-look', cut.id)).refused, /didn’t finish/)

    const finished = addVideo('Finished', 'old-look')
    await app.apply.applyStyleToVideo('new-look', finished.id)
    const finishedStamp = project(finished).styleApplied
    fs.writeFileSync(path.join(finished.folder, '.work', 'apply-style.json'), JSON.stringify({ stamp: finishedStamp, style: 'new-look' }))

    app.apply.recoverStyleApplies()
    assert.equal(JSON.parse(fs.readFileSync(path.join(cut.folder, 'style', 'style.json'), 'utf8')).title, 'old-look copy')
    assert.equal(project(cut).style, 'old-look')
    assert.equal(fs.existsSync(path.join(cut.folder, '.work', 'apply-style.json')), false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(finished.folder, 'style', 'style.json'), 'utf8')).title, 'New')
    assert.equal(fs.existsSync(path.join(finished.folder, '.work', 'apply-style.json')), false)
    assert.equal((await app.apply.applyStylePreview('new-look', cut.id)).refused, null)
  } finally {
    cleanup()
  }
})

test('Stop and the time limit end a tool with everything it started (yt-dlp.exe is a launcher)', async () => {
  const { app, dir, cleanup } = workspace()
  try {
    const pidFile = path.join(dir, 'grandchild.pid')
    const parent = path.join(dir, 'launcher.js')
    // Like engine-bin/yt-dlp.exe: it starts a child that does the work, and waits.
    const child = `require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`
    fs.writeFileSync(parent, [
      `const { spawn } = require('child_process')`,
      `spawn(process.execPath, ['-e', ${JSON.stringify(child)}, ${JSON.stringify(pidFile)}], { stdio: 'ignore' })`,
      `setInterval(() => {}, 1000)`
    ].join('\n'))
    const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
    const settle = async (check) => { for (let i = 0; i < 60 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 100)) }
    const started = () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').length > 0

    const controller = new AbortController()
    const running = app.video.runProcess(process.execPath, [parent], { timeout: 60_000, signal: controller.signal })
    await settle(started)
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'))
    assert.ok(alive(grandchild))
    controller.abort()
    await assert.rejects(running, (error) => error.name === 'AbortError')
    await settle(() => !alive(grandchild))
    assert.equal(alive(grandchild), false, 'the launcher’s child is gone too')

    fs.rmSync(pidFile)
    await assert.rejects(app.video.runProcess(process.execPath, [parent], { timeout: 1500 }), (error) => error.name === 'TimeoutError')
    await settle(started)
    const second = Number(fs.readFileSync(pidFile, 'utf8'))
    await settle(() => !alive(second))
    assert.equal(alive(second), false)

    // The tools get no proxy settings from BridgeClip's environment.
    process.env.HTTPS_PROXY = 'http://proxy.invalid:1'
    try { assert.equal(app.video.toolEnvironment().HTTPS_PROXY, undefined) } finally { delete process.env.HTTPS_PROXY }
    assert.equal(app.video.toolEnvironment().YTDLP_NO_PLUGINS, '1', 'no plugin code (BUG-309)')
  } finally {
    cleanup()
  }
})

test('the board is checked again before the frames go on: all of them or none', { skip: !CAN_RUN && 'needs the engine’s Python, ffmpeg and ffprobe' }, async () => {
  const { app, dir, storage, addStyle, cleanup } = workspace()
  try {
    const sample = sampleVideo(dir)
    addStyle('look', 'Look')
    const inputs = path.join(storage, 'styles', 'look', 'refs', 'inputs')
    fs.mkdirSync(inputs, { recursive: true })
    fs.writeFileSync(path.join(inputs, 'board.json'), '[]')
    const entries = (count) => Array.from({ length: count }, (_, index) => ({ id: index.toString(16).padStart(8, '0'), kind: 'image', name: `pic-${index.toString(16).padStart(8, '0')}.png`, source: null, title: null, colours: [], fonts: [], starred: false, addedAt: new Date().toISOString() }))
    let state = null
    // While the video downloads, the board fills to 57, and the style can't be deleted.
    const filling = async (args, options) => {
      if (!args.includes('--skip-download')) {
        state = app.refs.boardVideoState('look')
        assert.throws(() => app.styles.deleteStyle('look'), /video link is being read/)
        fs.writeFileSync(path.join(inputs, 'board.json'), JSON.stringify(entries(57)))
      }
      return youtube(sample)(args, options)
    }
    await assert.rejects(app.refs.addBoardVideo('look', 'https://youtu.be/jNQXAC9IVRw', runner(filling)), /board filled up/)
    assert.deepEqual(state, { running: true, stoppable: true })
    assert.equal(JSON.parse(fs.readFileSync(path.join(inputs, 'board.json'), 'utf8')).length, 57)
    assert.deepEqual(app.refs.boardVideoState('look'), { running: false, stoppable: false })
    assert.deepEqual(fs.readdirSync(path.join(app.longformDataFolder(), 'style-work', 'look')), [])
  } finally {
    cleanup()
  }
})

test('at start, board downloads a quit left behind are removed', async () => {
  const { app, cleanup } = workspace()
  try {
    const left = path.join(app.longformDataFolder(), 'style-work', 'look', 'video-0123456789ab')
    fs.mkdirSync(left, { recursive: true })
    fs.writeFileSync(path.join(left, 'source.mp4'), 'x')
    const other = path.join(app.longformDataFolder(), 'style-work', 'look', 'images.json')
    fs.writeFileSync(other, '{}')
    app.refs.sweepBoardVideoWork()
    for (let i = 0; i < 40 && fs.existsSync(left); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(fs.existsSync(left), false)
    assert.ok(fs.existsSync(other), 'only video-* download folders go')
  } finally {
    cleanup()
  }
})
