'use strict'
// BUG-009: a settings file that cannot be read or decrypted must not leave the app on a Retry screen.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

/** Settings saved on this computer, then opened where the OS can no longer decrypt one key. */
function savedThenMoved(t) {
  const { dir, cleanup } = tempDir('bridgeclip-settings-recovery-')
  t.after(cleanup)
  const before = loadMain("export * from './src/main/settings-store'", { electron: fakeElectron(dir).electron })
  before.replaceApiKey('openrouterApiKey', 'sk-or-saved')
  before.replaceApiKey('zernioApiKey', 'zernio-saved')
  before.savePublicSettings({ outputDirectory: path.join(dir, 'library'), pythonPath: 'python3' })
  const file = path.join(dir, 'userData', 'settings.json')
  const savedOpenRouter = JSON.parse(fs.readFileSync(file, 'utf8')).openrouterApiKey

  const { electron } = fakeElectron(dir)
  const decrypt = electron.safeStorage.decryptString
  // The OpenRouter key was encrypted under a profile this computer no longer has.
  electron.safeStorage.decryptString = (buffer) => {
    if (buffer.toString() === 'enc:sk-or-saved') throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
    return decrypt(buffer)
  }
  const settings = loadMain("export * from './src/main/settings-store'", { electron })
  return { dir, file, settings, savedOpenRouter }
}

test('a key that cannot be decrypted loads as empty and marked, and everything else loads (BUG-009)', (t) => {
  const { dir, settings } = savedThenMoved(t)
  const loaded = settings.loadSettings()
  assert.equal(loaded.openrouterApiKey, '')
  assert.equal(loaded.zernioApiKey, 'zernio-saved', 'other keys still load')
  assert.equal(loaded.outputDirectory, path.join(dir, 'library'), 'non-secret settings still load')
  const shown = settings.publicSettings(loaded)
  assert.deepEqual(shown.unreadableKeys, ['OpenRouter'])
  assert.equal(shown.openrouterConfigured, false)
})

test('saving other settings keeps the unreadable key as it was saved, in case the keychain comes back (BUG-009)', (t) => {
  const { dir, file, settings, savedOpenRouter } = savedThenMoved(t)
  settings.savePublicSettings({ outputDirectory: path.join(dir, 'library'), pythonPath: 'python3', customVocabulary: 'BridgeClip' })
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.openrouterApiKey, savedOpenRouter)
  assert.equal(written.customVocabulary, 'BridgeClip')
})

test('entering the key again replaces the unreadable one (BUG-009)', (t) => {
  const { file, settings, savedOpenRouter } = savedThenMoved(t)
  const saved = settings.replaceApiKey('openrouterApiKey', 'sk-or-new')
  assert.equal(saved.openrouterConfigured, true)
  assert.deepEqual(saved.unreadableKeys, [])
  assert.notDeepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).openrouterApiKey, savedOpenRouter)
  assert.equal(settings.loadSettings().openrouterApiKey, 'sk-or-new')
})

test('removing an unreadable key removes it for good (BUG-009)', (t) => {
  const { file, settings } = savedThenMoved(t)
  settings.replaceApiKey('openrouterApiKey', '')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).openrouterApiKey, '')
  assert.deepEqual(settings.publicSettings(settings.loadSettings()).unreadableKeys, [])
})

test('unreadable keys the person won’t use here can be forgotten, which removes them and the notice (BUG-009)', (t) => {
  const { file, settings } = savedThenMoved(t)
  const shown = settings.forgetUnreadableKeys()
  assert.deepEqual(shown.unreadableKeys, [])
  assert.equal(shown.zernioConfigured, true, 'readable keys stay')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).openrouterApiKey, '')
  assert.deepEqual(settings.publicSettings(settings.loadSettings()).unreadableKeys, [])
})

