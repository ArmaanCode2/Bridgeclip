'use strict'
// BUG-020: Long-form links (sources, sound credits, library sounds, Freesound) open in the browser,
// but only links main itself read from the video's or the library's files.
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

function load(t) {
  const { dir, cleanup } = tempDir('bridgeclip-longform-links-')
  t.after(cleanup)
  const { electron } = fakeElectron(dir)
  const { isFreesoundHost } = loadMain("export { isFreesoundHost } from './src/main/longform/freesound'", { electron })
  const opened = []
  const sources = { 'video-1': { S1: 'https://example.org/report.pdf', S2: null } }
  const mod = loadMain("export * from './src/main/longform/open-link'", {
    electron: { ...electron, shell: { openExternal: async (url) => { opened.push(url) } } },
    './research': { researchSourceUrl: (videoId, sourceId) => sources[videoId]?.[sourceId] ?? null },
    './video-sound': {
      videoSoundView: () => ({ credits: [
        { kind: 'sfx', id: '123', file: 'whoosh.mp3', source: 'https://freesound.org/people/a/sounds/123/' },
        { kind: 'music', id: '', file: 'song.mp3', source: 'javascript:alert(1)' }
      ] })
    },
    './sound-library': {
      soundLibraryView: () => ({
        sfx: [{ id: 'fs-9', file: 'L/fs-9.mp3', source: 'https://freesound.org/people/b/sounds/9/' }, { id: 'local', file: 'L/local.mp3', source: 'C:\\sounds\\x.mp3' },
          { id: 'boom', file: 'L/boom.wav', source: 'https://one.example/boom' }, { id: 'boom', file: 'L/boom.mp3', source: 'https://two.example/boom' }],
        music: [{ name: 'track.mp3', source: 'https://artist.example/track' }]
      })
    },
    './freesound': { isFreesoundHost }
  })
  return { mod, opened }
}

test('a source listed in the video’s sources.json opens; one that isn’t is refused (BUG-020)', async (t) => {
  const { mod, opened } = load(t)
  assert.equal(await mod.openLongformLink({ kind: 'source', videoId: 'video-1', sourceId: 'S1' }), true)
  assert.deepEqual(opened, ['https://example.org/report.pdf'])
  await assert.rejects(mod.openLongformLink({ kind: 'source', videoId: 'video-1', sourceId: 'S2' }), /isn’t one BridgeClip has saved/)
  await assert.rejects(mod.openLongformLink({ kind: 'source', videoId: 'video-1', sourceId: 'S9' }), /isn’t one BridgeClip has saved/)
  assert.equal(opened.length, 1)
})

test('sound credits, library sounds and music open their own saved web pages only (BUG-020)', async (t) => {
  const { mod, opened } = load(t)
  await mod.openLongformLink({ kind: 'credit', videoId: 'video-1', creditKind: 'sfx', creditId: '123', file: 'whoosh.mp3' })
  await mod.openLongformLink({ kind: 'library-sound', soundId: 'fs-9', file: 'L/fs-9.mp3' })
  await mod.openLongformLink({ kind: 'music', name: 'track.mp3' })
  await mod.openLongformLink({ kind: 'library-sound', soundId: 'boom', file: 'L/boom.mp3' })
  assert.deepEqual(opened, ['https://freesound.org/people/a/sounds/123/', 'https://freesound.org/people/b/sounds/9/', 'https://artist.example/track', 'https://two.example/boom'],
    'two sounds with one id each open their own page')
  await assert.rejects(mod.openLongformLink({ kind: 'credit', videoId: 'video-1', creditKind: 'music', creditId: '', file: 'song.mp3' }), /isn’t one/, 'never a script link')
  await assert.rejects(mod.openLongformLink({ kind: 'library-sound', soundId: 'local', file: 'L/local.mp3' }), /isn’t one/, 'never a file path')
  await assert.rejects(mod.openLongformLink({ kind: 'library-sound', soundId: 'nope', file: 'L/nope.mp3' }), /isn’t one/)
})

test('a Freesound result opens only on freesound.org, and odd requests are refused (BUG-020)', async (t) => {
  const { mod, opened } = load(t)
  await mod.openLongformLink({ kind: 'freesound', url: 'https://freesound.org/people/c/sounds/77/' })
  assert.deepEqual(opened, ['https://freesound.org/people/c/sounds/77/'])
  for (const url of ['https://freesound.org.evil.example/x', 'http://freesound.org/people/c/sounds/77/', 'https://user:pw@freesound.org/x', 'file:///C:/x']) {
    await assert.rejects(mod.openLongformLink({ kind: 'freesound', url }), /isn’t one/, url)
  }
  for (const bad of [null, 'https://example.org', { kind: 'shell', path: 'C:\\' }, { kind: 'source', videoId: 7, sourceId: 'S1' }]) {
    await assert.rejects(mod.openLongformLink(bad), /isn’t one/)
  }
  assert.equal(opened.length, 1)
})

test('the Freesound “Get a key” page is on the fixed list of links main opens (BUG-020)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-longform-links-key-')
  t.after(cleanup)
  const { isTrustedExternalUrl } = loadMain("export { isTrustedExternalUrl } from './src/main/security'", { electron: fakeElectron(dir).electron })
  const { FREESOUND_KEY_URL } = loadMain("export { FREESOUND_KEY_URL } from './src/shared/brand'")
  assert.equal(FREESOUND_KEY_URL, 'https://freesound.org/apiv2/apply')
  assert.equal(isTrustedExternalUrl(FREESOUND_KEY_URL), true)
  assert.equal(isTrustedExternalUrl('https://freesound.org/people/c/sounds/77/'), false, 'only that one page, not all of freesound.org')
})

// BUG-101: the general shell:openPath channel refuses any folder outside the Clips output folder, so the
// sound library folder has its own channel, as the voices, style, skill and video folders have.
test('the sound library folder opens through its own Long-form call (BUG-101)', async (t) => {
  const fs = require('node:fs')
  const path = require('node:path')
  const { dir, cleanup } = tempDir('bridgeclip-longform-soundfolder-')
  t.after(cleanup)
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(storage)
  const previous = process.env.ARMAAN_LONGFORM_ROOT
  t.after(() => { if (previous === undefined) delete process.env.ARMAAN_LONGFORM_ROOT; else process.env.ARMAAN_LONGFORM_ROOT = previous })
  const opened = []
  const { electron } = fakeElectron(dir)
  const mocks = { electron: { ...electron, shell: { ...electron.shell, openPath: async (target) => { opened.push(target); return '' } } } }
  const entry = "export { openSoundLibraryFolder } from './src/main/longform/sound-library'"
  process.env.ARMAAN_LONGFORM_ROOT = storage
  const mod = loadMain(entry, mocks)
  assert.equal(typeof mod.openSoundLibraryFolder, 'function')
  assert.equal(await mod.openSoundLibraryFolder(), true)
  assert.deepEqual(opened, [path.join(storage, 'library')], 'the library folder itself, wherever the Clips output folder is')
  assert.equal(fs.statSync(path.join(storage, 'library')).isDirectory(), true, 'made when it is not there yet, as the voices folder is')
  delete process.env.ARMAAN_LONGFORM_ROOT
  await assert.rejects(loadMain(entry, mocks).openSoundLibraryFolder(), /storage folder/)
  assert.equal(opened.length, 1)
})
