'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { randomUUID, createHash } = require('node:crypto')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Changing a video's music: the real mixer (engine/longform/change_music.py) on a six-second video, and
// Freesound's music search, previews and starter set against a pretend Freesound.

const ROOT = path.resolve(__dirname, '../..')
const exe = process.platform === 'win32' ? '.exe' : ''
const tool = (name) => (fs.existsSync(path.join(ROOT, 'engine-bin', name + exe)) ? path.join(ROOT, 'engine-bin', name + exe) : name)
const python = [path.join(ROOT, 'engine-venv', 'python.exe'), path.join(ROOT, 'engine-venv', 'bin', 'python3')].find((file) => fs.existsSync(file))
const ready = (() => {
  try {
    execFileSync(tool('ffmpeg'), ['-version'], { stdio: 'ignore' })
    return !!python && (execFileSync(python, ['-c', 'import numpy'], { stdio: 'ignore' }), true)
  } catch { return false }
})()
const mixer = { skip: ready ? false : 'needs the engine’s Python and ffmpeg' }

const SECONDS = 6
const SAMPLES = SECONDS * 48000
const ff = (...args) => execFileSync(tool('ffmpeg'), ['-v', 'error', '-y', ...args])
const read = (file) => fs.readFileSync(file, 'utf8')
const json = (file) => JSON.parse(read(file))
const stream = (file, map) => execFileSync(tool('ffmpeg'), ['-v', 'error', '-i', file, '-map', map, '-c', 'copy', '-f', 'md5', '-']).toString().trim()

/** How strong a tone is in a file, in dB. */
function tone(file, hz) {
  const raw = execFileSync(tool('ffmpeg'), ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', '-ac', '1', '-ar', '8000', '-'], { maxBuffer: 1e8 })
  const x = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4)
  let re = 0
  let im = 0
  for (let i = 0; i < x.length; i++) { re += x[i] * Math.cos(2 * Math.PI * hz * i / 8000); im += x[i] * Math.sin(2 * Math.PI * hz * i / 8000) }
  return 20 * Math.log10(Math.hypot(re, im) / x.length + 1e-9)
}

const OLD = { kind: 'music', id: 'fs-111', file: 'audio/music/fs-111.wav', title: 'Old Tune', author: 'Ann', source: 'https://freesound.org/people/Ann/sounds/111/', license: 'Creative Commons 0', edit: 'none' }
const DESCRIPTION = 'What a day.\n\nMUSIC AND SOUND\nMusic: "Old Tune" by Ann: https://freesound.org/s/111/\nPop by Bo: https://freesound.org/s/222/\n'

