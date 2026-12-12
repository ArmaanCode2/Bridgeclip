'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Long-form: the narration length in the voice log, and the folder a saved voice gets.

const base = tempDir('bridgeclip-longform-names-')
test.after(() => base.cleanup())
const { electron } = fakeElectron(base.dir)
const { duration } = loadMain("export { duration } from './src/main/longform/voice/logs'", { electron })
const { folderNameFor } = loadMain("export { folderNameFor } from './src/main/longform/voices'", { electron })

test('the voice log rounds the whole length first, so it never reads 4:60 (BUG-121)', () => {
  assert.equal(duration(299.6), '5:00')
  assert.equal(duration(59.5), '1:00')
  assert.equal(duration(299.4), '4:59')
  assert.equal(duration(61), '1:01')
  assert.equal(duration(0.4), '0:00')
})

test('a voice named after a Windows device never gets that reserved name as its folder (BUG-122)', () => {
  const root = path.join(base.dir, 'voices')
  fs.mkdirSync(root, { recursive: true })
  const reserved = /^(con|prn|aux|nul|com\d|lpt\d)$/i
  for (const title of ['Con', 'NUL', 'aux', 'Prn', 'COM1', 'lpt9', ' Con! ']) {
    const name = folderNameFor(title, root)
    assert.doesNotMatch(name, reserved, title)
    assert.equal(name, `voice-${title.trim().replace(/!/, '').toLowerCase()}`, title)
  }
  // Names that only start like a device are left alone.
  assert.equal(folderNameFor('Console', root), 'console')
  assert.equal(folderNameFor('Con Man', root), 'con-man')
  // A second voice with the same title takes the next free name, still not a device.
  fs.mkdirSync(path.join(root, 'voice-con'))
  assert.equal(folderNameFor('Con', root), 'voice-con-2')
})
