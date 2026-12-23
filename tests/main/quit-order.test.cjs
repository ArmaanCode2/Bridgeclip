'use strict'
// BUG-051: before-quit does not mean BridgeClip will quit. The unsaved-edits prompt comes later and can
// cancel the quit (Cancel, or a Save that fails), and nothing starts the automation scheduler again. So
// scheduled posting and a pending Zernio sign-in stop only on will-quit, once the quit is certain.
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

/** Loads src/main/index.ts as the copy holding the lock, fires ready, and keeps Electron's app event handlers. */
function launch({ installing = false, runnerThrows = false } = {}) {
  const calls = []
  const guards = []
  const handlers = {}
  const ready = []
  const windows = []
  const stub = anything()
  // Nothing holds the quit: no agy run, no clip jobs. `installing`: Restart to update started the installer.
  const overrides = {
    './longform/agy-gate': { agyRunActive: () => false, holdAgyGateForQuit: () => {} },
    './clip-jobs-quit': { clipJobsHoldQuit: () => false, guardClipJobsQuit: () => { guards.push('guardClipJobsQuit') } },
    './auto-updater': { initAutoUpdater: () => {}, installingUpdate: () => installing },
    './longform/runner': {
      guardQuit: () => { guards.push('guardQuit') },
      startLongformRunner: () => { if (runnerThrows) throw new Error('Could not read the list of Long-form videos.') },
      stopLongformForQuit: () => calls.push('stopLongformForQuit')
    },
    './automations': { isAutomationMedia: () => false, startAutomationScheduler: () => () => calls.push('stopAutomations') },
    './zernio/service': { cancelZernioConnect: () => calls.push('cancelZernioConnect') },
    './cli-reaper': { reapLeftoverCliRuns: () => Promise.resolve() },
    './assistant/cli-ledger': { setCliLedgerPath: () => {} }
  }
  // Other modules record each function start-up or a quit calls on them.
  const local = (id) => new Proxy({}, {
    get: (_target, name) => {
      if (name === 'then' || name === '__esModule') return undefined
      if (overrides[id] && name in overrides[id]) return overrides[id][name]
      return new Proxy(function () {}, {
        get: (_fn, key) => (key === 'then' ? undefined : stub),
        apply: () => { calls.push(`${id} ${String(name)}`); return stub }
      })
    }
  })
  const appFields = {
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    getPath: () => require('node:os').tmpdir(),
    quit: () => { calls.push('app.quit') },
    on: (event, handler) => { (handlers[event] ??= []).push(handler) },
    whenReady: () => ({ then: (callback) => { ready.push(callback) } })
  }
  const electron = {
    app: new Proxy(appFields, { get: (target, key) => (key in target ? target[key] : stub) }),
    BrowserWindow: new Proxy(function () {}, { construct: () => { const on = {}; windows.push(on); return new Proxy({ on: (event, handler) => { on[event] = handler }, isMinimized: () => false }, { get: (target, key) => (key in target ? target[key] : stub) }) }, get: () => stub }),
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
  let startError = null
  for (const callback of ready) {
    try { callback() } catch (error) { startError = error }
  }
  const emit = (event) => {
    const prevented = { value: false }
    for (const handler of handlers[event] ?? []) handler({ preventDefault: () => { prevented.value = true } })
    return prevented.value
  }
  return { calls, guards, emit, startError, windows }
}

test('a Long-form start-up that throws still leaves both quit guards in place (BUG-088)', () => {
  const { guards, emit, startError } = launch({ runnerThrows: true })
  assert.equal(startError, null, 'start-up carries on past the Long-form failure')
  emit('before-quit')
  assert.deepEqual(guards, ['guardQuit', 'guardClipJobsQuit'])
})

test('a quit the unsaved-edits prompt can still cancel leaves automations and a Zernio sign-in running (BUG-051)', () => {
  const { calls, emit } = launch()
  assert.equal(emit('before-quit'), false, 'nothing holds this quit')
  // The window's beforeunload now asks Save / Discard / Cancel, and Cancel keeps BridgeClip open.
  assert.equal(calls.includes('stopAutomations'), false, 'scheduled posts keep going out')
  assert.equal(calls.includes('cancelZernioConnect'), false, 'a sign-in waiting for its browser stays pending')
})

test('will-quit, where the quit is certain, stops automations and a pending Zernio sign-in (BUG-051)', () => {
  const { calls, emit } = launch()
  emit('will-quit')
  assert.ok(calls.includes('stopAutomations'))
  assert.ok(calls.includes('cancelZernioConnect'))
})

test('Restart to update stops them on before-quit: the installer closes BridgeClip within a second, often before will-quit (BUG-051)', () => {
  const { calls, emit } = launch({ installing: true })
  emit('before-quit')
  assert.ok(calls.includes('stopAutomations'), 'no scheduled post starts an upload the installer then cuts off')
  assert.ok(calls.includes('cancelZernioConnect'))
})

test('will-quit ends every CLI run itself, after the parts that own them, even if the assistant never started', () => {
  const { calls, emit } = launch()
  emit('will-quit')
  const ended = calls.indexOf('./assistant/cli-process stopAllCliRuns')
  assert.ok(ended >= 0, 'a run nothing else stopped would outlive BridgeClip on Windows')
  assert.ok(ended > calls.indexOf('stopLongformForQuit'), 'Long-form marks its tasks as cut short first')
})

test('Restart to update closes Review on before-quit, in a way a quit that is cancelled after all can undo', () => {
  const installing = launch({ installing: true })
  installing.emit('before-quit')
  assert.ok(installing.calls.includes('./longform/review-preview closeReview'), 'the installer may end BridgeClip before will-quit')
  assert.equal(installing.calls.includes('./longform/review-preview stopReviewForQuit'), false, 'that refuses every later Review until a restart')
  const cancellable = launch()
  cancellable.emit('before-quit')
  assert.equal(cancellable.calls.includes('./longform/review-preview closeReview'), false, 'a quit that can still be cancelled leaves Review open')
})

test('starting BridgeClip again while it runs without a window opens one and calls off the waiting quit (BUG-237)', () => {
  const { calls, emit, windows } = launch()
  assert.equal(windows.length, 1)
  emit('second-instance')
  assert.equal(windows.length, 1, 'the open window is only brought to the front')
  assert.equal(calls.includes('./longform/runner callOffQuitAfterAgy'), false)
  windows[0].closed()
  emit('second-instance')
  assert.equal(windows.length, 2)
  assert.ok(calls.includes('./longform/runner callOffQuitAfterAgy'))
  windows[1].closed()
  emit('will-quit')
  emit('second-instance')
  assert.equal(windows.length, 2, 'not once the quit is certain')
})