let master = null
/** One finished video, made once: picture, kept voice and effects, and the old tune (440 Hz) under them. */
function madeOnce() {
  if (master) return master
  const { dir } = tempDir('bridgeclip-music-made-')
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }))
  const at = (name) => path.join(dir, name)
  // Bursts of noise stand in for speech: they never match another take by accident.
  // `stray.wav` still has a second of sound that Review muted in the finished video.
  for (const [name, seed, muted] of [['voice.wav', 1, true], ['stray.wav', 1, false], ['other.wav', 2, true]]) {
    ff('-f', 'lavfi', '-i', `anoisesrc=d=${SECONDS}:r=48000:a=0.4:seed=${seed},tremolo=f=2:d=0.9,lowpass=f=3000${muted ? ",volume=0:enable='between(t,4,5)'" : ''}`, '-ac', '2', '-t', String(SECONDS), '-c:a', 'pcm_f32le', at(name))
  }
  ff('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(SECONDS), '-c:a', 'pcm_f32le', at('sfx.wav'))
  ff('-f', 'lavfi', '-i', 'sine=f=440:d=20', at('old.wav'))
  ff('-f', 'lavfi', '-i', 'sine=f=660:d=20', at('new.wav'))
  ff('-f', 'lavfi', '-i', 'sine=f=880:d=4', at('short.wav'))
  ff('-f', 'lavfi', '-i', `testsrc=s=160x90:r=30:d=${SECONDS}`, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-shortest', '-pix_fmt', 'yuv420p', at('silent.mp4'))
  const env = { ...process.env, PATH: `${path.join(ROOT, 'engine-bin')}${path.delimiter}${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: '1' }
  const run = (command, job) => {
    fs.writeFileSync(at('job.json'), JSON.stringify(job))
    execFileSync(python, [path.join(ROOT, 'engine', 'longform', 'change_music.py'), command, at('job.json')], { env })
  }
  run('mix', { work: dir, samples: SAMPLES, voice: at('voice.wav'), effects: at('sfx.wav'), master: at('master.wav'), preview: at('p.m4a'), music: { file: at('old.wav'), underVoiceLufs: -26, gapsLufs: -20, fadeInS: 0.3, fadeOutS: 1, gapFadeS: 0.3 } })
  run('export', { video: at('silent.mp4'), sound: at('master.wav'), out: at('final.mp4'), samples: SAMPLES })
  master = dir
  return dir
}

function workspace({ stems = 'voice.wav', review = 'done', mocks = {} } = {}) {
  const made = madeOnce()
  const { dir, cleanup } = tempDir('bridgeclip-music-')
  const storage = path.join(dir, 'storage')
  const library = path.join(storage, 'library', 'music')
  fs.mkdirSync(library, { recursive: true })
  const before = process.env.ARMAAN_LONGFORM_ROOT
  process.env.ARMAAN_LONGFORM_ROOT = storage
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * from './src/main/longform/change-music'
    export * as library from './src/main/longform/sound-library'
    export { reviewView } from './src/main/longform/review-view'
    export { musicJobs, stopMusicForQuit } from './src/main/longform/music-swap'
    export { longformDataFolder, setFreesoundKey } from './src/main/longform/settings'
  `, { electron, ...mocks })
  const track = (file, title, extra = {}) => ({ file, title, author: 'Cy', source: 'https://freesound.org/people/Cy/sounds/333/', license: 'Creative Commons 0', mood: ['calm'], bpm: null, duration: 20, ...extra })
  fs.copyFileSync(path.join(made, 'new.wav'), path.join(library, 'New Tune (1).wav'))
  fs.copyFileSync(path.join(made, 'short.wav'), path.join(library, 'short.wav'))
  fs.writeFileSync(path.join(library, 'index.json'), JSON.stringify([track('New Tune (1).wav', 'New Tune'), track('short.wav', 'Tiny loop'), track('gone.wav', 'Gone')]))

  const folder = path.join(storage, 'projects', 'clocks')
  const at = (...parts) => path.join(folder, ...parts)
  for (const name of ['audio/music', 'video', 'renders', 'upload', '.work/review']) fs.mkdirSync(at(name), { recursive: true })
  const phase = (status) => ({ status, startedAt: '2026-12-20T10:00:00.000Z', finishedAt: '2026-12-20T11:00:00.000Z', outOfDate: false })
  fs.writeFileSync(at('project.json'), JSON.stringify({ topic: 'Clocks', style: 'warm', phases: { sound: phase('done'), review: phase(review), ending: phase('done') }, approvals: { final: { at: '2026-12-20T12:00:00.000Z', by: 'user', note: '' } } }))
  fs.writeFileSync(at('video', 'chapters.json'), JSON.stringify({ fps: 30, chapters: [{ id: 'ch00', title: 'One', start: 0, end: 4, frames: 120 }, { id: 'ch01', title: 'Two', start: 4, end: 6, frames: 60 }] }))
  fs.writeFileSync(at('audio', 'cues.json'), JSON.stringify({ videoEnd: SECONDS, music: { file: OLD.file, start: 0, fileOffset: 3, fileLufs: -20, underVoiceLufs: -26, gapsLufs: -20, gainDbUnderVoice: -6, gainDbGaps: 0, fadeInS: 0.3, fadeOutS: 1, dips: [], chapterGaps: [], speechGaps: [{ from: 2, to: 3 }], notes: 'about the old one' }, sfx: [] }))
  fs.writeFileSync(at('audio', 'credits.json'), JSON.stringify([OLD, { kind: 'sfx', id: 'fs-222', file: 'audio/sfx/fs-222.wav', title: 'Pop', author: 'Bo', source: 'https://freesound.org/s/222/', license: 'Creative Commons 0', edit: 'none' }]))
  fs.writeFileSync(at('upload', 'description.md'), DESCRIPTION)
  fs.copyFileSync(path.join(made, 'old.wav'), at(OLD.file))
  if (review === 'done') fs.copyFileSync(path.join(made, 'final.mp4'), at('renders', 'final.mp4'))
  if (stems) { fs.copyFileSync(path.join(made, stems), at('.work', 'review', 'voice.wav')); fs.copyFileSync(path.join(made, 'sfx.wav'), at('.work', 'review', 'sfx.wav')) }
  const video = { id: randomUUID(), folder, title: 'Clocks', createdAt: new Date().toISOString() }
  fs.writeFileSync(path.join(app.longformDataFolder(), 'videos.json'), JSON.stringify([video]))
  /** Every file a change may touch, to prove nothing moved. */
  const snapshot = () => Object.fromEntries(['audio/cues.json', 'audio/credits.json', 'upload/description.md', 'renders/final.mp4', 'project.json'].map((name) => [name, fs.existsSync(at(name)) ? createHash('sha256').update(fs.readFileSync(at(name))).digest('hex') : null]))
  return {
    app, id: video.id, at, storage, snapshot, musicFiles: () => fs.readdirSync(at('audio', 'music')).sort(),
    cleanup: () => {
      if (before === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
      else process.env.ARMAAN_LONGFORM_ROOT = before
      cleanup()
    }
  }
}

test('new music goes under a finished video: heard first, same picture, and back again', mixer, async () => {
  const { app, id, at, snapshot, musicFiles, cleanup } = workspace()
  try {
    const start = app.videoMusicView(id)
    assert.deepEqual([start.mode, start.blocked, start.hasMusic, start.back, start.level], ['remix', null, true, null, 'normal'])
    const before = snapshot()
    const final = at('renders', 'final.mp4')
    const picture = stream(final, '0:v:0')
    const sound = stream(final, '0:a:0')

    const choice = { track: 'New Tune (1).wav', level: 'louder' }
    const preview = await app.previewMusic(id, choice)
    assert.deepEqual(snapshot(), before, 'listening changes nothing')
    assert.ok(tone(preview.file, 660) > tone(preview.file, 440) + 15)

    const changed = await app.changeMusic(id, choice, preview.id)
    assert.equal(changed.paste, null)
    assert.equal(stream(final, '0:v:0'), picture, 'the picture is the same stream')
    assert.ok(tone(final, 660) > tone(final, 440) + 15, 'the new tune is in, the old one is out')
    const cues = json(at('audio', 'cues.json'))
    assert.equal(cues.music.file, 'audio/music/New-Tune-1-.wav'.replace('-1-', '-1'))
    assert.ok(fs.existsSync(at(cues.music.file)))
    assert.deepEqual([cues.music.fileOffset, cues.music.underVoiceLufs, cues.music.gapsLufs, cues.music.pickedBy, cues.musicPickedBy], [0, -22, -16, 'user', 'user'])
    assert.ok(Math.abs(cues.music.fileLufs + cues.music.gainDbUnderVoice + 22) < 0.05)
    assert.deepEqual(cues.music.speechGaps, [{ from: 2, to: 3 }])
    assert.doesNotMatch(cues.music.notes, /old one/)
    const credits = json(at('audio', 'credits.json'))
    assert.deepEqual(credits.map((item) => item.title), ['Pop', 'New Tune'])
    assert.equal(read(at('upload', 'description.md')), DESCRIPTION.replace('Music: "Old Tune" by Ann: https://freesound.org/s/111/', 'Music: "New Tune" by Cy: https://freesound.org/people/Cy/sounds/333/'))
    assert.deepEqual([changed.music.current, changed.music.level, changed.music.back.title], ['New Tune (1).wav', 'louder', 'Old Tune'])
    assert.equal(json(at('project.json')).phases.review.outOfDate, false)
    const shown = (await app.reviewView(id)).final
    assert.ok(Math.abs(shown.lufs + 14) < 0.3 && shown.truePeak <= -1, `the Review page has the new sound’s numbers: ${shown.lufs}, ${shown.truePeak}`)
    assert.deepEqual(fs.readdirSync(at('.work', 'music')).sort(), ['back', 'numbers.json', 'replaced.json'], 'no scratch files stay')

    // Normal means the plan's own level, not louder than the last change.
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    assert.equal(json(at('audio', 'cues.json')).music.underVoiceLufs, -26)
    assert.deepEqual(musicFiles(), ['New-Tune-1.wav', 'fs-111.wav'], 'the same track is not copied twice')

    // Back twice: to the louder one, then forward again.
    const back = await app.musicBack(id)
    assert.equal(json(at('audio', 'cues.json')).music.underVoiceLufs, -22)
    assert.equal(stream(final, '0:v:0'), picture)
    assert.equal(back.music.back.title, 'New Tune')
    await app.musicBack(id)
    assert.equal(json(at('audio', 'cues.json')).music.underVoiceLufs, -26)
    assert.notEqual(stream(final, '0:a:0'), sound)
  } finally {
    cleanup()
  }
})

test('going back once restores the first sound, plan, credits and description exactly', mixer, async () => {
  const { app, id, at, cleanup } = workspace()
  try {
    const texts = ['audio/cues.json', 'audio/credits.json', 'upload/description.md'].map((name) => [name, read(at(name))])
    const sound = stream(at('renders', 'final.mp4'), '0:a:0')
    const none = await app.changeMusic(id, { track: null, level: 'normal' }, null)
    assert.equal(none.music.hasMusic, false)
    assert.equal(json(at('audio', 'cues.json')).music, null)
    assert.deepEqual(json(at('audio', 'credits.json')).map((item) => item.kind), ['sfx'])
    assert.doesNotMatch(read(at('upload', 'description.md')), /^Music:/m)
    assert.ok(tone(at('renders', 'final.mp4'), 440) < -60)
    await app.musicBack(id)
    for (const [name, text] of texts) assert.equal(read(at(name)), text, name)
    assert.equal(stream(at('renders', 'final.mp4'), '0:a:0'), sound)

    // A description the person edited since stays theirs.
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    fs.appendFileSync(at('upload', 'description.md'), 'My own line\n')
    const back = await app.musicBack(id)
    assert.equal(read(at('upload', 'description.md')), `${DESCRIPTION.replace('https://freesound.org/s/111/', OLD.source)}My own line\n`, 'their words stay, and the credit goes back with the music')
    assert.equal(back.paste, null)
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    fs.writeFileSync(at('upload', 'description.md'), 'All mine now')
    assert.equal((await app.musicBack(id)).paste, 'Music: "Old Tune" by Ann: https://freesound.org/people/Ann/sounds/111/')
    assert.equal(read(at('upload', 'description.md')), 'All mine now')
  } finally {
    cleanup()
  }
})

test('a short track repeats to the end, and the plan keeps it as one file Review can read', mixer, async () => {
  const { app, id, at, storage, cleanup } = workspace()
  try {
    await app.changeMusic(id, { track: 'short.wav', level: 'normal' }, null)
    const music = json(at('audio', 'cues.json')).music
    assert.equal(music.file, 'audio/music/short-loop.flac')
    const raw = execFileSync(tool('ffmpeg'), ['-v', 'error', '-i', at(music.file), '-f', 's16le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 1e8 })
    assert.equal(raw.length / 2, SAMPLES)
    assert.equal(app.videoMusicView(id).current, 'short.wav')

    // A track put in by hand under another name is still recognised by its Freesound number.
    const index = path.join(storage, 'library', 'music', 'index.json')
    fs.writeFileSync(index, JSON.stringify([...json(index), { file: '111__ann__old.wav', title: 'Old', author: '', source: '', license: '', mood: [], bpm: null, duration: 5 }, { file: '4567__ann__loop.wav', title: 'By name', author: '', source: '', license: '', mood: [], bpm: null, duration: 5 }]))
    const cues = json(at('audio', 'cues.json'))
    fs.writeFileSync(at('audio', 'cues.json'), JSON.stringify({ ...cues, music: { ...cues.music, libraryTrack: undefined, file: 'audio/music/4567-renamed.wav' } }))
    fs.writeFileSync(at('audio', 'credits.json'), '[]')
    assert.equal(app.videoMusicView(id).current, '4567__ann__loop.wav')
    fs.writeFileSync(at('audio', 'credits.json'), JSON.stringify([{ kind: 'music', source: 'https://freesound.org/s/333/' }]))
    assert.equal(app.videoMusicView(id).current, 'New Tune (1).wav')
  } finally {
    cleanup()
  }
})

test('without the kept voice, or with one the video doesn’t have, the plan changes and Review has to run again', mixer, async () => {
  for (const stems of [null, 'other.wav', 'stray.wav']) {
    const { app, id, at, snapshot, cleanup } = workspace({ stems })
    try {
      const before = snapshot()
      if (stems) {
        assert.equal(app.videoMusicView(id).mode, 'remix')
        await assert.rejects(app.previewMusic(id, { track: 'New Tune (1).wav', level: 'normal' }), /isn’t the one in the finished video/)
        assert.deepEqual(snapshot(), before)
      }
      const view = app.videoMusicView(id)
      assert.equal(view.mode, 'review')
      assert.ok(view.reason)
      await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
      const project = json(at('project.json'))
      assert.equal(project.phases.review.outOfDate, true)
      assert.equal(project.phases.review.inputsChanged, true, 'Review is told to make its work again')
      assert.equal(project.phases.ending.outOfDate, false)
      assert.equal(project.approvals.final, null)
      assert.equal(snapshot()['renders/final.mp4'], before['renders/final.mp4'])
      assert.equal(json(at('audio', 'cues.json')).music.libraryTrack, 'New Tune (1).wav')
      assert.equal(app.videoMusicView(id).mode, 'plan')
    } finally {
      cleanup()
    }
  }
})

test('before Review, only the plan changes', mixer, async () => {
  const { app, id, at, cleanup } = workspace({ review: 'pending', stems: null })
  try {
    assert.equal(app.videoMusicView(id).mode, 'plan')
    await assert.rejects(app.previewMusic(id, { track: null, level: 'normal' }), /no finished sound/)
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'quieter' }, null)
    assert.equal(json(at('audio', 'cues.json')).music.underVoiceLufs, -31)
    assert.equal(json(at('project.json')).phases.review.status, 'pending')
    // A Review that stopped part-way starts again, or it could finish with the old mix.
    const project = json(at('project.json'))
    Object.assign(project.phases.review, { status: 'blocked', session: 'old-session', reason: 'x' })
    fs.writeFileSync(at('project.json'), JSON.stringify(project))
    await app.changeMusic(id, { track: null, level: 'normal' }, null)
    const { review } = json(at('project.json')).phases
    assert.deepEqual([review.status, review.session ?? null, review.inputsChanged], ['interrupted', null, true])
    assert.match(review.reason, /other music/)
    assert.equal(fs.existsSync(at('renders', 'final.mp4')), false)
    fs.rmSync(at('audio', 'cues.json'))
    assert.match(app.videoMusicView(id).blocked, /Sound phase/)
    await assert.rejects(app.changeMusic(id, { track: null, level: 'normal' }, null), /Sound phase/)
  } finally {
    cleanup()
  }
})

test('the voice check hears a removed low thud under crisp music, and passes the right tracks', mixer, () => {
  const script = `
import sys, numpy as np
sys.path.insert(0, sys.argv[1])
import change_music as c
SR, n = c.SR, c.SR * 20
rng = np.random.default_rng(5); t = np.arange(n) / SR
voice = rng.normal(size=n); voice = np.convolve(voice, np.ones(12) / 12, 'same') * (0.5 + 0.5 * np.sin(2 * np.pi * 2 * t)) * 0.4
voice[8 * SR:11 * SR] = 0
thud = np.zeros(n); k = np.arange(SR) / SR; thud[9 * SR:10 * SR] = 0.5 * np.sin(2 * np.pi * 80 * k) * np.exp(-3 * k)
hats = np.diff(rng.normal(size=n), prepend=0) * np.exp(-((t * 4) % 1) * 12) * 0.12
pad = 0.12 * np.sin(2 * np.pi * 70 * t) + 0.08 * np.sin(2 * np.pi * 105 * t)
two = lambda x: np.repeat(x[:, None], 2, 1).astype(np.float32)
for music in (hats, pad, hats + pad):
    print(c.same_voice(two(1.3 * (voice + thud + music)), two(voice), two(thud)), c.same_voice(two(1.3 * (voice + music)), two(voice), two(thud)), c.same_voice(two(1.3 * (voice + 0.25 * thud + music)), two(voice), two(thud)))
`
  const said = execFileSync(python, ['-c', script, path.join(ROOT, 'engine', 'longform')], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }).toString().trim().split(/\r?\n/)
  assert.deepEqual(said, Array(3).fill('True False False'))
})

test('with the video’s own music known, the voice check hears a removed chime in its key and refuses nothing wrongly', mixer, () => {
  const script = `
import sys, os, numpy as np
sys.path.insert(0, sys.argv[1])
import change_music as c
SR, n = c.SR, c.SR * 12
rng = np.random.default_rng(3); t = np.arange(n) / SR
two = lambda x: np.repeat(x[:, None], 2, 1).astype(np.float32)
voice = np.convolve(rng.normal(size=n), np.ones(12) / 12, 'same') * 0.4 * ((t % 4) < 2.6)
music = sum(0.06 * np.sin(2 * np.pi * hz * t) for hz in (220, 277.18, 329.63, 440)) * (0.6 + 0.4 * np.sin(2 * np.pi * 0.4 * t))
chime = np.zeros(n); k = np.arange(SR) / SR
for at in (3, 7, 11):
    chime[int(at * SR):int(at * SR) + SR][:n - int(at * SR)] += 0.09 * np.sin(2 * np.pi * 440 * k) * np.exp(-4 * k)
gone = chime.copy(); gone[7 * SR:8 * SR] = 0
known = [(two(0.5 * music), 0), (two(music[2 * SR:]), 2 * SR)]
for heard in (voice + chime + music, voice + gone + music, music + np.roll(voice, SR) + chime):
    print(c.same_voice(two(1.3 * heard), two(voice), two(chime), known), end=' ')
work = sys.argv[2]
c.ffmpeg(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=300:d=90', os.path.join(work, 'long.wav')])
music, bed, facts = c.prepared({'work': work, 'samples': 4 * SR, 'music': {'file': os.path.join(work, 'long.wav'), 'startS': 1, 'underVoiceLufs': -26, 'gapsLufs': -20}})
print(bed.looped, round(os.path.getsize(os.path.join(work, 'track.f32')) / 8 / SR, 1))
`
  const { dir, cleanup } = tempDir('bridgeclip-voice-check-')
  const env = { ...process.env, PATH: `${path.join(ROOT, 'engine-bin')}${path.delimiter}${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: '1' }
  const said = execFileSync(python, ['-c', script, path.join(ROOT, 'engine', 'longform'), dir], { env }).toString().trim()
  cleanup()
  // Only the four seconds the video plays are read of a longer track, and one more.
  assert.equal(said, 'True False False False 4.0')
})

test('what Review wrote down about the kept tracks is believed only for the very same sound', mixer, async () => {
  // This voice still has a second Review muted, so listening alone would refuse it.
  const { app, id, at, cleanup } = workspace({ stems: 'stray.wav' })
  try {
    const md5 = (file) => createHash('md5').update(fs.readFileSync(file)).digest('hex')
    const proof = { sound: 'MD5=0', voice: md5(at('.work', 'review', 'voice.wav')), effects: md5(at('.work', 'review', 'sfx.wav')) }
    const kept = at('.work', 'review', 'kept.json')
    fs.writeFileSync(kept, JSON.stringify({ ...proof, sound: stream(at('renders', 'final.mp4'), '0:a:0') }))
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    assert.deepEqual(json(kept), { ...proof, sound: stream(at('renders', 'final.mp4'), '0:a:0') }, 'it follows the change')
    await app.musicBack(id)
    assert.equal(json(kept).sound, stream(at('renders', 'final.mp4'), '0:a:0'), 'and the way back')
    fs.writeFileSync(kept, JSON.stringify(proof))
    await assert.rejects(app.changeMusic(id, { track: 'New Tune (1).wav', level: 'louder' }, null), /isn’t the one in the finished video/)
  } finally { cleanup() }
})

test('the way back survives a file held open, and words written while the music was being changed stay', mixer, async () => {
  const real = require('node:fs/promises')
  let block = true
  const held = async (from, to) => { if (block && path.basename(to) === 'back') throw Object.assign(new Error('held'), { code: 'EPERM' }); return real.rename(from, to) }
  const { app, id, at, cleanup } = workspace({ mocks: { 'fs/promises': { ...real, rename: held } } })
  try {
    const cues = read(at('audio', 'cues.json'))
    const change = app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    const music = at('.work', 'music')
    const exporting = () => fs.existsSync(music) && fs.readdirSync(music).some((name) => fs.existsSync(path.join(music, name, 'export.json')))
    for (let n = 0; n < 2000 && !exporting(); n++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(exporting())
    fs.appendFileSync(at('upload', 'description.md'), '\nMy own words.\n')
    const changed = await change
    const now = read(at('upload', 'description.md'))
    assert.ok(now.includes('My own words.') && now.includes('New Tune') && !now.includes('Old Tune'), now)
    assert.equal(changed.music.back, null)
    assert.ok(fs.existsSync(path.join(music, 'back-next', 'sound.m4a')), 'it is kept until it can be moved')
    // Also what a start-up finds when BridgeClip closed right after the video was replaced.
    block = false
    await app.tidyVideoMusic()
    assert.equal(app.videoMusicView(id).back?.title, 'Old Tune')
    await app.musicBack(id)
    assert.equal(read(at('audio', 'cues.json')), cues)
    assert.ok(read(at('upload', 'description.md')).includes('My own words.'))
  } finally { cleanup() }
})

test('a failure at the last step leaves every file as it was', mixer, async () => {
  const real = require('node:fs/promises')
  let block = true
  const { app, id, at, snapshot, musicFiles, cleanup } = workspace({ mocks: { 'fs/promises': { ...real, rename: async (from, to) => { if (block && to.endsWith('final.mp4')) throw Object.assign(new Error('disk'), { code: 'EIO' }); return real.rename(from, to) } } } })
  try {
    const before = snapshot()
    await assert.rejects(app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null), /disk/)
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(musicFiles(), ['fs-111.wav'])
    assert.equal(app.videoMusicView(id).back, null)
    block = false
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    const changed = snapshot()
    block = true
    await assert.rejects(app.musicBack(id), /disk/)
    assert.deepEqual(snapshot(), changed)
    assert.equal(app.videoMusicView(id).back.title, 'Old Tune', 'the way back is still there')
    assert.equal(fs.existsSync(at('upload', 'description.md')), true)
  } finally {
    cleanup()
  }
})

test('a change BridgeClip was closed in the middle of is undone, or finished when the new video is there', mixer, async () => {
  const { app, id, at, snapshot, cleanup } = workspace()
  try {
    const before = snapshot()
    const old = Object.fromEntries(['audio/cues.json', 'audio/credits.json', 'upload/description.md'].map((name) => [name, read(at(name))]))
    const swap = (final) => fs.writeFileSync(at('.work', 'music', 'swap.json'), JSON.stringify({ files: Object.entries(old).map(([name, text]) => ({ path: name.split('/').join(path.sep), text, wrote: 'new' })), old: final }))
    fs.mkdirSync(at('.work', 'music'), { recursive: true })
    const stamp = () => { const info = fs.statSync(at('renders', 'final.mp4')); return { size: info.size, time: info.mtimeMs } }
    // Closed before the video was replaced: the texts already name the new track.
    fs.writeFileSync(at('audio', 'cues.json'), 'new')
    fs.writeFileSync(at('upload', 'description.md'), 'new')
    swap(stamp())
    await app.openVideoMusic(id)
    assert.deepEqual(snapshot(), before)
    assert.equal(fs.existsSync(at('.work', 'music', 'swap.json')), false)
    // Sound ran again after that crash: its newer plan stays, and only what the change wrote is undone.
    fs.writeFileSync(at('audio', 'cues.json'), '{"music":null,"sfx":["newer"]}')
    fs.writeFileSync(at('upload', 'description.md'), 'new')
    swap(stamp())
    await app.tidyVideoMusic()
    assert.deepEqual([json(at('audio', 'cues.json')).sfx, read(at('upload', 'description.md'))], [['newer'], DESCRIPTION])
    fs.writeFileSync(at('audio', 'cues.json'), old['audio/cues.json'])
    // Closed after the video was replaced (or it was made again since): the texts are right as they are.
    fs.writeFileSync(at('upload', 'description.md'), 'new')
    swap({ size: 5, time: 5 })
    await app.openVideoMusic(id)
    assert.equal(read(at('upload', 'description.md')), 'new')
    // A record that was cut short, or that points anywhere else, is never followed and doesn't stay.
    for (const broken of ['', '{"files":[', JSON.stringify({ files: [{ path: 'audio/cues.json', text: 'x' }] })]) {
      fs.writeFileSync(at('.work', 'music', 'swap.json'), broken)
      await app.openVideoMusic(id)
      assert.equal(fs.existsSync(at('.work', 'music', 'swap.json')), false)
    }
    assert.equal(read(at('audio', 'cues.json')), old['audio/cues.json'])
    fs.writeFileSync(at('.work', 'music', 'swap.json'), JSON.stringify({ files: [{ path: '../../outside.txt', text: 'x', wrote: null }], old: stamp() }))
    await app.openVideoMusic(id)
    assert.equal(fs.existsSync(at('..', '..', 'outside.txt')), false)
  } finally {
    cleanup()
  }
})

test('closed just after Review was told about new music: the change stays, plan and project together', mixer, async () => {
  const { app, id, at, cleanup } = workspace({ stems: null })
  try {
    const before = read(at('audio', 'cues.json'))
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    const after = read(at('audio', 'cues.json'))
    const project = json(at('project.json'))
    assert.equal(project.phases.review.outOfDate, true)
    const info = fs.statSync(at('renders', 'final.mp4'))
    const record = (swap) => fs.writeFileSync(at('.work', 'music', 'swap.json'), JSON.stringify({ id: swap, files: [{ path: path.join('audio', 'cues.json'), text: before, wrote: after }], old: { size: info.size, time: info.mtimeMs } }))
    // project.json was written: the change was carried out.
    record(project.musicSwap)
    await app.openVideoMusic(id)
    assert.equal(read(at('audio', 'cues.json')), after)
    assert.equal(fs.existsSync(at('.work', 'music', 'swap.json')), false)
    // Closed before that: it wasn't.
    record('another')
    await app.openVideoMusic(id)
    assert.equal(read(at('audio', 'cues.json')), before)
  } finally {
    cleanup()
  }
})

test('quitting stops a mix, and a plan made for a longer video starts its music at the beginning', mixer, async () => {
  const { app, id, at, snapshot, cleanup } = workspace()
  try {
    const before = snapshot()
    const mix = app.previewMusic(id, { track: 'New Tune (1).wav', level: 'normal' }).then(() => null, (error) => error)
    while (!app.musicJobs.size) await new Promise((resolve) => setTimeout(resolve, 5))
    app.stopMusicForQuit()
    assert.match((await mix).message, /Stopped/)
    assert.deepEqual(snapshot(), before)
    const cues = json(at('audio', 'cues.json'))
    cues.music.start = 900
    fs.writeFileSync(at('audio', 'cues.json'), JSON.stringify(cues))
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    assert.equal(json(at('audio', 'cues.json')).music.start, 0, 'the plan says where the music really starts')
  } finally {
    cleanup()
  }
})

test('the exported sound is never over its peak, and the loudness told is the one used', mixer, () => {
  const script = `
import sys
sys.path.insert(0, sys.argv[1])
import change_music as c
said = []
c.ffmpeg = lambda *a, **k: None
c.stream = lambda path, which: 'same'
c.sound_frames = lambda path: 1.0
c.say = lambda **k: said.append(k)
job = {"video": "a", "sound": "b", "out": "c", "lufs": -14.0, "samples": c.SR}
def peaks(values):
    left = list(values); c.quick = lambda source: (None, left.pop(0))
    try: c.export(dict(job)); print(round(said[-1]["lufs"], 2), said[-1]["truePeak"])
    except c.Problem as problem: print(str(problem)[:27])
peaks([-1.4]); peaks([c.PEAK + 0.5, c.PEAK - 0.2]); peaks([c.PEAK + 0.3] * 9)
print(round(c.PEAK, 2))
`
  const said = execFileSync(python, ['-c', script, path.join(ROOT, 'engine', 'longform')], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }).toString().trim().split(/\r?\n/)
  const peak = Number(said[3])
  assert.deepEqual(said.slice(0, 3), ['-14.0 -1.4', `-14.55 ${(peak - 0.2).toFixed(2).replace(/0$/, '')}`, 'The new sound is too loud f'])
})

test('an earlier change that can’t be undone yet stops a new one, and the record isn’t lost', mixer, async () => {
  const real = require('node:fs/promises')
  let block = true
  const { app, id, at, cleanup } = workspace({ mocks: { 'fs/promises': { ...real, rename: async (from, to) => { if (block && to.endsWith('cues.json')) throw Object.assign(new Error('busy'), { code: 'EIO' }); return real.rename(from, to) } } } })
  try {
    const info = fs.statSync(at('renders', 'final.mp4'))
    const cues = read(at('audio', 'cues.json'))
    fs.mkdirSync(at('.work', 'music'), { recursive: true })
    const half = JSON.stringify({ ...JSON.parse(cues), half: true })
    fs.writeFileSync(at('audio', 'cues.json'), half)
    fs.writeFileSync(at('.work', 'music', 'swap.json'), JSON.stringify({ files: [{ path: path.join('audio', 'cues.json'), text: cues, wrote: half }], old: { size: info.size, time: info.mtimeMs } }))
    const record = read(at('.work', 'music', 'swap.json'))
    await assert.rejects(app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null), /can’t be put back yet/)
    assert.equal(read(at('.work', 'music', 'swap.json')), record)
    // The page says so, and doesn't try every time it is read; the person's own change does.
    assert.match(app.videoMusicView(id).blocked, /stopped halfway/)
    block = false
    await app.openVideoMusic(id)
    assert.equal(read(at('audio', 'cues.json')), half)
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    await app.musicBack(id)
    assert.equal(read(at('audio', 'cues.json')), cues, 'the way back is the plan from before the half-done change')
  } finally {
    cleanup()
  }
})

test('a finished change stays finished when its record can’t be removed', mixer, async () => {
  const real = require('node:fs')
  let held = true
  const { app, id, at, musicFiles, cleanup } = workspace({ mocks: { fs: { ...real, rmSync: (target, options) => { if (held && String(target).endsWith('swap.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real.rmSync(target, options) } } } })
  try {
    const preview = await app.previewMusic(id, { track: 'New Tune (1).wav', level: 'normal' })
    assert.equal(app.videoMusicView(id).heard, preview.id)
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, preview.id)
    assert.equal(app.videoMusicView(id).heard, null, 'the mix was used, so its player goes')
    const cues = read(at('audio', 'cues.json'))
    assert.equal(json(at('audio', 'cues.json')).music.libraryTrack, 'New Tune (1).wav')
    assert.equal(musicFiles().length, 2)
    assert.equal(app.videoMusicView(id).back.title, 'Old Tune')
    assert.equal(read(at('.work', 'music', 'swap.json')), '{}', 'a restart has nothing to undo')
    held = false
    await app.musicBack(id)
    assert.equal(fs.existsSync(at('.work', 'music', 'swap.json')), false)
    assert.notEqual(read(at('audio', 'cues.json')), cues)
  } finally {
    cleanup()
  }
})

test('“No music” keeps the plan, so a track picked later gets the same levels and gaps', mixer, async () => {
  const { app, id, at, cleanup } = workspace({ review: 'pending', stems: null })
  try {
    const cues = json(at('audio', 'cues.json'))
    cues.music.underVoiceLufs = -30
    fs.writeFileSync(at('audio', 'cues.json'), JSON.stringify(cues))
    await app.changeMusic(id, { track: null, level: 'normal' }, null)
    assert.equal(json(at('audio', 'cues.json')).music, null)
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    const { music, musicBefore } = json(at('audio', 'cues.json'))
    assert.deepEqual([music.underVoiceLufs, music.speechGaps, music.fadeOutEndsAt, musicBefore], [-30, [{ from: 2, to: 3 }], SECONDS, undefined])
  } finally {
    cleanup()
  }
})

test('a preview is used only while the video and the track are the ones it was made from', mixer, async () => {
  const { app, id, at, snapshot, storage, cleanup } = workspace()
  try {
    const choice = { track: 'New Tune (1).wav', level: 'normal' }
    const listening = app.previewMusic(id, choice)
    assert.match(app.videoMusicView(id).blocked, /being changed/, 'nothing else of the video starts meanwhile')
    await assert.rejects(app.previewMusic(id, choice), /being changed/)
    const preview = await listening
    // Leaving the page takes the heard mix with it; one being made stops.
    app.leaveMusic(id)
    assert.equal(fs.existsSync(preview.file), false)
    const left = app.previewMusic(id, choice)
    app.leaveMusic(id)
    await assert.rejects(left, /Stopped/)
    const again = await app.previewMusic(id, choice)
    // The library's file is another tune now: what was heard would not be what the credits say.
    fs.copyFileSync(at(OLD.file), path.join(storage, 'library', 'music', 'New Tune (1).wav'))
    await app.changeMusic(id, choice, again.id)
    assert.ok(tone(at('renders', 'final.mp4'), 440) > tone(at('renders', 'final.mp4'), 660) + 15)
    // Credits that can't be read would lose the sound effects' names.
    fs.writeFileSync(at('audio', 'credits.json'), '{broken')
    const before = snapshot()
    await assert.rejects(app.changeMusic(id, { track: null, level: 'normal' }, null), /credits/)
    assert.deepEqual(snapshot(), before)
  } finally {
    cleanup()
  }
})

test('only one change at a time, only library tracks, only known levels', mixer, async () => {
  const { app, id, snapshot, cleanup } = workspace()
  try {
    const before = snapshot()
    for (const [choice, message] of [[{ track: '../../secret.wav', level: 'normal' }, /no longer in your music library/], [{ track: 'gone.wav', level: 'normal' }, /missing/], [{ track: 'short.wav', level: 'max' }, /how loud/], [{ track: 5, level: 'normal' }, /Choose a track/], [null, /how loud/]]) {
      await assert.rejects(app.changeMusic(id, choice, null), message)
    }
    assert.deepEqual(snapshot(), before)
    await assert.rejects(app.musicBack(id), /no earlier music/)
    const first = app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    await assert.rejects(app.changeMusic(id, { track: null, level: 'normal' }, null), /being changed/)
    await first
  } finally {
    cleanup()
  }
})

test('another level keeps the credit the video has, when the library knows less about the track (BUG-216)', mixer, async () => {
  const { app, id, at, storage, cleanup } = workspace({ review: 'pending', stems: null })
  try {
    // The same Freesound sound in the library, added by hand: no author, no link.
    fs.copyFileSync(at(OLD.file), path.join(storage, 'library', 'music', '111111_old.wav'))
    const known = { ...OLD, source: 'https://freesound.org/people/Ann/sounds/111111/' }
    fs.writeFileSync(at('audio', 'credits.json'), JSON.stringify([known]))
    const line = 'Music: "Old Tune" by Ann: https://freesound.org/people/Ann/sounds/111111/ (thank you!)'
    fs.writeFileSync(at('upload', 'description.md'), `What a day.\n${line}\n`)
    await app.changeMusic(id, { track: '111111_old.wav', level: 'louder' }, null)
    const [credit] = json(at('audio', 'credits.json')).filter((entry) => entry.kind === 'music')
    assert.deepEqual([credit.title, credit.author, credit.source, credit.license], ['Old Tune', 'Ann', known.source, 'Creative Commons 0'])
    assert.ok(read(at('upload', 'description.md')).includes(line))
    assert.equal(json(at('audio', 'cues.json')).music.userLevel, 'louder')
    // A licence nobody had filled in is taken from the library once it says one.
    const track = { name: 'x.wav', title: 'X', author: 'Bo', source: 'https://x.test/1', license: 'CC BY 4.0' }
    assert.equal(app.keptCredit(track, [{ title: 'X', license: 'unknown' }]).license, 'CC BY 4.0')
    assert.equal(app.keptCredit(track, [{ title: 'X', license: 'CC0 1.0' }]).license, 'CC0 1.0')
    // Another track still brings its own credit.
    await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)
    assert.equal(json(at('audio', 'credits.json')).find((entry) => entry.kind === 'music').author, 'Cy')
    assert.equal(read(at('upload', 'description.md')).includes('Ann'), false)
  } finally {
    cleanup()
  }
})

test('music from several changes ago is still named as old, on both pages (BUG-266)', mixer, async () => {
  const { app, id, at, cleanup } = workspace({ review: 'pending', stems: null })
  try {
    fs.writeFileSync(at('audio', 'credits.json'), JSON.stringify([{ ...OLD, author: 'Ann' }]))
    // In the person's own words, so BridgeClip can't replace the line.
    fs.writeFileSync(at('upload', 'description.md'), 'What a day.\nThe music is Old Tune by Ann.\n')
    assert.equal((await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'normal' }, null)).stale, true)
    assert.equal((await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'quieter' }, null)).stale, true, 'a new level doesn’t make the line right')
    const [old] = app.musicCreditProblems(at(), read(at('upload', 'description.md')))
    assert.match(old, /still names the old music, “Old Tune”/)
    fs.writeFileSync(at('upload', 'description.md'), 'What a day.\n')
    assert.equal((await app.changeMusic(id, { track: 'New Tune (1).wav', level: 'louder' }, null)).stale, false)
    // The same track, whose credit had no link before the library filled it in, is not old music.
    fs.writeFileSync(at('.work', 'music', 'replaced.json'), JSON.stringify([{ kind: 'music', title: 'New Tune', author: 'Cy' }]))
    assert.deepEqual(app.musicCreditProblems(at(), 'The music is New Tune by Cy.\n'), [])
  } finally {
    cleanup()
  }
})

test('the description changes only when one line is clearly the old credit', () => {
  const { app, cleanup } = (() => { const { dir, cleanup } = tempDir(); const { electron } = fakeElectron(dir); return { app: loadMain(`export { describeMusic } from './src/main/longform/change-music'`, { electron }), cleanup } })()
  try {
    const old = [{ title: 'Old Tune', source: 'https://freesound.org/people/Ann/sounds/111/' }]
    const next = { title: 'New', author: 'Cy', source: 'https://x.test/9', license: '', name: 'n.mp3' }
    assert.equal(app.describeMusic('a\r\n- Music: "Old Tune"\r\nb', old, next).text, 'a\r\n- Music: "New" by Cy: https://x.test/9\r\nb')
    for (const text of ['no credit here', 'Music: something else', 'Music: "Old Tune"\nMusic: Old Tune again']) {
      const answer = app.describeMusic(text, old, next)
      assert.equal(answer.text, text)
      assert.equal(answer.paste, 'Music: "New" by Cy: https://x.test/9')
    }
    assert.deepEqual(app.describeMusic('no credit', old, null), { text: 'no credit', paste: null, stale: false })
    assert.equal(app.describeMusic('with Old Tune in a sentence', old, null).stale, true)
    // The same track at another level keeps the words the person added to its line.
    const own = [{ title: 'New', author: 'Cy', source: 'https://x.test/9' }]
    assert.equal(app.describeMusic('Music: "New" by Cy: https://x.test/9 (with thanks)', own, next).text, 'Music: "New" by Cy: https://x.test/9 (with thanks)')
  } finally {
    cleanup()
  }
})

// ---- Freesound ----------------------------------------------------------------------------------------------

const KEY = 'SecretKey1234567890'
const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(400)])

function freesound(answer) {
  const real = globalThis.fetch
  const asked = []
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input))
    asked.push({ url, headers: options.headers })
    return answer(url)
  }
  return { asked, restore: () => { globalThis.fetch = real } }
}
const sound = (id, extra = {}) => ({ id, name: `Tune ${id}`, tags: ['music'], duration: 60, license: 'http://creativecommons.org/publicdomain/zero/1.0/', avg_rating: 4, num_downloads: id, username: 'Ann', url: `https://freesound.org/people/Ann/sounds/${id}/`, previews: { 'preview-hq-mp3': `https://cdn.freesound.org/previews/${id}-hq.mp3` }, ...extra })
const reply = (body) => (Buffer.isBuffer(body) ? new Response(body, { status: 200 }) : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))

test('music search by mood, listening first, and adding with the mood', async () => {
  const { app, storage, cleanup } = workspaceWithoutVideo()
  const site = freesound((url) => {
    if (url.hostname === 'cdn.freesound.org') return reply(MP3)
    if (url.pathname.includes('/search/')) return reply({ count: 40, results: [sound(7), sound(8, { license: 'http://creativecommons.org/licenses/by/4.0/' })] })
    return reply(sound(7))
  })
  try {
    const page = await app.library.searchFreesoundMusic({ mood: 'mystery', page: 2 })
    assert.deepEqual([page.results.map((item) => item.id), page.count, page.page], [[7], 40, 2], 'only CC0 comes through')
    const { url } = site.asked[0]
    assert.equal(url.searchParams.get('page'), '2')
    assert.match(url.searchParams.get('filter'), /^duration:\[30 TO 480\] license:"Creative Commons 0" tag:music$/)
    assert.ok(site.asked.every((call) => !String(call.url).includes(KEY)), 'the key never goes in an address')

    const file = await app.library.listenFreesound(7)
    assert.ok(fs.readFileSync(file).equals(MP3))
    assert.equal(fs.existsSync(path.join(storage, 'library', 'music', 'fs-7.mp3')), false, 'listening adds nothing')
    const calls = site.asked.length
    await app.library.listenFreesound(7)
    assert.equal(site.asked.length, calls, 'the second time it is already here')

    await app.library.addFreesound(7, 'music', 'mystery')
    const [entry] = json(path.join(storage, 'library', 'music', 'index.json'))
    assert.deepEqual([entry.file, entry.mood], ['fs-7.mp3', ['mystery']])
    await assert.rejects(app.library.searchFreesoundMusic({ query: '  ' }), /pick a mood/)
    await app.library.searchFreesoundMusic({ query: 'kazoo', page: 2, broad: true })
    assert.doesNotMatch(site.asked.at(-1).url.searchParams.get('filter'), /tag:/, 'the next page asks what the first one found')
    await assert.rejects(app.library.listenFreesound('7'), /not a Freesound/)
  } finally {
    site.restore()
    cleanup()
  }
})

test('the starter set takes two of each mood, skips an unusable file, and keeps what it has at a limit', async () => {
  const { app, storage, cleanup } = workspaceWithoutVideo()
  let searches = 0
  const site = freesound((url) => {
    if (url.hostname === 'cdn.freesound.org') return reply(url.pathname.includes('/103-') ? Buffer.from('<html>') : MP3)
    if (url.pathname.includes('/search/')) {
      searches++
      if (searches === 4) return new Response('{}', { status: 429 })
      return reply({ count: 3, results: [1, 2, 3].map((n) => sound(searches * 100 + n)) })
    }
    // One sound was deleted since the search.
    if (url.pathname.includes('/sounds/503/')) return new Response('{}', { status: 404 })
    return reply(sound(Number(/sounds\/(\d+)/.exec(url.pathname)[1])))
  })
  try {
    const first = await app.library.addStarterMusic()
    assert.equal(first.added, 6)
    assert.match(first.problem, /limit/)
    const files = json(path.join(storage, 'library', 'music', 'index.json')).map((entry) => `${entry.file} ${entry.mood}`)
    assert.deepEqual(files, ['fs-102.mp3 mystery', 'fs-101.mp3 mystery', 'fs-203.mp3 calm', 'fs-202.mp3 calm', 'fs-303.mp3 tense', 'fs-302.mp3 tense'])
    assert.equal(first.library.music.length, 6)
    // The next time goes on where it stopped: moods that have their two are not searched again.
    searches = 3
    await assert.rejects(app.library.addStarterMusic(), /limit/, 'nothing added is an error, not a success')
    searches = 4
    const rest = await app.library.addStarterMusic()
    assert.deepEqual([rest.added, rest.problem, rest.library.music.length], [10, null, 16])
    const calls = site.asked.length
    assert.equal((await app.library.addStarterMusic()).added, 0)
    assert.equal(site.asked.length, calls)
  } finally {
    site.restore()
    cleanup()
  }
})

function workspaceWithoutVideo(mocks = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-music-')
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(storage)
  const before = process.env.ARMAAN_LONGFORM_ROOT
  process.env.ARMAAN_LONGFORM_ROOT = storage
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * as library from './src/main/longform/sound-library'
    export { setFreesoundKey } from './src/main/longform/settings'
  `, { electron, ...mocks })
  app.setFreesoundKey(KEY)
  return { app, storage, cleanup: () => { if (before === undefined) delete process.env.ARMAAN_LONGFORM_ROOT; else process.env.ARMAAN_LONGFORM_ROOT = before; cleanup() } }
}

test('the YouTube page says when the description names the old music or not the new (BUG-266)', () => {
  const { dir, cleanup } = tempDir()
  try {
    const app = loadMain("export { musicCreditProblems } from './src/main/longform/change-music'", { electron: fakeElectron(dir).electron })
    const video = path.join(dir, 'video')
    const back = path.join(video, '.work', 'music', 'back')
    fs.mkdirSync(path.join(video, 'audio'), { recursive: true })
    const credits = (folder, entries) => fs.writeFileSync(path.join(folder, 'credits.json'), JSON.stringify(entries))
    const old = { kind: 'music', title: 'Calm', author: 'Ann', source: 'https://freesound.org/people/Ann/sounds/111222/', license: 'CC BY 4.0' }
    const now = { kind: 'music', title: 'New Tune', author: 'Cy', source: 'https://x.test/9', license: 'CC BY 4.0' }
    credits(path.join(video, 'audio'), [{ kind: 'sfx', title: 'Pop' }, now])
    const problems = (text) => app.musicCreditProblems(video, text)
    assert.deepEqual(problems('Music: "New Tune" by Cy: https://x.test/9'), [])
    assert.deepEqual(problems('Thanks to Cy for the tune.'), [], 'named in the person’s own words')
    assert.match(problems('A calm sea.')[0], /doesn’t credit.*Music: "New Tune" by Cy/)

    fs.mkdirSync(back, { recursive: true })
    credits(back, [old])
    const both = problems('The music is Calm by Ann.\nA film about the sea.')
    assert.equal(both.length, 2)
    assert.match(both[0], /still names the old music, “Calm”/)
    assert.deepEqual(problems('A calm sea.\nMusic: "New Tune" by Cy: https://x.test/9'), [], 'an ordinary word is not the old track')
    assert.equal(problems('freesound.org/s/111222\nMusic: "New Tune" by Cy: https://x.test/9').length, 1)

    credits(path.join(video, 'audio'), [])
    assert.equal(problems('Music: "Calm" by Ann').length, 1, 'the music was taken out')
    fs.rmSync(back, { recursive: true })
    credits(path.join(video, 'audio'), [{ ...now, license: 'CC0 1.0' }])
    assert.deepEqual(problems('No credit here.'), [], 'CC0 needs none')
    credits(path.join(video, 'audio'), [{ ...now, license: 'unknown' }])
    assert.deepEqual(problems('No credit here.'), [], 'nor does the person’s own music')
    // A source that is only a name says nothing about which track it is.
    fs.mkdirSync(back, { recursive: true })
    credits(back, [{ ...old, source: 'Pixabay' }])
    credits(path.join(video, 'audio'), [{ ...now, title: 'Drift', source: 'Pixabay' }])
    assert.deepEqual(problems('Music: Drift (Pixabay)'), [])
  } finally {
    cleanup()
  }
})

test('a sound that can’t be saved is a problem of this PC, not of the internet (BUG-321)', async () => {
  let code = null
  const failing = { ...fs, openSync: (file, flags, ...rest) => {
    if (code && flags === 'wx' && /fs-7\.mp3/.test(String(file))) throw Object.assign(new Error(`${code}: open`), { code })
    return fs.openSync(file, flags, ...rest)
  } }
  const { app, storage, cleanup } = workspaceWithoutVideo({ fs: failing })
  let online = true
  const site = freesound((url) => {
    if (!online) throw new TypeError('fetch failed')
    return url.hostname === 'cdn.freesound.org' ? reply(MP3) : reply(sound(7))
  })
  try {
    for (const [reason, said] of [['ENOSPC', /^The disk is full, so the sound could not be saved/], ['EBUSY', /^The sound could not be saved: another program has the file open.*EBUSY/], ['EIO', /could not be saved on this PC \(EIO\)/]]) {
      code = reason
      for (const save of [() => app.library.addFreesound(7, 'music', 'calm'), () => app.library.listenFreesound(7)]) {
        await assert.rejects(save(), (error) => said.test(error.message) && !/internet|reach Freesound/.test(error.message), reason)
      }
    }
    assert.equal(fs.existsSync(path.join(storage, 'library', 'music', 'index.json')), false, 'nothing is listed that isn’t there')
    code = null
    online = false
    await assert.rejects(app.library.addFreesound(7, 'music', 'calm'), /Could not reach Freesound/)
    online = true
    await app.library.addFreesound(7, 'music', 'calm')

    // One range for the tempo, in the box and in the file.
    for (const bpm of [20, 300]) assert.equal((await app.library.updateMusic('fs-7.mp3', { bpm })).music[0].bpm, bpm)
    for (const bpm of [19, 301, 350]) await assert.rejects(app.library.updateMusic('fs-7.mp3', { bpm }), /between 20 and 300/)
    const box = fs.readFileSync(path.join(ROOT, 'src/renderer/longform/SoundLibraryTab.tsx'), 'utf8')
    assert.match(box, />= BPM_MIN && Number\(value\) <= BPM_MAX/)
  } finally {
    site.restore()
    cleanup()
  }
})