test('an endpoint key from before saved models moves into its card even when it cannot be read, and is listed once (BUG-009)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-settings-legacy-endpoint-')
  t.after(cleanup)
  const { electron } = fakeElectron(dir)
  const file = path.join(dir, 'userData', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const locked = { scheme: 'safeStorage', value: Buffer.from('enc:sk-endpoint').toString('base64') }
  // A file from before saved models: one endpoint, its key encrypted under another profile.
  fs.writeFileSync(file, JSON.stringify({
    version: 9, jevEnabled: 'off', jevVisualContext: 'off', sourceContextWebResearch: 'off', outputDirectory: path.join(dir, 'library'), pythonPath: 'python3',
    aiProvider: 'openai-compatible', openaiCompatibleUrl: 'https://llm.example.com/v1', openaiCompatibleModel: 'my-model', openaiCompatibleApiKey: locked
  }))
  const decrypt = electron.safeStorage.decryptString
  electron.safeStorage.decryptString = (buffer) => {
    if (buffer.toString() === 'enc:sk-endpoint') throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
    return decrypt(buffer)
  }
  const settings = loadMain("export * from './src/main/settings-store'", { electron })
  const shown = settings.publicSettings(settings.loadSettings())
  assert.equal(shown.unreadableKeys.length, 1, `one key, listed once: ${shown.unreadableKeys.join(', ')}`)
  assert.match(shown.unreadableKeys[0], /^Saved model/)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.modelPresets[0].apiKey, locked, 'the card keeps the saved key, in case the keychain comes back')
})

test('a settings file that holds the wrong shape names what went wrong (BUG-009)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-settings-shape-')
  t.after(cleanup)
  const settings = loadMain("export * from './src/main/settings-store'", { electron: fakeElectron(dir).electron })
  const file = path.join(dir, 'userData', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'null')
  const problem = settings.settingsFileProblem()
  assert.match(problem.problem, /couldn’t read its settings file \(.+\)/, 'says more than that it failed')
})

test('a damaged settings file names the problem and can be set aside, never deleted (BUG-009)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-settings-damaged-')
  t.after(cleanup)
  const settings = loadMain("export * from './src/main/settings-store'", { electron: fakeElectron(dir).electron })
  settings.savePublicSettings({ outputDirectory: path.join(dir, 'library'), pythonPath: 'python3' })
  const file = path.join(dir, 'userData', 'settings.json')
  assert.equal(settings.settingsFileProblem(), null, 'a readable file has no problem')
  assert.throws(() => settings.setAsideSettingsFile(), /nothing to reset/)

  fs.writeFileSync(file, '{"version": 15, "outputDirectory": ')
  assert.throws(() => settings.loadSettings(), /Could not read saved settings/)
  const problem = settings.settingsFileProblem()
  assert.equal(problem.path, file)
  assert.match(problem.problem, /not valid JSON/)

  const aside = settings.setAsideSettingsFile()
  assert.equal(path.dirname(aside), path.dirname(file))
  assert.equal(fs.readFileSync(aside, 'utf8'), '{"version": 15, "outputDirectory": ', 'the old file is kept, unchanged')
  assert.equal(fs.existsSync(file), false)
  assert.equal(settings.loadSettings().pythonPath, settings.loadSettings().pythonPath, 'loads again, with defaults')
  assert.equal(settings.settingsFileProblem(), null)
})

