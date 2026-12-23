'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// Long-form Style workspace (docs/LONGFORM_NEXT_PLAN.md Phase 3): versions, skills, the board, the chat and its guards.

const ENGINE_PYTHON = fs.existsSync(path.join(ROOT, 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3'))

/** A storage folder with one style, its own Claude config folder (skill 1.4.0 with style-chat.md), and the Style modules in one bundle. */
function workspace(fsMock = null, promisesMock = null) {
  const { dir, cleanup } = tempDir('bridgeclip-style-')
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(path.join(storage, 'styles'), { recursive: true })
  const claude = path.join(dir, 'claude')
  const skill = path.join(claude, 'skills', 'armaan-longform')
  fs.mkdirSync(path.join(skill, 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: armaan-longform\ndescription: the pipeline\n---\n')
  fs.writeFileSync(path.join(skill, 'VERSION'), '1.4.0\n')
  fs.writeFileSync(path.join(skill, 'tasks', 'style-chat.md'), '# Task: style-chat\n')
  const envBefore = { root: process.env.ARMAAN_LONGFORM_ROOT, claude: process.env.CLAUDE_CONFIG_DIR }
  process.env.ARMAAN_LONGFORM_ROOT = storage
  process.env.CLAUDE_CONFIG_DIR = claude
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * as chat from './src/main/longform/style-chat'
    export * as versions from './src/main/longform/style-versions'
    export * as refs from './src/main/longform/style-refs'
    export * as skills from './src/main/longform/style-skills'
    export * as busy from './src/main/longform/style-busy'
    export * as styles from './src/main/longform/styles'
    export { styleCopyFilter, createVideoFiles } from './src/main/longform/videos'
    export { loadLongformSettings, updateLongformSettings } from './src/main/longform/settings'
    export { endExtraUsage } from './src/main/longform/claude-task'
    export { stopTaskTools } from './src/main/longform/mcp-tools'
  `, { electron, ...(fsMock ? { fs: fsMock } : {}), ...(promisesMock ? { 'fs/promises': promisesMock } : {}) })
  return {
    app, dir, storage, claude, electron,
    cleanup: async () => {
      app.chat.stopStyleChatsForQuit()
      // The chat tools' local server, as BridgeClip stops it at quit.
      await app.stopTaskTools()
      for (const [key, value] of [['ARMAAN_LONGFORM_ROOT', envBefore.root], ['CLAUDE_CONFIG_DIR', envBefore.claude]]) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

/** A 2×1 PNG: one orange pixel, one blue. */
function png() {
  return Buffer.from('89504e470d0a1a0a0000000d4948445200000002000000010802000000' + '7b40e8dd' + '0000000f49444154789c63f8ff8fe1a7eefd0b000be803ed' + '6d5f2e2c' + '0000000049454e44ae426082', 'hex')
}

async function until(what, check, timeout = 30000) {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('versions keep only changed files, record outside changes, go back, and going back can be undone', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('warm', 'Warm')
    const folder = path.join(storage, 'styles', 'warm')
    const json = path.join(folder, 'style.json')
    const original = fs.readFileSync(json, 'utf8')
    await app.versions.ensureBaseline(folder)
    assert.equal(await app.versions.recordVersion(folder, 'nothing'), null)

    fs.writeFileSync(json, original.replace('"palette": {}', '"palette": {"warm": {"hex": "#ff8800"}}'))
    fs.mkdirSync(path.join(folder, 'refs'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'refs', 'note.txt'), 'new file')
    const v1 = await app.versions.recordVersion(folder, 'warmer colours')
    assert.equal(v1, 1)
    assert.ok(fs.existsSync(path.join(folder, '.versions', '1', 'files', 'style.json')))
    assert.ok(!fs.existsSync(path.join(folder, '.versions', '1', 'files', 'frame.md')))

    // A change made outside the chat becomes its own version first; then going back to the start undoes both.
    fs.writeFileSync(path.join(folder, 'frame.md'), '# by hand')
    const back = await app.versions.restoreVersion(folder, 0)
    let view = app.versions.styleVersions(folder)
    assert.deepEqual(view.versions.map((version) => version.message), ['Starting point', 'warmer colours', 'Changed outside the chat', 'Went back to the starting point'])
    assert.equal(view.current, back)
    assert.equal(fs.readFileSync(json, 'utf8'), original)
    assert.equal(fs.existsSync(path.join(folder, 'frame.md')), false)
    assert.equal(fs.existsSync(path.join(folder, 'refs', 'note.txt')), false)

    // Going back is a version too: back to v2 brings the hand edit and the warm palette again.
    await app.versions.restoreVersion(folder, 2)
    assert.equal(fs.readFileSync(path.join(folder, 'frame.md'), 'utf8'), '# by hand')
    assert.match(fs.readFileSync(json, 'utf8'), /#ff8800/)
    view = app.versions.styleVersions(folder)
    assert.equal(view.versions.at(-1).message, 'Went back to v2')
    // The chat's own folders are never part of a version.
    assert.ok(view.versions.every((version) => version.files.every((file) => !file.includes('.chat/') && !file.includes('.versions/'))))
  } finally {
    await cleanup()
  }
})

/** fs/promises with copyFile and rm that a test can make fail, as a file open in another program does on Windows. */
function hookedPromises() {
  const real = require('node:fs/promises')
  const hooks = { copyFile: null, rm: null }
  return {
    hooks,
    wrapped: {
      ...real,
      copyFile: (...args) => (hooks.copyFile ? hooks.copyFile(...args) : real.copyFile(...args)),
      rm: (...args) => (hooks.rm ? hooks.rm(...args) : real.rm(...args))
    }
  }
}

const inUse = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })

/** A style at v1 with three changed files, the folder, and every file's text. */
async function styleAtV1(app, storage) {
  app.chat.createStyle('locked', 'Locked')
  const folder = path.join(storage, 'styles', 'locked')
  await app.versions.ensureBaseline(folder)
  for (const name of ['a.txt', 'm.txt', 'z.txt']) fs.writeFileSync(path.join(folder, name), `v1 ${name}`)
  assert.equal(await app.versions.recordVersion(folder, 'three files'), 1)
  const snapshot = () => Object.fromEntries(['a.txt', 'm.txt', 'z.txt', 'style.json'].map((name) => {
    const file = path.join(folder, name)
    return [name, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null]
  }))
  return { folder, snapshot }
}

test('going back with a file open elsewhere puts back what it changed, says which file, and leaves no stray version (BUG-123)', async () => {
  const { hooks, wrapped } = hookedPromises()
  const { app, storage, cleanup } = workspace(null, wrapped)
  try {
    const { folder, snapshot } = await styleAtV1(app, storage)
    const before = snapshot()
    // Going back to the start removes the three files; the second removal fails as a locked file does.
    let removals = 0
    hooks.rm = (target, options) => {
      if (path.dirname(path.resolve(target)) === path.resolve(folder) && /\.txt$/.test(target) && ++removals === 2) throw inUse()
      return require('node:fs/promises').rm(target, options)
    }
    await assert.rejects(app.versions.restoreVersion(folder, 0), (error) => {
      assert.match(error.message, /[amz]\.txt is open in another program/)
      assert.match(error.message, /Nothing was changed/)
      return true
    })
    assert.ok(removals >= 2, 'one file was already removed when the second failed')
    assert.deepEqual(snapshot(), before, 'the style is exactly as it was')
    // Nothing is recorded as changed outside the chat, now or at the next check.
    assert.deepEqual(app.versions.styleVersions(folder).versions.map((version) => version.message), ['Starting point', 'three files'])
    hooks.rm = null
    assert.equal(await app.versions.recordVersion(folder, 'Changed outside the chat'), null)
    // With the file closed, going back works.
    await app.versions.restoreVersion(folder, 0)
    assert.equal(fs.existsSync(path.join(folder, 'a.txt')), false)
  } finally { await cleanup() }
})

test('a go-back that can neither finish nor be undone is recorded under its own name, and going back again finishes it (BUG-123)', async () => {
  const { hooks, wrapped } = hookedPromises()
  const { app, storage, cleanup } = workspace(null, wrapped)
  try {
    const { folder } = await styleAtV1(app, storage)
    fs.writeFileSync(path.join(folder, 'a.txt'), 'by hand')
    fs.writeFileSync(path.join(folder, 'm.txt'), 'by hand too')
    await app.versions.recordVersion(folder, 'edited a and m')
    // Back to v1 writes a.txt and m.txt back. The first write works; from then on the folder's files
    // are locked, so the second write fails and so does putting the first one back.
    let writes = 0
    hooks.copyFile = (source, target) => {
      if (path.dirname(path.resolve(target)) === path.resolve(folder) && ++writes > 1) throw inUse()
      return require('node:fs/promises').copyFile(source, target)
    }
    await assert.rejects(app.versions.restoreVersion(folder, 1), /open in another program, so going back stopped partway/)
    // The mixed state is recorded under a name that says what happened, not as an outside change.
    const messages = app.versions.styleVersions(folder).versions.map((version) => version.message)
    assert.deepEqual(messages, ['Starting point', 'three files', 'edited a and m', 'Going back to v1 stopped partway'])
    hooks.copyFile = null
    await app.versions.restoreVersion(folder, 1)
    assert.equal(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), 'v1 a.txt')
    assert.equal(fs.readFileSync(path.join(folder, 'm.txt'), 'utf8'), 'v1 m.txt')
  } finally { await cleanup() }
})

test('a failed go-back after a rename that only changed letter case puts the file back, never deletes it (BUG-123)', async () => {
  const { hooks, wrapped } = hookedPromises()
  const { app, storage, cleanup } = workspace(null, wrapped)
  try {
    app.chat.createStyle('case', 'Case')
    const folder = path.join(storage, 'styles', 'case')
    fs.writeFileSync(path.join(folder, 'hero.png'), 'picture')
    fs.writeFileSync(path.join(folder, 'zz.txt'), 'last')
    await app.versions.ensureBaseline(folder)
    // v1: hero.png renamed to Hero.png (only the case), zz.txt removed.
    fs.renameSync(path.join(folder, 'hero.png'), path.join(folder, 'Hero.tmp'))
    fs.renameSync(path.join(folder, 'Hero.tmp'), path.join(folder, 'Hero.png'))
    fs.rmSync(path.join(folder, 'zz.txt'))
    assert.equal(await app.versions.recordVersion(folder, 'renamed'), 1)
    // Back to the start: writing zz.txt fails, after hero.png has been handled.
    hooks.copyFile = (source, target, ...rest) => {
      if (path.basename(source) === 'zz.txt') throw inUse()
      return require('node:fs/promises').copyFile(source, target, ...rest)
    }
    await assert.rejects(app.versions.restoreVersion(folder, 0), /zz\.txt is open in another program/)
    const names = fs.readdirSync(folder).filter((name) => /\.(png|txt)$/i.test(name))
    assert.ok(names.some((name) => name.toLowerCase() === 'hero.png'), `the picture is still there (${names.join(', ')})`)
    assert.equal(fs.readFileSync(path.join(folder, names.find((name) => name.toLowerCase() === 'hero.png')), 'utf8'), 'picture')
    hooks.copyFile = null
    await app.versions.restoreVersion(folder, 0)
    assert.equal(fs.readFileSync(path.join(folder, 'zz.txt'), 'utf8'), 'last')
  } finally { await cleanup() }
})

test('going back across a path that was a file and became a folder works (BUG-123)', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('kit', 'Kit')
    const folder = path.join(storage, 'styles', 'kit')
    fs.writeFileSync(path.join(folder, 'kit'), 'one file')
    await app.versions.ensureBaseline(folder)
    fs.rmSync(path.join(folder, 'kit'))
    fs.mkdirSync(path.join(folder, 'kit'))
    fs.writeFileSync(path.join(folder, 'kit', 'kit.js'), 'a folder now')
    await app.versions.recordVersion(folder, 'kit became a folder')
    await app.versions.restoreVersion(folder, 0)
    assert.equal(fs.readFileSync(path.join(folder, 'kit'), 'utf8'), 'one file')
    await app.versions.restoreVersion(folder, 1)
    assert.equal(fs.readFileSync(path.join(folder, 'kit', 'kit.js'), 'utf8'), 'a folder now')
  } finally { await cleanup() }
})

test('the last 30 versions are kept; older ones fold into the starting copy, which still restores', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('many', 'Many')
    const folder = path.join(storage, 'styles', 'many')
    await app.versions.ensureBaseline(folder)
    for (let n = 1; n <= 33; n++) {
      fs.writeFileSync(path.join(folder, 'frame.md'), `round ${n}`)
      const time = new Date(Date.now() + n * 1000)
      fs.utimesSync(path.join(folder, 'frame.md'), time, time)
      await app.versions.recordVersion(folder, `round ${n}`)
    }
    const view = app.versions.styleVersions(folder)
    assert.equal(view.versions.length, 31)
    assert.equal(view.versions[1].n, 4)
    await app.versions.restoreVersion(folder, 0)
    assert.equal(fs.readFileSync(path.join(folder, 'frame.md'), 'utf8'), 'round 3')
  } finally {
    await cleanup()
  }
})

test('damaged saved versions make going back refuse before any file changes', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('safe', 'Safe')
    const folder = path.join(storage, 'styles', 'safe')
    await app.versions.ensureBaseline(folder)
    fs.writeFileSync(path.join(folder, 'frame.md'), 'one')
    await app.versions.recordVersion(folder, 'one')
    fs.writeFileSync(path.join(folder, 'frame.md'), 'two')
    await app.versions.recordVersion(folder, 'two')

    // A version that lists a file it no longer holds (a cleanup cut short) would read as "removed".
    fs.rmSync(path.join(folder, '.versions', '1', 'files', 'frame.md'))
    await assert.rejects(app.versions.restoreVersion(folder, 1), /damaged/)
    assert.equal(fs.readFileSync(path.join(folder, 'frame.md'), 'utf8'), 'two')
    assert.ok(fs.existsSync(path.join(folder, 'style.json')))

    // No starting copy: going back to the start would remove every file.
    fs.rmSync(path.join(folder, '.versions', 'baseline'), { recursive: true })
    await assert.rejects(app.versions.restoreVersion(folder, 0), /damaged/)
    assert.ok(fs.existsSync(path.join(folder, 'style.json')))

    // A lost index starts the history again, without the old version folders.
    fs.rmSync(path.join(folder, '.versions', 'index.json'))
    await app.versions.ensureBaseline(folder)
    assert.deepEqual(app.versions.styleVersions(folder).versions.map((version) => version.n), [0])
    assert.equal(fs.existsSync(path.join(folder, '.versions', '2')), false)
  } finally {
    await cleanup()
  }
})

test('a damaged list of versions is made again from the versions, and a locked one touches nothing (BUG-215)', async () => {
  const damages = { zeros: Buffer.alloc(400), 'half a file': Buffer.from('{"tracked":{"frame.md"'), 'other JSON': Buffer.from('[]') }
  for (const [what, damaged] of Object.entries(damages)) {
    let held = false
    const readFileSync = (target, ...rest) => {
      if (held && String(target).endsWith('index.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return fs.readFileSync(target, ...rest)
    }
    const { app, storage, cleanup } = workspace({ ...fs, readFileSync })
    try {
      app.chat.createStyle('cut', 'Cut')
      const folder = path.join(storage, 'styles', 'cut')
      const frame = path.join(folder, 'frame.md')
      const index = path.join(folder, '.versions', 'index.json')
      await app.versions.ensureBaseline(folder)
      for (const text of ['one', 'two, longer', 'three, longer still']) {
        fs.writeFileSync(frame, text)
        await app.versions.recordVersion(folder, text)
      }
      const versions = () => app.versions.styleVersions(folder).versions.map(({ n }) => n)

      // Held by another program for a moment: nothing is made again or removed.
      const before = fs.readFileSync(index)
      held = true
      await assert.rejects(app.versions.ensureBaseline(folder), /can’t be read right now/, what)
      await assert.rejects(app.versions.restoreVersion(folder, 1), /can’t be read right now/, what)
      held = false
      assert.deepEqual(fs.readFileSync(index), before)

      fs.writeFileSync(index, damaged)
      assert.notEqual(app.versions.styleVersions(folder).versions[0].at.slice(0, 4), '1970', 'the start keeps its date')
      await app.versions.ensureBaseline(folder)
      assert.deepEqual(versions(), [0, 1, 2, 3], what)
      assert.equal(await app.versions.recordVersion(folder, 'nothing changed'), null, 'the files are still known')

      // A change made while the list was damaged is one more version, and going back works.
      fs.writeFileSync(index, damaged)
      fs.writeFileSync(frame, 'changed meanwhile')
      assert.equal(await app.versions.restoreVersion(folder, 1), 5, what)
      assert.equal(fs.readFileSync(frame, 'utf8'), 'one')
      await app.versions.restoreVersion(folder, 4)
      assert.equal(fs.readFileSync(frame, 'utf8'), 'changed meanwhile')

      // Versions that can't rebuild a state are kept aside, inside .versions, and the history starts again.
      fs.rmSync(path.join(folder, '.versions', '2', 'files'), { recursive: true })
      fs.writeFileSync(index, damaged)
      await assert.rejects(app.versions.restoreVersion(folder, 1), /versions of this style are damaged.*\.versions\/damaged-/, 'going back says why it can’t')
      assert.deepEqual(versions(), [0])
      const [aside] = fs.readdirSync(path.join(folder, '.versions')).filter((name) => name.startsWith('damaged-'))
      assert.ok(app.versions.styleVersions(folder).versions[0].message.includes(aside), 'and the page says where they are')
      assert.equal(fs.readFileSync(path.join(folder, '.versions', aside, '1', 'files', 'frame.md'), 'utf8'), 'one')
      assert.equal(fs.readFileSync(frame, 'utf8'), 'changed meanwhile', 'the style itself is untouched')
      assert.deepEqual(fs.readdirSync(folder).filter((name) => name.startsWith('damaged')), [])
    } finally {
      await cleanup()
    }
  }
})

test('the skills list: user skills and enabled plugins’ skills, without armaan-longform', async () => {
  const { app, claude, cleanup } = workspace()
  try {
    const user = path.join(claude, 'skills', 'design-md')
    fs.mkdirSync(user, { recursive: true })
    fs.writeFileSync(path.join(user, 'SKILL.md'), '---\nname: design-md\ndescription: "Brand looks"\n---\nbody')
    const plugin = path.join(claude, 'plugins', 'cache', 'ui', '1.0.0')
    fs.mkdirSync(path.join(plugin, 'skills', 'ui-styling'), { recursive: true })
    fs.writeFileSync(path.join(plugin, 'skills', 'ui-styling', 'SKILL.md'), '---\nname: ui-styling\ndescription: Styling\n---\n')
    const off = path.join(claude, 'plugins', 'cache', 'off', '1.0.0')
    fs.mkdirSync(path.join(off, 'skills', 'hidden'), { recursive: true })
    fs.writeFileSync(path.join(off, 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\n---\n')
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'ui-pro@market': true, 'off@market': false } }))
    fs.writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'ui-pro@market': [{ installPath: plugin }], 'off@market': [{ installPath: off }] } }))
    // A linked skill folder counts too.
    const shared = path.join(claude, 'elsewhere', 'no-slop')
    fs.mkdirSync(shared, { recursive: true })
    fs.writeFileSync(path.join(shared, 'SKILL.md'), '---\nname: no-slop\ndescription: Plain words\n---\n')
    fs.symlinkSync(shared, path.join(claude, 'skills', 'no-slop'), 'junction')
    const names = app.skills.installedSkills().map((skill) => skill.name)
    assert.deepEqual(names, ['design-md', 'no-slop', 'ui-pro:ui-styling'])
    assert.equal(app.skills.installedSkills()[0].description, 'Brand looks')
  } finally {
    await cleanup()
  }
})

test('the reference board: pictures checked by their bytes, at most 3 starred, removal deletes the file', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('board', 'Board')
    let view = await app.refs.addBoardPictureBytes('board', new Uint8Array(png()))
    assert.equal(view.refs.length, 1)
    const first = view.refs[0]
    assert.ok(fs.existsSync(path.join(storage, 'styles', 'board', 'refs', 'inputs', first.name)))
    if (ENGINE_PYTHON) assert.ok(first.colours.length >= 1, 'the engine found its colours')
    await assert.rejects(app.refs.addBoardPictureBytes('board', new Uint8Array(Buffer.from('<svg/>'))), /PNG, JPG and WebP/)
    for (let n = 0; n < 3; n++) view = await app.refs.addBoardPictureBytes('board', new Uint8Array(png()))
    for (const ref of view.refs.slice(0, 3)) view = await app.refs.starBoardRef('board', ref.id, true)
    await assert.rejects(app.refs.starBoardRef('board', view.refs[3].id, true), /at most 3/)
    view = await app.refs.removeBoardRef('board', first.id)
    assert.equal(view.refs.length, 3)
    assert.equal(fs.existsSync(path.join(storage, 'styles', 'board', 'refs', 'inputs', first.name)), false)
    // Website addresses are checked before anything is fetched.
    await assert.rejects(app.refs.addBoardLink('board', 'http://127.0.0.1/page'), /public web address/)
    // BUG-053: oversized bytes reject before copying (Buffer.from) and accept Uint8Array subarrays with byteOffset > 0.
    const big = new Uint8Array(16 * 1024 * 1024)
    const origFrom = Buffer.from
    let copiedBig = false
    Buffer.from = function (...args) {
      if (args[0] === big || args[0] === big.buffer) copiedBig = true
      return origFrom.apply(Buffer, args)
    }
    try {
      await assert.rejects(app.refs.addBoardPictureBytes('board', big), /up to 15 MB/)
      assert.equal(copiedBig, false, 'oversized payload must be rejected before Buffer.from copies it')
    } finally {
      Buffer.from = origFrom
    }
    const valid = png()
    const padded = new Uint8Array(valid.length + 8)
    padded.set(valid, 5)
    const subarray = new Uint8Array(padded.buffer, 5, valid.length)
    view = await app.refs.addBoardPictureBytes('board', subarray)
    assert.equal(view.refs.length, 4)
  } finally {
    await cleanup()
  }
})

/** A fake Claude Code first on PATH that streams like the real one, records its args and prompt, and edits style.json. */
function fakeClaude(dir, mode = 'ok') {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'mode.txt'), mode)
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
let prompt = ''
process.stdin.on('data', (chunk) => { prompt += chunk })
process.stdin.on('end', () => {
  fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ args, prompt, cwd: process.cwd() }) + '\\n')
  const mode = fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim()
  if (mode === 'stale-stderr' && args.includes('--resume')) {
    // As the real CLI may: the reason on stderr only, before any output.
    process.stderr.write('No conversation found with session ID: ' + args[args.indexOf('--resume') + 1] + '\\n')
    process.exit(1)
  }
  if (mode === 'stale' && args.includes('--resume')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'No conversation found with session ID ' + args[args.indexOf('--resume') + 1] }))
    process.exit(1)
  }
  const session = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '22222222-3333-4444-8555-666666666666'
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session }))
  const file = path.join(process.cwd(), 'style.json')
  if (mode === 'delete-style') fs.rmSync(file)
  else {
    const style = JSON.parse(fs.readFileSync(file, 'utf8'))
    style.palette = { warm: { hex: '#ff8800', role: 'warm' } }
    fs.writeFileSync(file, JSON.stringify(style, null, 2))
  }
  const answer = () => {
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm-' + Date.now(), content: [{ type: 'text', text: 'Made the palette warmer.' }] } }))
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: session, usage: { input_tokens: 10, output_tokens: 5 } }))
  }
  if (!mode.startsWith('extra')) return answer()
  // extra: past the plan's limit, on paid extra usage. extra-over: the plan pays again. Then it waits for the mode "go".
  const pays = (isUsingOverage) => console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage } }))
  pays(true)
  if (mode === 'extra-over') pays(false)
  fs.writeFileSync(path.join(__dirname, 'waiting'), '')
  const timer = setInterval(() => {
    if (fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim() !== 'go') return
    clearInterval(timer)
    answer()
  }, 20)
})
`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0\\fake-claude.js" %*\r\n')
  else {
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-claude.js'))})\n`)
    fs.chmodSync(path.join(bin, 'claude'), 0o755)
  }
  const pathBefore = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${pathBefore}`
  return {
    calls: () => { try { return fs.readFileSync(path.join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) } catch { return [] } },
    mode: (next) => fs.writeFileSync(path.join(bin, 'mode.txt'), next),
    waiting: () => fs.existsSync(path.join(bin, 'waiting')),
    restore: () => { process.env.PATH = pathBefore }
  }
}

test('switching paid extra usage off ends a style reply that is paying, and leaves one the plan pays for again (BUG-248)', async () => {
  for (const mode of ['extra', 'extra-over']) {
    const { app, dir, cleanup } = workspace()
    const claude = fakeClaude(dir, mode)
    try {
      app.updateLongformSettings({ extraUsage: true })
      app.chat.createStyle('chat', 'Chat')
      app.chat.sendStyleMessage('chat', { text: 'Warmer.', model: 'sonnet', effort: 'medium' })
      await until('Claude to wait', () => claude.waiting())
      // What it printed has to be read here too.
      await until('the note', () => /paid extra usage/.test(JSON.stringify(app.chat.styleChatView('chat').messages)))
      await new Promise((resolve) => setTimeout(resolve, 300))
      app.updateLongformSettings({ extraUsage: false })
      app.endExtraUsage()
      if (mode === 'extra-over') claude.mode('go')
      await until('the end', () => !app.chat.styleChatView('chat').running)
      const reply = app.chat.styleChatView('chat').messages.at(-1)
      if (mode === 'extra') assert.match(reply.error, /paid extra usage, which is off/)
      else assert.deepEqual([reply.error ?? null, reply.text], [null, 'Made the palette warmer.'])
    } finally {
      claude.mode('go')
      claude.restore()
      await cleanup()
    }
  }
})

test('a chat message runs Claude in the style folder, streams the reply, saves the session and makes a version; the next one resumes on its own model', async () => {
  const { app, dir, storage, claude: claudeDir, cleanup } = workspace()
  const user = path.join(claudeDir, 'skills', 'design-md')
  fs.mkdirSync(user, { recursive: true })
  fs.writeFileSync(path.join(user, 'SKILL.md'), '---\nname: design-md\ndescription: Brand looks\n---\n')
  const claude = fakeClaude(dir)
  try {
    app.chat.createStyle('chat', 'Chat')
    app.chat.setStyleSkills('chat', ['design-md'])
    let view = app.chat.sendStyleMessage('chat', { text: 'Warmer colours, please.', model: 'sonnet', effort: 'medium' })
    assert.equal(view.running, true)
    assert.throws(() => app.chat.sendStyleMessage('chat', { text: 'again', model: 'sonnet', effort: 'medium' }), /already being written/)
    // While the reply is written, the style's files are the chat's.
    await assert.rejects(app.refs.addBoardPictureBytes('chat', new Uint8Array(png())), /changing this style/)
    assert.throws(() => app.styles.deleteStyle('chat'), /changing this style/)
    await until('the reply', () => !app.chat.styleChatView('chat').running)
    view = app.chat.styleChatView('chat')
    const reply = view.messages[1]
    assert.equal(reply.text, 'Made the palette warmer.')
    assert.equal(reply.tokens, 15)
    assert.equal(reply.version, 1, reply.error)
    const first = claude.calls()[0]
    assert.equal(path.resolve(first.cwd), path.resolve(path.join(storage, 'styles', 'chat')))
    assert.match(first.prompt, /task=style-chat style=/)
    assert.match(first.prompt, /Skills ticked for this style: design-md/)
    assert.match(first.prompt, /The person says:\nWarmer colours, please\./)
    assert.ok(!first.args.includes('--resume'))
    const saved = JSON.parse(fs.readFileSync(path.join(storage, 'styles', 'chat', '.chat', 'conversation.json'), 'utf8'))
    assert.equal(saved.sessionId, '22222222-3333-4444-8555-666666666666')

    // The next message continues the session, on the model chosen for it, without repeating the setup.
    app.chat.sendStyleMessage('chat', { text: 'Now a little cooler.', model: 'haiku', effort: 'low' })
    await until('the second reply', () => !app.chat.styleChatView('chat').running)
    const second = claude.calls()[1]
    assert.equal(second.args[second.args.indexOf('--resume') + 1], '22222222-3333-4444-8555-666666666666')
    assert.equal(second.args[second.args.indexOf('--model') + 1], 'haiku')
    assert.equal(second.args[second.args.indexOf('--effort') + 1], 'low')
    assert.equal(second.prompt, 'Now a little cooler.')
  } finally {
    claude.restore()
    await cleanup()
  }
})

for (const [mode, how] of [['stale', 'in its result'], ['stale-stderr', 'on stderr only']]) test(`a session that can’t continue (said ${how}) starts again with a summary of the chat`, async () => {
  const { app, dir, cleanup } = workspace()
  const claude = fakeClaude(dir)
  try {
    app.chat.createStyle('stale', 'Stale')
    app.chat.sendStyleMessage('stale', { text: 'Make it blue.', model: 'sonnet', effort: 'medium' })
    await until('the first reply', () => !app.chat.styleChatView('stale').running)
    claude.mode(mode)
    app.chat.sendStyleMessage('stale', { text: 'And bolder type.', model: 'opus', effort: 'medium' })
    await until('the second reply', () => !app.chat.styleChatView('stale').running)
    const calls = claude.calls()
    assert.equal(calls.length, 3)
    assert.ok(calls[1].args.includes('--resume'))
    assert.ok(!calls[2].args.includes('--resume'))
    assert.match(calls[2].prompt, /What was said so far:\nPerson: Make it blue\.\nYou: Made the palette warmer\./)
    assert.match(calls[2].prompt, /The person says:\nAnd bolder type\./)
    assert.equal(app.chat.styleChatView('stale').messages[3].error, undefined)
  } finally {
    claude.restore()
    await cleanup()
  }
})

test('a reply that removes style.json leaves the chat, the list and Go back working', async () => {
  const { app, dir, storage, cleanup } = workspace()
  const claude = fakeClaude(dir, 'delete-style')
  try {
    app.chat.createStyle('gone', 'Gone')
    app.chat.sendStyleMessage('gone', { text: 'Start over.', model: 'sonnet', effort: 'medium' })
    await until('the reply', () => !app.chat.styleChatView('gone').running)
    const folder = path.join(storage, 'styles', 'gone')
    assert.equal(fs.existsSync(path.join(folder, 'style.json')), false)
    // Listed as damaged, so the workspace can still open it.
    const listed = app.styles.styleLibrary().find((style) => style.name === 'gone')
    assert.ok(listed && !listed.complete)
    assert.doesNotThrow(() => app.chat.stopStyleMessage('gone'))
    const versions = app.chat.styleVersionsView('gone')
    assert.equal(versions.versions.at(-1).message, 'Start over.', JSON.stringify(app.chat.styleChatView('gone').messages.at(-1)))
    await app.chat.restoreStyleVersion('gone', 0)
    assert.ok(fs.existsSync(path.join(folder, 'style.json')))
  } finally {
    claude.restore()
    await cleanup()
  }
})

test('a video’s copy of a style leaves the workspace’s own folders out', async () => {
  const { app, cleanup } = workspace()
  try {
    const root = path.join('S', 'styles', 'warm')
    assert.equal(app.styleCopyFilter(root, root), true)
    assert.equal(app.styleCopyFilter(root, path.join(root, 'style.json')), true)
    // The reference board is the workspace's: no video task reads it (Phase 9 review).
    assert.equal(app.styleCopyFilter(root, path.join(root, 'refs', 'inputs', 'board.json')), false)
    assert.equal(app.styleCopyFilter(root, path.join(root, 'refs', 'style-sample.png')), true)
    for (const own of ['.chat', '.versions', '.work', 'runner']) {
      assert.equal(app.styleCopyFilter(root, path.join(root, own)), false)
      assert.equal(app.styleCopyFilter(root, path.join(root, own, 'conversation.json')), false)
    }
    for (const mixed of ['.Chat', '.Versions', '.Work', 'Runner']) {
      assert.equal(app.styleCopyFilter(root, path.join(root, mixed)), false)
      assert.equal(app.styleCopyFilter(root, path.join(root, mixed, 'conversation.json')), false)
    }
    assert.equal(app.styleCopyFilter(root, path.join(root, 'Refs', 'Inputs', 'board.json')), false)
    assert.equal(app.styleCopyFilter(root, path.join(root, '.chat.', 'a.json')), false)
    assert.equal(app.styleCopyFilter(root, path.join(root, 'runner ', 'a.json')), false)
    assert.equal(app.styleCopyFilter(root, path.join(root, 'characters', '.chat')), true)
  } finally {
    await cleanup()
  }
})

test('a new video that can’t be put in the list leaves no folder behind (BUG-272)', async () => {
  let blocked = true
  const renameSync = (from, to) => {
    if (blocked && path.basename(to) === 'videos.json') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    return fs.renameSync(from, to)
  }
  const { app, storage, cleanup } = workspace({ ...fs, renameSync })
  try {
    app.chat.createStyle('plain', 'Plain')
    const request = {
      topic: 'Never listed', style: 'plain', newStyle: false, format: 'landscape', targetMinutes: 6, audience: '', angle: '', notes: '',
      researchMode: 'auto', youtube: false, runMode: 'phases', autonomous: false, voice: null, models: app.loadLongformSettings().tasks
    }
    await assert.rejects(() => app.createVideoFiles(request), /EBUSY/)
    assert.deepEqual(fs.readdirSync(path.join(storage, 'projects')), [])
    blocked = false
    const video = await app.createVideoFiles(request)
    assert.equal(path.basename(video.folder), 'never-listed', 'the name is free again')
  } finally {
    await cleanup()
  }
})

test('a style another video is still making can’t be used for a new video until it is done (BUG-221)', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    const request = (topic, style, newStyle) => ({
      topic, style, newStyle, format: 'landscape', targetMinutes: 6, audience: '', angle: '', notes: '',
      researchMode: 'auto', youtube: false, runMode: 'phases', autonomous: false, voice: null, models: app.loadLongformSettings().tasks
    })
    const first = await app.createVideoFiles(request('The first video', 'fresh', true))
    // The skill writes style.json early; the characters and the voice come much later.
    fs.mkdirSync(path.join(storage, 'styles', 'fresh'), { recursive: true })
    fs.writeFileSync(path.join(storage, 'styles', 'fresh', 'style.json'), JSON.stringify({ name: 'fresh', title: 'Fresh' }))
    const file = path.join(first.folder, 'project.json')
    const project = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const status of ['running', 'paused', 'interrupted', 'blocked']) {
      fs.writeFileSync(file, JSON.stringify({ ...project, phases: { ...project.phases, style: { ...project.phases.style, status } } }))
      await assert.rejects(() => app.createVideoFiles(request('The second video', 'fresh', false)), /still being made by “The first video”/)
    }
    assert.deepEqual(fs.readdirSync(path.join(storage, 'projects')), [path.basename(first.folder)], 'nothing is left of the refused ones')
    fs.writeFileSync(file, JSON.stringify({ ...project, phases: { ...project.phases, style: { ...project.phases.style, status: 'done' } } }))
    assert.ok(fs.existsSync((await app.createVideoFiles(request('The second video', 'fresh', false))).folder))
  } finally {
    await cleanup()
  }
})

test('createVideoFiles refuses a link inside a style or a linked style folder without copying outside files', async () => {
  const { directoryLinkType } = require('../support/symlinks.cjs')
  if (!directoryLinkType) return
  const { app, dir, storage, cleanup } = workspace()
  try {
    const outside = path.join(dir, 'outside-secret')
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET')

    const style = path.join(storage, 'styles', 'linked-create')
    fs.mkdirSync(style, { recursive: true })
    fs.writeFileSync(path.join(style, 'style.json'), JSON.stringify({ name: 'linked-create', title: 'Linked' }))
    fs.symlinkSync(outside, path.join(style, 'refs-link'), directoryLinkType)

    const request = {
      topic: 'Linked style test',
      style: 'linked-create',
      newStyle: false,
      format: 'landscape',
      targetMinutes: 6,
      audience: '',
      angle: '',
      notes: '',
      researchMode: 'auto',
      youtube: false,
      runMode: 'one-go',
      autonomous: false,
      voice: null,
      models: app.loadLongformSettings().tasks
    }
    await assert.rejects(() => app.createVideoFiles(request), /link to another folder/)
    const projects = path.join(storage, 'projects')
    assert.deepEqual(fs.existsSync(projects) ? fs.readdirSync(projects) : [], [])

    const linkedRoot = path.join(storage, 'styles', 'linked-root')
    fs.symlinkSync(style, linkedRoot, directoryLinkType)
    await assert.rejects(() => app.createVideoFiles({ ...request, style: 'linked-root' }), /link to another folder/)
    assert.deepEqual(fs.existsSync(projects) ? fs.readdirSync(projects) : [], [])
  } finally {
    await cleanup()
  }
})

// BUG-098: Delete style is all-or-nothing. BUG-099: an unreadable chat file is never replaced by an empty one.
const busyError = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })

/** fs whose rename and rm can fail on cue. */
function hookedFs() {
  const hooks = { rename: null, rm: null }
  const wrapped = {
    ...fs,
    renameSync: (...args) => (hooks.rename ? hooks.rename(...args) : fs.renameSync(...args)),
    rmSync: (...args) => (hooks.rm ? hooks.rm(...args) : fs.rmSync(...args))
  }
  return { hooks, wrapped }
}

const listed = (app, name) => app.styles.styleLibrary().some((style) => style.name === name)

test('deleting a style with a file held open changes nothing, and Delete works once it is closed', async () => {
  const { hooks, wrapped } = hookedFs()
  const { app, storage, cleanup } = workspace(wrapped)
  try {
    app.chat.createStyle('look', 'Look')
    const folder = path.join(storage, 'styles', 'look')
    hooks.rename = (from, to) => {
      if (path.resolve(from) === path.resolve(folder)) throw busyError()
      return fs.renameSync(from, to)
    }
    // Deleting it in place would get as far as style.json.
    hooks.rm = (target, options) => {
      if (path.resolve(target) === path.resolve(folder)) {
        fs.rmSync(path.join(folder, 'style.json'), { force: true })
        throw busyError()
      }
      return fs.rmSync(target, options)
    }
    assert.throws(() => app.styles.deleteStyle('look'), /open in another program/)
    assert.ok(fs.existsSync(path.join(folder, 'style.json')), 'nothing was removed')
    assert.ok(listed(app, 'look'))
    hooks.rename = null
    hooks.rm = null
    app.styles.deleteStyle('look')
    assert.equal(fs.existsSync(folder), false)
    assert.ok(!listed(app, 'look'))
  } finally { await cleanup() }
})

test('a deleted style’s files still in use are removed later, and its name is free at once', async () => {
  const { hooks, wrapped } = hookedFs()
  const { app, storage, cleanup } = workspace(wrapped)
  try {
    app.chat.createStyle('look', 'Look')
    hooks.rm = (target, options) => {
      if (path.basename(target).startsWith('.deleting-')) throw busyError()
      return fs.rmSync(target, options)
    }
    app.styles.deleteStyle('look')
    assert.ok(!listed(app, 'look'))
    const trash = () => fs.readdirSync(path.join(storage, 'styles')).filter((name) => name.startsWith('.deleting-'))
    assert.equal(trash().length, 1)
    hooks.rm = null
    app.chat.createStyle('look', 'Look again')
    assert.ok(listed(app, 'look'))
    await app.styles.sweepDeletingStyles()
    assert.deepEqual(trash(), [])
  } finally { await cleanup() }
})

test('a leftover folder by a style’s name is told apart from a real style', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    fs.mkdirSync(path.join(storage, 'styles', 'ghost', 'images'), { recursive: true })
    assert.throws(() => app.chat.createStyle('ghost', 'Ghost'), /left in the styles folder/)
    app.chat.createStyle('real', 'Real')
    assert.throws(() => app.chat.createStyle('real', 'Again'), /already exists/)
  } finally { await cleanup() }
})

test('an unreadable chat file is shown as a problem, kept aside on the next change, and never replaced by an empty chat', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('broken', 'Broken')
    const chat = path.join(storage, 'styles', 'broken', '.chat')
    fs.writeFileSync(path.join(chat, 'conversation.json'), '{not json')
    const view = app.chat.styleChatView('broken')
    assert.match(view.notice ?? '', /can’t be read/)
    assert.equal(fs.readFileSync(path.join(chat, 'conversation.json'), 'utf8'), '{not json', 'looking at it changes nothing')
    app.chat.setStyleSkills('broken', [])
    const kept = fs.readdirSync(chat).filter((name) => /^conversation\.damaged-.*\.json$/.test(name))
    assert.equal(kept.length, 1)
    assert.equal(fs.readFileSync(path.join(chat, kept[0]), 'utf8'), '{not json')
    assert.equal(app.chat.styleChatView('broken').notice ?? null, null, 'the new chat reads fine')
    // Readable, but not a chat: kept aside the same way.
    fs.writeFileSync(path.join(chat, 'conversation.json'), JSON.stringify({ messages: 'oops' }))
    assert.match(app.chat.styleChatView('broken').notice ?? '', /can’t be read/)
  } finally { await cleanup() }
})

test('an unreadable chat file that can’t be moved aside is never written over', async () => {
  const { hooks, wrapped } = hookedFs()
  const { app, storage, cleanup } = workspace(wrapped)
  try {
    app.chat.createStyle('stuck', 'Stuck')
    const file = path.join(storage, 'styles', 'stuck', '.chat', 'conversation.json')
    fs.writeFileSync(file, '{not json')
    hooks.rename = (from, to) => {
      if (path.resolve(from) === path.resolve(file)) throw busyError()
      return fs.renameSync(from, to)
    }
    assert.throws(() => app.chat.setStyleSkills('stuck', []), /can’t be read/)
    assert.equal(fs.readFileSync(file, 'utf8'), '{not json')
  } finally { await cleanup() }
})

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'

function makeFileSymlinkOrNull(target, link) {
  try {
    fs.symlinkSync(target, link, 'file')
    return true
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) return false
    throw err
  }
}

test('restoring a version refuses a dangling symlink directory pointing outside the style (BUG-004)', async () => {
  const { app, dir, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('dangle', 'Dangle')
    const folder = path.join(storage, 'styles', 'dangle')
    const nested = path.join(folder, 'assets', 'sub')
    fs.mkdirSync(nested, { recursive: true })
    fs.writeFileSync(path.join(nested, 'theme.json'), '{"ok":true}')
    await app.versions.ensureBaseline(folder)
    fs.rmSync(path.join(folder, 'assets'), { recursive: true, force: true })
    await app.versions.recordVersion(folder, 'removed assets')

    const outside = path.join(dir, 'outside-target')
    fs.mkdirSync(outside, { recursive: true })
    fs.symlinkSync(outside, path.join(folder, 'assets'), dirLinkType)
    fs.rmSync(outside, { recursive: true, force: true })

    await assert.rejects(app.versions.restoreVersion(folder, 0), /link/i)
    assert.equal(fs.existsSync(path.join(outside, 'sub', 'theme.json')), false)
  } finally { await cleanup() }
})

test('restoring a version never follows a symlink file outside the style (BUG-004)', async () => {
  const realFs = require('node:fs')
  const { app, dir: workDir, storage: workStorage, cleanup } = workspace(null, null)
  try {
    app.chat.createStyle('symfile', 'Symfile')
    const folder = path.join(workStorage, 'styles', 'symfile')
    const targetFile = path.join(folder, 'palette.json')
    fs.writeFileSync(targetFile, '{"v":0}')
    await app.versions.ensureBaseline(folder)
    fs.rmSync(targetFile)
    await app.versions.recordVersion(folder, 'deleted palette')

    const sentinel = path.join(workDir, 'sentinel.txt')
    fs.writeFileSync(sentinel, 'KEEP-ME')
    if (makeFileSymlinkOrNull(sentinel, targetFile)) {
      await assert.rejects(app.versions.restoreVersion(folder, 0), /link/i)
      assert.equal(realFs.readFileSync(sentinel, 'utf8'), 'KEEP-ME')
    } else {
      // Unprivileged Windows without Developer Mode: simulate a symlink entry via lstatSync.
      const wrappedFs = {
        ...realFs,
        lstatSync: (p, opts) => {
          if (path.resolve(p) === path.resolve(targetFile)) {
            return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, size: 0, mtimeMs: 0 }
          }
          return realFs.lstatSync(p, opts)
        }
      }
      const envBefore = process.env.ARMAAN_LONGFORM_ROOT
      process.env.ARMAAN_LONGFORM_ROOT = workStorage
      const { electron } = fakeElectron(workDir)
      const mocked = loadMain("export * as versions from './src/main/longform/style-versions'", { electron, fs: wrappedFs })
      try {
        await assert.rejects(mocked.versions.restoreVersion(folder, 0), /link/i)
      } finally {
        if (envBefore === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
        else process.env.ARMAAN_LONGFORM_ROOT = envBefore
      }
    }
  } finally { await cleanup() }
})

test('pruning old versions never writes or deletes through a symlink in baseline (BUG-004)', async () => {
  const { app, dir, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('prunesym', 'Prunesym')
    const folder = path.join(storage, 'styles', 'prunesym')
    await app.versions.ensureBaseline(folder)
    const outside = path.join(dir, 'outside-baseline')
    fs.mkdirSync(outside, { recursive: true })
    const sentinel = path.join(outside, 'note.txt')
    fs.writeFileSync(sentinel, 'OUTSIDE')

    // v1 deletes sub/note.txt; v2 writes sub/note.txt; v3..v31 force v1 and v2 to prune.
    fs.mkdirSync(path.join(folder, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'sub', 'note.txt'), 'v1')
    const t1 = new Date(Date.now() + 1000)
    fs.utimesSync(path.join(folder, 'sub', 'note.txt'), t1, t1)
    await app.versions.recordVersion(folder, 'round 1')

    fs.rmSync(path.join(folder, 'sub'), { recursive: true, force: true })
    await app.versions.recordVersion(folder, 'round 2')

    const baseSub = path.join(folder, '.versions', 'baseline', 'sub')
    fs.mkdirSync(path.dirname(baseSub), { recursive: true })
    fs.symlinkSync(outside, baseSub, dirLinkType)

    for (let n = 3; n <= 32; n++) {
      fs.writeFileSync(path.join(folder, 'frame.md'), `round ${n}`)
      const time = new Date(Date.now() + n * 1000)
      fs.utimesSync(path.join(folder, 'frame.md'), time, time)
      await app.versions.recordVersion(folder, `round ${n}`)
    }
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'OUTSIDE')
  } finally { await cleanup() }
})

test('putBack never follows a symlink placed during rollback (BUG-004)', async () => {
  const { hooks, wrapped } = hookedPromises()
  const { app, dir, storage, cleanup } = workspace(null, wrapped)
  try {
    app.chat.createStyle('rollsym', 'Rollsym')
    const folder = path.join(storage, 'styles', 'rollsym')
    fs.mkdirSync(path.join(folder, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'sub', 'a.txt'), 'v0 a')
    fs.writeFileSync(path.join(folder, 'z.txt'), 'v0 z')
    await app.versions.ensureBaseline(folder)
    // Modify both sub/a.txt and z.txt so sub/a.txt is restored first (and added to `changed`),
    // then failing on z.txt replaces `sub` with a symlink before putBack runs.
    fs.writeFileSync(path.join(folder, 'sub', 'a.txt'), 'v1 a')
    fs.writeFileSync(path.join(folder, 'z.txt'), 'v1 z')
    const t1 = new Date(Date.now() + 1000)
    fs.utimesSync(path.join(folder, 'sub', 'a.txt'), t1, t1)
    fs.utimesSync(path.join(folder, 'z.txt'), t1, t1)
    await app.versions.recordVersion(folder, 'v1')

    const outside = path.join(dir, 'outside-rollback')
    fs.mkdirSync(outside, { recursive: true })
    const sentinel = path.join(outside, 'a.txt')
    fs.writeFileSync(sentinel, 'SAFE')

    let replaced = false
    hooks.copyFile = (source, target, ...rest) => {
      if (path.basename(source) === 'z.txt' && !replaced) {
        replaced = true
        fs.rmSync(path.join(folder, 'sub'), { recursive: true, force: true })
        fs.symlinkSync(outside, path.join(folder, 'sub'), dirLinkType)
        throw inUse()
      }
      return require('node:fs/promises').copyFile(source, target, ...rest)
    }
    await assert.rejects(app.versions.restoreVersion(folder, 0), /stopped partway/)
    assert.equal(replaced, true)
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'SAFE')
  } finally { await cleanup() }
})

test('ensureBaseline refuses a symlinked .versions folder and restore refuses links before recording a version (BUG-004)', async () => {
  const { app, dir, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('vsym', 'Vsym')
    const folder = path.join(storage, 'styles', 'vsym')
    const outside = path.join(dir, 'outside-versions')
    const outsideBase = path.join(outside, 'baseline')
    fs.mkdirSync(outsideBase, { recursive: true })
    fs.writeFileSync(path.join(outsideBase, 'keep.txt'), 'KEEP')
    fs.symlinkSync(outside, path.join(folder, '.versions'), dirLinkType)
    await assert.rejects(app.versions.ensureBaseline(folder), /link/i)
    assert.equal(fs.readFileSync(path.join(outsideBase, 'keep.txt'), 'utf8'), 'KEEP')

    // restoreVersion refuses a symlink destination before recording phantom deletions in a new version.
    app.chat.createStyle('prerefuse', 'Prerefuse')
    const preFolder = path.join(storage, 'styles', 'prerefuse')
    fs.mkdirSync(path.join(preFolder, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(preFolder, 'assets', 'bg.png'), 'bg')
    await app.versions.ensureBaseline(preFolder)
    fs.rmSync(path.join(preFolder, 'assets'), { recursive: true, force: true })
    const outAssets = path.join(dir, 'outside-assets')
    fs.mkdirSync(outAssets, { recursive: true })
    fs.symlinkSync(outAssets, path.join(preFolder, 'assets'), dirLinkType)
    const before = app.versions.styleVersions(preFolder).versions.length
    await assert.rejects(app.versions.restoreVersion(preFolder, 0), /link/i)
    assert.equal(app.versions.styleVersions(preFolder).versions.length, before, 'must not record a version before rejecting')
  } finally { await cleanup() }
})

test('at 30 versions, going back gives the version that was asked for, also the start and the oldest (BUG-261)', async () => {
  const { app, storage, cleanup } = workspace()
  try {
    app.chat.createStyle('full', 'Full')
    const folder = path.join(storage, 'styles', 'full')
    const file = path.join(folder, 'frame.md')
    let tick = 0
    const write = (text) => {
      fs.writeFileSync(file, text)
      const time = new Date(Date.now() + ++tick * 1000)
      fs.utimesSync(file, time, time)
    }
    write('the start')
    await app.versions.ensureBaseline(folder)
    for (let n = 1; n <= 30; n++) {
      write(`round ${n}`)
      await app.versions.recordVersion(folder, `round ${n}`)
    }
    write('changed outside')
    await app.versions.restoreVersion(folder, 0)
    assert.equal(fs.readFileSync(file, 'utf8'), 'the start')
    let kept = app.versions.styleVersions(folder).versions.map((version) => version.n).filter((n) => n > 0).sort((a, b) => a - b)
    assert.equal(kept.length, 30, 'folded once the style is back')

    write('changed again')
    await app.versions.restoreVersion(folder, kept[0])
    assert.equal(fs.readFileSync(file, 'utf8'), `round ${kept[0]}`)
    kept = app.versions.styleVersions(folder).versions.filter((version) => version.n > 0)
    assert.equal(kept.length, 30)
  } finally {
    await cleanup()
  }
})

test('a ticked skill that is gone doesn’t stop the others from being saved (BUG-273)', async () => {
  const { app, claude, cleanup } = workspace()
  try {
    app.chat.createStyle('skilled', 'Skilled')
    const add = (name) => {
      fs.mkdirSync(path.join(claude, 'skills', name), { recursive: true })
      fs.writeFileSync(path.join(claude, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n`)
    }
    add('first')
    add('second')
    app.chat.setStyleSkills('skilled', ['first'])
    fs.rmSync(path.join(claude, 'skills', 'first'), { recursive: true })
    assert.deepEqual(app.chat.styleSkills('skilled').missing, ['first'])
    const saved = app.chat.setStyleSkills('skilled', ['first', 'second'])
    assert.deepEqual(saved.ticked, ['second'])
    assert.deepEqual(saved.missing, [])
    assert.throws(() => app.chat.setStyleSkills('skilled', ['never-there']), /isn’t installed/)
  } finally {
    await cleanup()
  }
})

