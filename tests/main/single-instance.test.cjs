// BUG-001: a second launch only hands over to the copy already running. Start-up (the work-folder
// sweep, IPC and voice-lab set-up, automations, the Long-form runner, the window) belongs to the
// copy that holds the single-instance lock, so a second launch must never run it.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

/** Accepts any property read, call or `new`, so index.ts can run without Electron. Never a thenable. */
function anything() {
  const stub = new Proxy(function () {}, {
    get: (_target, key) => (key === 'then' ? undefined : stub),
    apply: () => stub,
    construct: () => stub
  })
  return stub
}

/** Loads src/main/index.ts as a launch that did or didn't get the lock, then fires Electron's ready. */
function launch(gotTheLock) {
  const calls = []
  const ready = []
  const stub = anything()
  // Each of index.ts's own modules records the functions start-up calls on it (`logger.info` and the like read through).
  const local = (id) => new Proxy({}, {
    get: (_target, name) => (name === 'then' || name === '__esModule' ? undefined : new Proxy(function () {}, {
      get: (_fn, key) => (key === 'then' ? undefined : stub),
      apply: () => { calls.push(`${id} ${String(name)}`); return stub }
    }))
  })
  const appFields = {
    isPackaged: true,
    requestSingleInstanceLock: () => gotTheLock,
    quit: () => { calls.push('app.quit') },
    on: () => {},
    whenReady: () => ({ then: (callback) => { ready.push(callback) } })
  }
  const electron = {
    app: new Proxy(appFields, { get: (target, key) => (key in target ? target[key] : stub) }),
    BrowserWindow: new Proxy(function () {}, { construct: () => { calls.push('new BrowserWindow'); return stub }, get: () => stub }),
    dialog: stub, nativeTheme: stub, shell: stub, protocol: stub
  }
  const source = fs.readFileSync(path.join(__dirname, '../../src/main/index.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const module = { exports: {} }
  const requireFor = (id) => id === 'electron' ? electron
    : id === '@electron-toolkit/utils' ? { electronApp: stub, optimizer: stub, is: { dev: false } }
      : id.startsWith('.') ? local(id) : require(id)
  const fakeProcess = { platform: 'win32', arch: 'x64', env: {}, versions: {}, resourcesPath: '', execPath: '', on: () => {} }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireFor, process: fakeProcess, console, URL, Response, Headers, __dirname: path.join(__dirname, '../../src/main') })
  // Electron may still emit ready in a process that asked to quit before it (the report's assumption).
  const beforeReady = calls.length
  for (const callback of ready) callback()
  return { calls, fromReady: calls.slice(beforeReady) }
}

const STARTUP = [
  './pipeline-runner cleanStaleWorkspaces',
  './ipc-handlers registerIpcHandlers',
  './assistant/ipc registerAssistant',
  './automations startAutomationScheduler',
  './library-management sweepDeletingRuns',
  './library-management sweepDeletedClips',
  './longform/runner startLongformRunner',
  'new BrowserWindow'
]

test('the copy holding the lock runs start-up (this harness reaches it) (BUG-001)', () => {
  const { calls } = launch(true)
  for (const step of STARTUP) assert.ok(calls.includes(step), `${step} runs`)
  assert.equal(calls.includes('app.quit'), false)
})

test('a second launch quits without sweeping work folders or starting anything (BUG-001)', () => {
  const { calls, fromReady } = launch(false)
  for (const step of STARTUP) assert.equal(calls.includes(step), false, `${step} must not run in a second copy`)
  // If ready still comes, its only act is to quit (again).
  assert.deepEqual(fromReady, ['app.quit'])
})
