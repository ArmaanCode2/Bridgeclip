'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-091: CLI processes a crash or a forced quit left running are found and ended at the next start,
// and only processes proven to be BridgeClip's own: a process id alone is never enough.

function load(dir) {
  const { electron } = fakeElectron(dir)
  return loadMain(`
    export * from './src/main/cli-reaper'
    export * as ledger from './src/main/assistant/cli-ledger'
    export { spawnCli } from './src/main/assistant/cli-process'
  `, { electron })
}

const T0 = 1_700_000_000_000
const entry = (pid, extra = {}) => ({ session: 'old', pid, spawnedAfter: T0, spawnedBefore: T0 + 20, exe: 'C:\\bin\\claude.exe', token: null, aliveAt: T0 + 60_000, exitedAt: null, ...extra })

test('the rules for a leftover: the CLI itself by id, start time and program; what it started inside its lifetime; never a reused id', () => {
  const { dir, cleanup } = tempDir('bridgeclip-reaper-')
  try {
    const app = load(dir)
    const ledger = [
      entry(100, { token: 'C:\\tmp\\mcp-1\\config.json' }),
      entry(999, { exitedAt: T0 + 30_000 }), // the CLI is gone; what it started may not be
      entry(600), // its id now belongs to another program, started long before
      { ...entry(700), session: 'now' } // this session's: never touched
    ]
    const table = [
      { pid: 100, ppid: 1, created: T0 + 10, exe: 'C:\\BIN\\Claude.exe', command: 'claude -p x --mcp-config C:\\tmp\\mcp-1\\config.json' },
      { pid: 200, ppid: 100, created: T0 + 5_000, exe: 'C:\\Git\\bash.exe', command: 'bash -c render' },
      { pid: 300, ppid: 200, created: T0 + 6_000, exe: 'C:\\ffmpeg.exe', command: 'ffmpeg -i x' },
      { pid: 400, ppid: 999, created: T0 + 7_000, exe: 'C:\\node.exe', command: 'node tool.js' },
      { pid: 500, ppid: 999, created: T0 + 3_600_000, exe: 'C:\\node.exe', command: 'node other.js' },
      { pid: 600, ppid: 1, created: T0 - 3_600_000, exe: 'C:\\bin\\claude.exe', command: 'claude' },
      { pid: 601, ppid: 600, created: T0 - 3_000_000, exe: 'C:\\x.exe', command: 'x' },
      { pid: 700, ppid: 1, created: T0 + 10, exe: 'C:\\bin\\claude.exe', command: 'claude' }
    ]
    const found = app.leftoverPids(ledger, table, 'win32', 'now')
    assert.deepEqual(found.pids.sort((a, b) => a - b), [100, 200, 300, 400])
    // A CLI whose run token isn't on its command line is not taken for ours either.
    const wrongToken = app.leftoverPids([entry(100, { token: 'C:\\tmp\\mcp-2\\config.json' })], table.slice(0, 1), 'win32', 'now')
    assert.deepEqual(wrongToken.pids, [])
    // macOS and Linux: a detached CLI leads its own process group; a member started in its lifetime proves the group.
    const posix = app.leftoverPids(
      [entry(800, { exe: '/usr/local/bin/claude' }), entry(900, { exe: '/usr/local/bin/claude' })],
      [
        { pid: 801, ppid: 1, pgid: 800, created: T0 + 3_000, exe: null, command: 'node tool.js' },
        { pid: 901, ppid: 1, pgid: 900, created: T0 + 3 * 3_600_000, exe: null, command: 'node other.js' }
      ],
      'darwin', 'now')
    assert.deepEqual(posix.groups, [800])
  } finally { cleanup() }
})

