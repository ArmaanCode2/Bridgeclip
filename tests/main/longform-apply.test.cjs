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

test('Apply style replaces the video’s copy, keeps the old one, and puts images, voice and what follows out of date', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('old-look', 'Old')
    addStyle('new-look', 'New')
    const video = addVideo('First video', 'old-look')
    assert.deepEqual(app.apply.applyStyleChoices('new-look').map((entry) => [entry.title, entry.style]), [['First video', 'old-look']])

    const preview = app.apply.applyStylePreview('new-look', video.id)
    assert.equal(preview.refused, null)
    assert.equal(preview.keepsVoice, false)
    assert.deepEqual(preview.phases, ['Voice', 'Images', 'Sound', 'Review', 'Ending'])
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
    assert.deepEqual(outOfDate(saved), ['voice', 'images', 'sound', 'ch00', 'ch01', 'review', 'ending'])
    assert.deepEqual(fs.readdirSync(path.join(video.folder, '.work')).filter((name) => name.startsWith('style-incoming')), [])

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

test('a video with its own saved voice keeps it: Voice and Sound stay finished', async () => {
  const { app, addStyle, addVideo, project, cleanup } = workspace()
  try {
    addStyle('old-look', 'Old')
    addStyle('new-look', 'New')
    const video = addVideo('Own voice', 'old-look', { ownVoice: true })
    const preview = app.apply.applyStylePreview('new-look', video.id)
    assert.equal(preview.keepsVoice, true)
    assert.deepEqual(preview.phases, ['Images', 'Review', 'Ending'])
    await app.apply.applyStyleToVideo('new-look', video.id)
    assert.deepEqual(outOfDate(project(video)), ['images', 'ch00', 'ch01', 'review', 'ending'])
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
    assert.match(app.apply.applyStylePreview('new-look', making.id).refused, /still making its own new style/)
    await assert.rejects(app.apply.applyStyleToVideo('new-look', making.id), /still making its own new style/)
    assert.equal(project(making).style, 'own-style')

    const made = addVideo('Made', 'own-style', { newStyle: true })
    await app.apply.applyStyleToVideo('new-look', made.id)
    assert.equal(project(made).newStyle, false)
    assert.throws(() => app.apply.applyStylePreview('no-such-style', made.id))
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
  const { app, dir, storage, addStyle, cleanup } = workspace()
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
