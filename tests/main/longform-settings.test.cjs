'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

function setup({ encryptionAvailable = true, decryptThrows = false } = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-lf-settings-')
  const { electron } = fakeElectron(dir)
  let available = encryptionAvailable
  let throwDecrypt = decryptThrows
  electron.safeStorage = {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf) => {
      if (throwDecrypt) throw new Error('keychain locked')
      const raw = buf.toString('utf8')
      if (!raw.startsWith('enc:')) throw new Error('bad ciphertext')
      return raw.slice(4)
    }
  }
  const app = loadMain(`
    export * from './src/main/longform/settings'
    export { soundLibraryView } from './src/main/longform/sound-library'
  `, { electron })
  const file = path.join(dir, 'userData', 'longform', 'settings.json')
  const readRaw = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const writeRaw = (obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(obj, null, 2))
  }
  return {
    dir,
    app,
    file,
    readRaw,
    writeRaw,
    setAvailable: (v) => { available = v },
    setDecryptThrows: (v) => { throwDecrypt = v },
    cleanup
  }
}

test('unreadable encrypted Freesound key does not brick Long-form settings and preserves ciphertext on unrelated saves (BUG-008)', () => {
  const t = setup()
  try {
    const key = 'AbCdEf1234567890XyZ'
    t.app.setFreesoundKey(key)
    const original = t.readRaw().freesoundKey
    assert.equal(original.scheme, 'safeStorage')

    // Simulate OS keychain decrypt failure.
    t.setDecryptThrows(true)
    const loaded = t.app.loadLongformSettings()
    assert.equal(loaded.freesoundKey, '')
    assert.equal(loaded.freesoundKeyUnreadable, true)

    const view = t.app.longformSettingsView()
    assert.equal(view.freesoundKeySaved, false)
    assert.equal(view.freesoundKeyUnreadable, true)

    // Sound library view warns instead of throwing.
    const lib = t.app.soundLibraryView()
    assert.equal(lib.freesoundKeyUnreadable, true)
    assert.ok(lib.problems.some((p) => /unlock|keychain/i.test(p)))

    // Unrelated update preserves the unreadable ciphertext verbatim.
    const updated = t.app.updateLongformSettings({ qwen: { designModel: 'Another-VoiceDesign' } })
    assert.equal(updated.qwen.designModel, 'Another-VoiceDesign')
    assert.equal(updated.freesoundKeyUnreadable, true)
    assert.deepEqual(t.readRaw().freesoundKey, original)
    assert.equal('freesoundKeyUnreadable' in t.readRaw(), false, 'flag must not be persisted to disk')

    // Replacing while encryption is unavailable fails and keeps the old ciphertext.
    t.setAvailable(false)
    assert.throws(() => t.app.setFreesoundKey('ReplacementKey123456789'), /Secure key storage/)
    assert.deepEqual(t.readRaw().freesoundKey, original)

    // Clearing always works even when keychain encryption is unavailable.
    const cleared = t.app.setFreesoundKey('')
    assert.equal(cleared.freesoundKeySaved, false)
    assert.equal(cleared.freesoundKeyUnreadable, false)
    assert.equal(t.readRaw().freesoundKey, '')
  } finally {
    t.cleanup()
  }
})

test('replacing an unreadable Freesound key clears the unreadable flag once saved (BUG-008)', () => {
  const t = setup()
  try {
    t.app.setFreesoundKey('OldKey1234567890abcdef')
    t.setDecryptThrows(true)
    assert.equal(t.app.loadLongformSettings().freesoundKeyUnreadable, true)

    t.setDecryptThrows(false)
    const replaced = t.app.setFreesoundKey('NewKey0987654321zyxwvu')
    assert.equal(replaced.freesoundKeySaved, true)
    assert.equal(replaced.freesoundKeyUnreadable, false)
    assert.equal(t.app.loadLongformSettings().freesoundKey, 'NewKey0987654321zyxwvu')
  } finally {
    t.cleanup()
  }
})

test('legacy plain base64 Freesound key when keychain is unavailable is recoverable (BUG-008)', () => {
  const t = setup({ encryptionAvailable: false })
  try {
    const legacy = Buffer.from('LegacyKey1234567890abcd', 'utf8').toString('base64')
    t.writeRaw({ version: 1, freesoundKey: legacy })

    const loaded = t.app.loadLongformSettings()
    assert.equal(loaded.freesoundKey, '')
    assert.equal(loaded.freesoundKeyUnreadable, true)

    // Unrelated save preserves the legacy value.
    t.app.updateLongformSettings({ qwen: { designModel: 'Another-VoiceDesign' } })
    assert.equal(t.readRaw().freesoundKey, legacy)

    // Clearing removes it cleanly.
    const cleared = t.app.setFreesoundKey('')
    assert.equal(cleared.freesoundKeyUnreadable, false)
    assert.equal(t.readRaw().freesoundKey, '')
  } finally {
    t.cleanup()
  }
})