test('every CLI run is recorded while it runs and forgotten when it ends', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-ledger-')
  try {
    const app = load(dir)
    const file = path.join(dir, 'cli-runs.json')
    app.ledger.setCliLedgerPath(file)
    const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'))
    const run = app.spawnCli({ command: process.execPath, prefixArgs: [], pathValue: env.PATH ?? '' }, ['-e', 'setTimeout(() => {}, 400)', '--log-file', path.join(dir, 'run.log')], { cwd: dir, env })
    const recorded = app.ledger.readCliLedger(file)
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].pid, run.child.pid)
    assert.equal(recorded[0].session, app.ledger.CLI_SESSION)
    assert.equal(recorded[0].token, path.join(dir, 'run.log'))
    assert.ok(recorded[0].spawnedAfter <= recorded[0].spawnedBefore)
    await run.exited
    assert.deepEqual(app.ledger.readCliLedger(file), [])
    app.ledger.setCliLedgerPath(null)
  } finally { cleanup() }
})

/** Waits for `check` to be true, up to `ms`. */
async function until(check, ms = 8000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

test('a process a crashed session left running is ended at the next start, and an unrelated one is left alone', { timeout: 60_000 }, async () => {
  const { dir, cleanup } = tempDir('bridgeclip-reap-')
  const started = []
  try {
    const app = load(dir)
    const file = path.join(dir, 'cli-runs.json')
    const childPidFile = path.join(dir, 'child.pid')
    // A "CLI" that starts a tool outside its own process tree, the way a crash leaves one behind.
    // Windows: the tool breaks away from the CLI's job. macOS and Linux: the CLI leads its own process
    // group, as spawnCli starts it, and the tool stays in that group when the CLI dies.
    const windows = process.platform === 'win32'
    const rootScript = `const { spawn } = require('child_process'); const fs = require('fs');
      const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: ${windows}, stdio: 'ignore' });
      tool.unref(); fs.writeFileSync(${JSON.stringify(childPidFile)}, String(tool.pid)); setInterval(() => {}, 1000)`
    const spawnedAfter = Date.now()
    const root = spawn(process.execPath, ['-e', rootScript], { stdio: 'ignore', detached: !windows })
    const spawnedBefore = Date.now()
    started.push(root.pid)
    assert.ok(await until(() => fs.existsSync(childPidFile) && fs.readFileSync(childPidFile, 'utf8').length > 0), 'the tool started')
    const tool = Number(fs.readFileSync(childPidFile, 'utf8'))
    started.push(tool)
    // Unrelated, and recorded with a stale window: its id matches, nothing else does.
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    started.push(decoy.pid)
    fs.writeFileSync(file, JSON.stringify([
      { session: 'crashed', pid: root.pid, spawnedAfter, spawnedBefore, exe: process.execPath, token: null, aliveAt: Date.now(), exitedAt: null },
      { session: 'crashed', pid: decoy.pid, spawnedAfter: Date.now() - 3 * 3_600_000, spawnedBefore: Date.now() - 3 * 3_600_000 + 20, exe: process.execPath, token: null, aliveAt: Date.now() - 3 * 3_600_000, exitedAt: null }
    ]))
    // The crash: the CLI dies; the tool it started keeps running.
    root.kill('SIGKILL')
    assert.ok(await until(() => !alive(root.pid)), 'the CLI ended')
    assert.ok(alive(tool), 'the tool survived it')
    // This test's processes start after the test process did: they count as an earlier session's here.
    await app.reapLeftoverCliRuns({ ledgerPath: file, session: 'next', notAfter: Date.now() })
    assert.ok(await until(() => !alive(tool)), 'the leftover tool was ended')
    assert.ok(alive(decoy.pid), 'the unrelated process was left alone')
    assert.deepEqual(app.ledger.readCliLedger(file), [], 'the crashed session’s entries are done with')
  } finally {
    for (const pid of started) { try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ } }
    cleanup()
  }
})