test('pictures are all checked before the first is added, and those left out are counted (BUG-274)', async () => {
  const { app, dir, storage, electron, cleanup } = workspace()
  try {
    app.chat.createStyle('board', 'Board')
    const file = (name, bytes) => { fs.writeFileSync(path.join(dir, name), bytes); return path.join(dir, name) }
    const good = Array.from({ length: 8 }, (_, n) => file(`good${n}.png`, png()))
    let picked = []
    electron.dialog = { showOpenDialog: async () => ({ canceled: false, filePaths: picked }) }
    picked = [good[0], good[1], file('bad.png', Buffer.from('not a picture'))]
    await assert.rejects(app.refs.addBoardPictures({}, 'board'), /bad\.png isn’t a PNG.*nothing was added/)
    picked = [good[0], file('big.png', Buffer.alloc(15 * 1024 * 1024 + 1))]
    await assert.rejects(app.refs.addBoardPictures({}, 'board'), /big\.png is over 15 MB/)
    assert.equal(app.refs.styleBoard('board').refs.length, 0)
    // A board file that can't be read: nothing is added, and its picture stays.
    const inputs = path.join(storage, 'styles', 'board', 'refs', 'inputs')
    fs.mkdirSync(inputs, { recursive: true })
    fs.writeFileSync(path.join(inputs, 'board.json'), '{ half')
    fs.writeFileSync(path.join(inputs, 'board.png'), 'drawn')
    picked = [good[0]]
    await assert.rejects(app.refs.addBoardPictures({}, 'board'), /can’t be read/)
    assert.equal(fs.readFileSync(path.join(inputs, 'board.png'), 'utf8'), 'drawn')
    fs.rmSync(path.join(inputs, 'board.json'))
    picked = good
    const view = await app.refs.addBoardPictures({}, 'board')
    assert.equal(view.refs.length, 6)
    assert.match(view.leftOut, /^2 files were left out/)
    picked = [good[0]]
    assert.equal((await app.refs.addBoardPictures({}, 'board')).leftOut, undefined)
  } finally {
    await cleanup()
  }
})
