'use strict'
// BUG-060: a Windows file index is 64 bits, more than a Number holds exactly. Read as Numbers, two files
// can seem to be one, so a picked file could be swapped for another and still pass as the one picked.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsPromises = require('node:fs/promises')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

const PICKED = 2n ** 60n
const OTHER = PICKED + 1n
assert.equal(Number(PICKED), Number(OTHER), 'as Numbers the two are the same')

/** security.ts where the file at a path, and an opened file, have the ids the test sets. */
function load(t) {
  const { dir, cleanup } = tempDir('bridgeclip-file-identity-')
  t.after(cleanup)
  const id = { path: PICKED, opened: PICKED }
  const withId = (stat, ino) => Object.assign(stat, { ino: typeof stat.ino === 'bigint' ? ino : Number(ino) })
  const security = loadMain("export * from './src/main/security'", {
    electron: fakeElectron(dir).electron,
    fs: { ...fs, statSync: (file, options) => withId(fs.statSync(file, options), id.path) },
    'fs/promises': { ...fsPromises, open: async (...args) => {
      const handle = await fsPromises.open(...args)
      const stat = handle.stat.bind(handle)
      handle.stat = async (options) => withId(await stat(options), id.opened)
      return handle
    } }
  })
  const library = path.join(dir, 'library')
  fs.mkdirSync(library)
  const file = (name) => { const at = path.join(dir, name); fs.writeFileSync(at, 'data'); return at }
  return { security, library, file, id }
}

test('a picked video swapped for another file is refused, however close their ids', (t) => {
  const { security, library, file, id } = load(t)
  const video = security.authorizeMedia(file('picked.mp4'))
  security.assertMediaPath(video, library)
  id.path = OTHER
  assert.throws(() => security.assertMediaPath(video, library), /outside the library/)
})

test('a picked chat file swapped for another file is refused, however close their ids', (t) => {
  const { security, library, file, id } = load(t)
  const chat = security.authorizeChatFile(file('chat.json'))
  assert.equal(security.assertChatFile(chat, library), chat)
  id.path = OTHER
  assert.throws(() => security.assertChatFile(chat, library), /Choose the chat file again/)
})

test('a video swapped while it is being opened is refused, and an untouched one opens with its size as a Number', async (t) => {
  const { security, library, file, id } = load(t)
  const video = security.authorizeMedia(file('picked.mp4'))
  const opened = await security.openAuthorizedMedia(video, library)
  await opened.handle.close()
  assert.strictEqual(opened.size, 4)
  id.opened = OTHER
  await assert.rejects(security.openAuthorizedMedia(video, library), /changed while opening/)
})
