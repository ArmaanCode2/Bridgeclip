const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const ts = require('typescript')

function loadSource(file, mocks = {}, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/main', file), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const module = { exports: {} }
  vm.runInNewContext(js, { module, exports: module.exports, require: (id) => mocks[id] ?? require(id), URL, Set, Map, process, Buffer, console, setTimeout, clearTimeout, __dirname: path.join(__dirname, '../../src/main'), ...globals })
  return module.exports
}
function loadShared(file) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/shared', file), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const module = { exports: {} }
  vm.runInNewContext(js, { module, exports: module.exports, require: (id) => id.startsWith('./') ? loadShared(`${id.slice(2)}.ts`) : require(id), URL })
  return module.exports
}

const security = loadSource('security.ts', { electron: {}, '../shared/brand': loadShared('brand.ts'), '../shared/jev-settings': loadShared('jev-settings.ts') })

/** ipc-handlers with a library at `library` and a shell that records what it is asked to open. */
function ipcWithLibrary(library) {
  const handlers = new Map()
  const opened = []
  const revealed = []
  const copied = []
  const focus = { value: true }
  const frame = {}
  const contents = { mainFrame: frame }
  const window = { webContents: contents, isDestroyed: () => false, isFocused: () => focus.value }
  const ipc = loadSource('ipc-handlers.ts', {
    electron: {
      app: { isPackaged: false },
      shell: { openPath: async (target) => { opened.push(target); return '' }, showItemInFolder: (target) => { revealed.push(target) } },
      clipboard: { writeText: (text) => { copied.push(text) } },
      ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) },
      dialog: {}
    },
    './settings-store': { loadSettings: () => ({ outputDirectory: library }) },
    './file-manager': {},
    './run-history': {},
    './pipeline-runner': {},
    './job-manager': { initJobManager() {} },
    './job-start': {},
    './provider-checks': {},
    './transcription-endpoint': {},
    './gemini-transcription': {},
    './gemini-preflight': {},
    './gemini-limits': {},
    './assistant/providers': {},
    './whisper-models': {},
    './whisper-setup': {},
    './logger': {},
    './security': security,
    './network-policy': {},
    './yt-dlp-env': {},
    './validation': {},
    './openrouter-models': {},
    './tools': {},
    './zernio/service': {},
    './zernio/posts': {},
    './longform/ipc': { registerLongformIpc() {} },
    './automations': {},
    './clip-editor': {},
    './unsaved-work': {},
    './output-storage': {},
    './edit-inspector': {},
    './youtube-preview': {},
    './library-posting': {},
    './library-exports': {},
    './library-management': {}
  })
  ipc.registerIpcHandlers(() => window)
  const event = { sender: contents, senderFrame: frame }
  return {
    openPath: (target) => handlers.get('shell:openPath')(event, target), opened,
    showItemInFolder: (target) => handlers.get('shell:showItemInFolder')(event, target), revealed,
    copyText: (text, from = event) => handlers.get('clipboard:writeText')(from, text), copied, focus
  }
}

// BUG-055: the window's session refuses every permission, and navigator.clipboard.writeText asks for one
// ('clipboard-sanitized-write'). So the renderer's Copy buttons copy through the main process.
test('Copy writes the text to the clipboard through the main process (BUG-055)', () => {
  const { copyText, copied } = ipcWithLibrary(os.tmpdir())
  const description = 'A YouTube description\nwith lines, emoji 🎬 and #tags'
  assert.equal(copyText(description), true)
  assert.equal(copyText(''), true, 'an empty field copies as empty')
  assert.deepEqual(copied, [description, ''])
})

test('Copy takes only text of a sane size, from BridgeClip\'s own window (BUG-055)', () => {
  const { copyText, copied } = ipcWithLibrary(os.tmpdir())
  for (const value of [undefined, null, 42, ['text'], { toString: () => 'text' }]) assert.equal(copyText(value), false, String(value))
  assert.equal(copyText('x'.repeat(100_001)), false, 'far beyond a YouTube description and tags')
  assert.equal(copyText('x'.repeat(100_000)), true)
  assert.throws(() => copyText('text', { sender: {}, senderFrame: {} }))
  assert.equal(copied.length, 1)
})

test('Copy works only while BridgeClip has focus, as when its Copy button is clicked (BUG-055)', () => {
  // So nothing in the window can swap the clipboard while the person pastes into another app.
  const { copyText, copied, focus } = ipcWithLibrary(os.tmpdir())
  focus.value = false
  assert.equal(copyText('pip install something-else'), false)
  assert.deepEqual(copied, [])
  focus.value = true
  assert.equal(copyText('the title'), true)
  assert.deepEqual(copied, ['the title'])
})

test('MAIN-1: shell opening rejects macOS package directories beyond .app/.bundle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-audit-packages-'))
  try {
    const library = path.join(root, 'library')
    fs.mkdirSync(library)
    const { openPath, opened } = ipcWithLibrary(library)
    // Each of these is a com.apple.package UTI: LaunchServices launches Installer,
    // System Settings, Automator or the bundle instead of revealing a folder.
    for (const name of ['installer.pkg', 'meta.mpkg', 'pane.prefPane', 'screen.saver', 'auto.workflow', 'act.action', 'svc.xpc', 'ext.appex', 'load.plugin', 'drv.kext', 'gen.qlgenerator', 'w.wdgt']) {
      const bundle = path.join(library, name)
      fs.mkdirSync(bundle)
      await assert.rejects(openPath(bundle), /Application bundles cannot be opened/, name)
      // Nested inside an ordinary run folder as well.
      const runDir = path.join(library, '11111111-2222-4333-8444-555555555555')
      fs.mkdirSync(runDir, { recursive: true })
      const nested = path.join(runDir, name)
      fs.mkdirSync(nested)
      await assert.rejects(openPath(nested), /Application bundles cannot be opened/, `nested ${name}`)
    }
    assert.deepEqual(opened, [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('MAIN-1: ordinary library folders, including dotted names, still open', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-audit-folders-'))
  try {
    const library = path.join(root, 'My.Clips')
    fs.mkdirSync(library)
    const runDir = path.join(library, '11111111-2222-4333-8444-555555555555')
    fs.mkdirSync(runDir)
    const { openPath, opened } = ipcWithLibrary(library)
    assert.equal(await openPath(runDir), true)
    assert.equal(await openPath(library), true)
    assert.deepEqual(opened, [fs.realpathSync(runDir), fs.realpathSync(library)])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// BUG-100: a finished Long-form video lives in the Long-form storage folder, not the Library, and was
// authorised when its page showed it: Show in folder reveals it.
test('Show in folder reveals a Long-form video BridgeClip authorised, and still refuses other files outside the Library', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-show-'))
  try {
    const library = path.join(root, 'library')
    const videoFolder = path.join(root, 'storage', 'projects', 'video')
    fs.mkdirSync(library, { recursive: true })
    fs.mkdirSync(path.join(videoFolder, 'renders'), { recursive: true })
    const final = path.join(videoFolder, 'renders', 'final.mp4')
    fs.writeFileSync(final, 'video')
    const other = path.join(videoFolder, 'renders', 'other.mp4')
    fs.writeFileSync(other, 'video')
    const ipc = ipcWithLibrary(library)
    security.authorizeVideo(final, videoFolder)
    assert.equal(ipc.showItemInFolder(final), true)
    assert.deepEqual(ipc.revealed, [final])
    assert.throws(() => ipc.showItemInFolder(other), /outside the library/i, 'a file never authorised is still refused')
    assert.deepEqual(ipc.revealed, [final])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