test('a reused id never lets the new program’s processes be taken for leftovers, nor anything started after this BridgeClip did', () => {
  const { dir, cleanup } = tempDir('bridgeclip-reaper-guards-')
  try {
    const app = load(dir)
    // The CLI (pid 4120) died at a crash; a new program got its id 3 s later and started children.
    const crashed = entry(4120, { aliveAt: T0 + 50_000 })
    const table = [
      { pid: 4120, ppid: 1, created: T0 + 53_000, exe: 'C:\\Electron\\BridgeClip.exe', command: 'BridgeClip.exe' },
      { pid: 5001, ppid: 4120, created: T0 + 53_500, exe: 'C:\\Electron\\BridgeClip.exe', command: 'BridgeClip.exe --type=renderer' },
      { pid: 5002, ppid: 4120, created: T0 + 40_000, exe: 'C:\\Git\\bash.exe', command: 'bash -c render' }
    ]
    assert.deepEqual(app.leftoverPids([crashed], table, 'win32', 'now').pids, [5002], 'only what the CLI started before the id moved on')
    // Nothing created after this BridgeClip started can be an earlier session's leftover.
    assert.deepEqual(app.leftoverPids([crashed], table, 'win32', 'now', T0 + 30_000).pids, [])
    // A CLI known to have exited: its window ends there, with no slack.
    const exited = entry(4200, { exitedAt: T0 + 20_000, aliveAt: T0 + 19_000 })
    const after = [{ pid: 6001, ppid: 4200, created: T0 + 25_000, exe: 'C:\\x.exe', command: 'x' }]
    assert.deepEqual(app.leftoverPids([exited], after, 'win32', 'now').pids, [])
    // A child can't predate its parent: one created before the CLI was spawned belongs to the id's earlier owner.
    const before = [{ pid: 6002, ppid: 4200, created: T0 - 400, exe: 'C:\\x.exe', command: 'x' }]
    assert.deepEqual(app.leftoverPids([exited], before, 'win32', 'now').pids, [])
  } finally { cleanup() }
})

test('a ledger that can’t be read right now is never written over, so its entries aren’t lost', () => {
  const { dir, cleanup } = tempDir('bridgeclip-ledger-held-')
  try {
    const file = path.join(dir, 'cli-runs.json')
    fs.writeFileSync(file, JSON.stringify([entry(1)]))
    let held = true
    const { electron } = fakeElectron(dir)
    // Another program holds the file, as a virus scanner does for a moment.
    const readFileSync = (target, ...rest) => {
      if (held && target === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return fs.readFileSync(target, ...rest)
    }
    const { ledger } = loadMain("export * as ledger from './src/main/assistant/cli-ledger'", { electron, fs: { ...fs, readFileSync } })
    ledger.updateCliLedger((entries) => [...entries, entry(2)], file)
    held = false
    assert.deepEqual(ledger.readCliLedger(file).map(({ pid }) => pid), [1])
    ledger.updateCliLedger((entries) => [...entries, entry(2)], file)
    assert.deepEqual(ledger.readCliLedger(file).map(({ pid }) => pid), [1, 2])
  } finally { cleanup() }
})

test('a ledger that a power cut left full of zeros is kept aside, and the next run is recorded (BUG-220)', () => {
  for (const damaged of [Buffer.alloc(295), Buffer.from('{ not json'), Buffer.from('{"pid":1}')]) {
    const { dir, cleanup } = tempDir('bridgeclip-ledger-bad-')
    try {
      const app = load(dir)
      const file = path.join(dir, 'cli-runs.json')
      fs.writeFileSync(file, damaged)
      assert.deepEqual(app.ledger.readCliLedger(file), [])
      app.ledger.setCliLedgerPath(file)
      const run = app.ledger.recordCliRun(4321, '/bin/claude', [], T0, T0 + 5)
      assert.deepEqual(app.ledger.readCliLedger(file).map(({ pid }) => pid), [4321], 'the leftover check works again')
      assert.deepEqual(fs.readFileSync(path.join(dir, 'cli-runs.damaged.json')), damaged)
      run.closed()
      assert.deepEqual(app.ledger.readCliLedger(file), [])
      app.ledger.setCliLedgerPath(null)
    } finally { cleanup() }
  }
})