// BUG-052: rewriting an old settings file in the current format is best effort. A disk that is full, or a
// settings.json another program holds, must not turn settings that were read correctly into a load error.
test('settings from an older version load even when rewriting them fails, and the next save writes them (BUG-052)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-settings-migration-')
  t.after(cleanup)
  const file = path.join(dir, 'userData', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const library = path.join(dir, 'library')
  fs.writeFileSync(file, JSON.stringify({ version: 12, openrouterApiKey: '', zernioApiKey: '', outputDirectory: library, pythonPath: 'python3', customVocabulary: 'BridgeClip' }))
  const lock = { held: true, renames: 0 }
  const lockedFs = {
    ...fs,
    renameSync: (from, to) => {
      lock.renames += 1
      if (lock.held && String(to).endsWith('settings.json')) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      return fs.renameSync(from, to)
    }
  }
  const settings = loadMain("export * from './src/main/settings-store'", { electron: fakeElectron(dir).electron, fs: lockedFs })

  const loaded = settings.loadSettings()
  assert.equal(loaded.outputDirectory, library, 'the settings that were read come back')
  assert.equal(loaded.customVocabulary, 'BridgeClip')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 12, 'the file is left as it was')
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp')), [], 'no temp file is left behind')
  assert.equal(lock.renames, 1)
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'bridgeclip.log'), 'utf8'), /settings\.migration_write_failed.*"code":"EPERM"/, 'the failure is logged with its code')

  // One attempt per session: later loads don't write the file again and again.
  assert.equal(settings.loadSettings().outputDirectory, library)
  assert.equal(lock.renames, 1)

  // A save writes the current format once the file can be replaced.
  lock.held = false
  settings.savePublicSettings({ outputDirectory: library, pythonPath: 'python3', customVocabulary: 'Twitch' })
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.ok(written.version > 12, 'saved in the current format')
  assert.equal(written.customVocabulary, 'Twitch')
})

test('settings of a newer BridgeClip are never rewritten by loading, and a copy is kept before the first save (BUG-246)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-settings-newer-')
  t.after(cleanup)
  const load = () => loadMain("export * from './src/main/settings-store'", { electron: fakeElectron(dir).electron })
  load().savePublicSettings({ outputDirectory: path.join(dir, 'library'), pythonPath: 'python3', customVocabulary: 'BridgeClip' })
  const folder = path.join(dir, 'userData'), file = path.join(folder, 'settings.json')
  const newer = JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: 99, somethingNew: { kept: true } })
  fs.writeFileSync(file, newer)
  const settings = load()
  assert.equal(settings.loadSettings().customVocabulary, 'BridgeClip', 'what it knows still loads')
  assert.equal(fs.readFileSync(file, 'utf8'), newer)
  const copies = () => fs.readdirSync(folder).filter((name) => name.startsWith('settings.version-99-'))
  assert.deepEqual(copies(), [])
  settings.savePublicSettings({ customVocabulary: 'BridgeClip\nZernio' })
  assert.equal(copies().length, 1)
  assert.equal(fs.readFileSync(path.join(folder, copies()[0]), 'utf8'), newer)
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).version < 99)
  settings.savePublicSettings({ customVocabulary: 'BridgeClip' })
  assert.equal(copies().length, 1, 'only before the first save')
})

test('an endpoint key that cannot be read stays with its server and never moves to another one (BUG-311)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-settings-recovery-')
  t.after(cleanup)
  const before = loadMain("export * from './src/main/settings-store'", { electron: fakeElectron(dir).electron })
  before.savePublicSettings({ outputDirectory: path.join(dir, 'library'), pythonPath: 'python3', transcriptionEndpointUrl: 'https://old.example.com/v1' })
  before.replaceApiKey('transcriptionEndpointApiKey', 'sk-old-server')
  const file = path.join(dir, 'userData', 'settings.json')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).transcriptionEndpointApiKey
  const { electron } = fakeElectron(dir)
  electron.safeStorage.decryptString = () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.') }
  const settings = loadMain("export * from './src/main/settings-store'", { electron })
  const written = () => JSON.parse(fs.readFileSync(file, 'utf8')).transcriptionEndpointApiKey

  // The same address, and another path on the same server: the key waits for the keychain to come back.
  settings.savePublicSettings({ transcriptionEndpointUrl: 'https://old.example.com/v1', customVocabulary: 'x' })
  assert.deepEqual(written(), saved)
  settings.savePublicSettings({ transcriptionEndpointUrl: 'https://old.example.com/openai/v1' })
  assert.deepEqual(written(), saved)

  const shown = settings.savePublicSettings({ transcriptionEndpointUrl: 'https://new.example.net/v1' })
  assert.equal(written(), '')
  assert.deepEqual(shown.unreadableKeys, [])
})
