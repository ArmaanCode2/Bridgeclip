'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-086: deleting a Long-form video is all-or-nothing. A file held open fails the delete before
// anything is removed, so Delete works again once it is closed; files that can't go yet are removed later.

const VIDEO_ID = '00000000-0000-4000-8000-000000000086'
const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })

/** A registered video in <storage>/projects/video, with fs's rename and rm able to fail on cue. */
function deleteWorkspace() {
  const { dir, cleanup } = tempDir('bridgeclip-delete-')
  const storage = path.join(dir, 'storage')
  const folder = path.join(storage, 'projects', 'video')
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ARMAAN_LONGFORM_ROOT: process.env.ARMAAN_LONGFORM_ROOT }
  // Claude Code's and agy's folders, and the storage folder, all inside this test.
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  process.env.ARMAAN_LONGFORM_ROOT = storage
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const hooks = { rename: null, rm: null }
  const wrapped = {
    ...fs,
    renameSync: (...args) => (hooks.rename ? hooks.rename(...args) : fs.renameSync(...args)),
    rmSync: (...args) => (hooks.rm ? hooks.rm(...args) : fs.rmSync(...args))
  }
  const app = loadMain(`
    export { deleteVideo, sweepDeletingVideos } from './src/main/longform/delete-video'
    export { loadRegistry } from './src/main/longform/videos'
    export { forgetVideo } from './src/main/longform/runner'
  `, { electron, fs: wrapped })
  fs.mkdirSync(path.join(folder, 'renders'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'renders', 'final.mp4'), 'video')
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-11-21T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: false, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {}, phases: {}
  }))
  const register = (videoFolder) => {
    const registry = path.join(dir, 'userData', 'longform', 'videos.json')
    fs.mkdirSync(path.dirname(registry), { recursive: true })
    fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder: videoFolder, title: 'Test', createdAt: '2026-11-21T09:00:00.000Z' }]))
  }
  register(folder)
  const trashes = (parent = path.dirname(folder)) => fs.readdirSync(parent).filter((name) => name.startsWith('.deleting-'))
  return {
    app, dir, storage, folder, hooks, register, trashes,
    registered: () => app.loadRegistry().some((video) => video.id === VIDEO_ID),
    cleanup: () => {
      hooks.rename = null
      hooks.rm = null
      app.forgetVideo(VIDEO_ID)
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

test('a video with a file held open is not deleted at all, and Delete works once the file is closed', () => {
  const { app, folder, hooks, registered, cleanup } = deleteWorkspace()
  try {
    // A locked file: the folder can't be renamed, and deleting it in place gets as far as project.json.
    hooks.rename = (from, to) => {
      if (path.resolve(from) === path.resolve(folder)) throw busy()
      return fs.renameSync(from, to)
    }
    hooks.rm = (target, options) => {
      if (path.resolve(target) === path.resolve(folder)) {
        fs.rmSync(path.join(folder, 'project.json'), { force: true })
        throw busy()
      }
      return fs.rmSync(target, options)
    }
    const first = app.deleteVideo(VIDEO_ID)
    assert.equal(first.removedFolder, false)
    assert.equal(first.folderInUse, true, 'the result says a file is open, so the dialog says to close it and delete again')
    assert.deepEqual(first.failures, [], 'nothing to remove by hand')
    assert.ok(fs.existsSync(path.join(folder, 'project.json')), 'nothing was removed')
    assert.ok(fs.existsSync(path.join(folder, 'renders', 'final.mp4')))
    assert.equal(registered(), true, 'the video is still listed')
    hooks.rename = null
    hooks.rm = null
    const second = app.deleteVideo(VIDEO_ID)
    assert.equal(second.removedFolder, true, second.failures.join('\n'))
    assert.equal(fs.existsSync(folder), false)
    assert.equal(registered(), false)
  } finally { cleanup() }
})

test('files that can’t be removed yet don’t keep the video listed, and are removed later', async () => {
  const { app, folder, hooks, registered, trashes, cleanup } = deleteWorkspace()
  try {
    hooks.rm = (target, options) => {
      if (path.basename(target).startsWith('.deleting-')) throw busy()
      return fs.rmSync(target, options)
    }
    const result = app.deleteVideo(VIDEO_ID)
    assert.equal(result.removedFolder, true)
    assert.equal(registered(), false)
    assert.equal(fs.existsSync(folder), false, 'the video’s folder is gone from its place at once')
    assert.equal(trashes().length, 1)
    assert.equal(result.cleanupLater, true, 'the dialog says BridgeClip removes them later')
    assert.deepEqual(result.failures, [], 'nothing to remove by hand')
    hooks.rm = null
    await app.sweepDeletingVideos()
    assert.deepEqual(trashes(), [])
  } finally { cleanup() }
})

test('a video the old code half-deleted can be deleted, but only from the storage folder’s projects folder', () => {
  const { app, dir, folder, register, registered, cleanup } = deleteWorkspace()
  try {
    fs.rmSync(path.join(folder, 'project.json'))
    const result = app.deleteVideo(VIDEO_ID)
    assert.equal(result.removedFolder, true, result.failures.join('\n'))
    assert.deepEqual(result.failures, [], 'a missing project.json is said, not listed as a file to remove by hand')
    assert.ok(result.notes.some((note) => /project\.json/.test(note)), result.notes.join('\n'))
    assert.equal(fs.existsSync(folder), false)
    assert.equal(registered(), false)
    // Anywhere else, a folder without project.json is not taken for a video.
    const elsewhere = path.join(dir, 'code', 'projects', 'repo')
    fs.mkdirSync(elsewhere, { recursive: true })
    fs.writeFileSync(path.join(elsewhere, 'main.ts'), 'keep me')
    register(elsewhere)
    const refused = app.deleteVideo(VIDEO_ID)
    assert.equal(refused.removedFolder, false)
    assert.ok(fs.existsSync(path.join(elsewhere, 'main.ts')))
    assert.equal(registered(), true)
  } finally { cleanup() }
})

test('when the video list can’t be saved, the folder goes back and the video stays complete and listed', () => {
  const { app, folder, hooks, registered, trashes, cleanup } = deleteWorkspace()
  try {
    hooks.rename = (from, to) => {
      if (path.basename(to) === 'videos.json') throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      return fs.renameSync(from, to)
    }
    assert.throws(() => app.deleteVideo(VIDEO_ID), /EPERM/)
    hooks.rename = null
    assert.ok(fs.existsSync(path.join(folder, 'project.json')), 'the folder is back in its place')
    assert.deepEqual(trashes(), [])
    assert.equal(registered(), true)
  } finally { cleanup() }
})

test('a folder that can’t be moved aside for another reason says so, not that a file is open', () => {
  const { app, folder, hooks, registered, cleanup } = deleteWorkspace()
  try {
    hooks.rename = (from, to) => {
      if (path.resolve(from) === path.resolve(folder)) throw Object.assign(new Error('ENAMETOOLONG: name too long'), { code: 'ENAMETOOLONG' })
      return fs.renameSync(from, to)
    }
    const result = app.deleteVideo(VIDEO_ID)
    assert.equal(result.removedFolder, false)
    assert.ok(!result.folderInUse)
    assert.ok(result.failures.some((failure) => /couldn’t be moved aside.*ENAMETOOLONG/.test(failure)), result.failures.join('\n'))
    assert.equal(registered(), true)
  } finally { cleanup() }
})
