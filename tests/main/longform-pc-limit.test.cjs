'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

const PYTHON = path.join(ROOT, 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The limiter in an app whose helper is a small program that writes down what it is told. */
async function limiter(run) {
  const { dir, cleanup } = tempDir('bridgeclip-pc-limit-')
  const { electron } = fakeElectron(dir)
  const engine = path.join(dir, 'engine')
  const told = path.join(dir, 'told.txt')
  fs.mkdirSync(path.join(engine, 'longform'), { recursive: true })
  fs.writeFileSync(path.join(engine, 'longform', 'pc_limit.py'), `
import json, os, sys
cool = os.path.exists(${JSON.stringify(path.join(dir, 'cool'))})
with open(${JSON.stringify(told)}, 'a') as out:
    out.write('started %s\\n' % sys.argv[1]); out.flush()
    for line in sys.stdin:
        out.write(line); out.flush()
        if line.startswith('add'): print(json.dumps({'hot': 91}), flush=True)
        if line.startswith('add') and cool: print(json.dumps({'cool': None}), flush=True)
        if line.strip() == 'off': break
    out.write('ended\\n')
`)
  const app = loadMain(`
    export * from './src/main/longform/pc-limit'
    export { longformSettingsView, updateLongformSettings } from './src/main/longform/settings'
    export { renderWorkers, renderArgs } from './src/main/longform/hyperframes-cli'
    export { taskEnvironment } from './src/main/longform/task-common'
  `, { electron, '../pipeline-runner': { getEnginePath: () => engine, resolvePythonPath: () => (fs.existsSync(PYTHON) ? PYTHON : 'python'), runtimeEnvironment: () => ({ ...process.env }) } })
  const children = []
  const program = () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    children.push(child)
    return child
  }
  const said = async (pattern) => {
    for (let i = 0; i < 100; i++) {
      const text = fs.existsSync(told) ? fs.readFileSync(told, 'utf8').replace(/\r/g, '') : ''
      if (pattern.test(text)) return text
      await wait(50)
    }
    return ''
  }
  try {
    await run({ app, program, said, dir, told })
  } finally {
    app.stopPcLimit()
    for (const child of children) child.kill()
    await wait(100)
    cleanup()
  }
}

test('every program goes under one shared limit, those that already run too, and off frees them', { skip: process.platform !== 'win32' }, () => limiter(async ({ app, program, said, told }) => {
  const first = program()
  app.easeOn(first)
  await wait(150)
  assert.equal(fs.existsSync(told), false, 'with the setting off nothing is limited')
  let heat = 0
  app.onPcHeat(() => { heat++ })
  app.setEasyOnPc(true)
  const second = program()
  app.easeOn(second)
  const text = await said(new RegExp(`add ${second.pid}`))
  assert.match(text, /^started 50\n/)
  assert.ok(text.includes(`add ${first.pid}\n`) && text.includes(`add ${second.pid}\n`))
  assert.equal(text.match(/started/g).length, 1, 'one helper for all of them')
  for (let i = 0; i < 40 && app.pcHot() === null; i++) await wait(50)
  assert.equal(app.pcHot(), 91)
  assert.ok(heat > 0)
  app.setEasyOnPc(false)
  assert.equal(app.pcHot(), null)
  assert.match(await said(/ended/), /off\nended/)
}))

test('the helper starts with the setting, and a PC that stops telling its temperature isn’t shown as hot', { skip: process.platform !== 'win32' }, () => limiter(async ({ app, program, said, dir }) => {
  fs.writeFileSync(path.join(dir, 'cool'), '')
  app.setEasyOnPc(true)
  assert.match(await said(/started/), /started 50/, 'before the first program, which is limited from its first moment')
  let heat = 0
  app.onPcHeat(() => { heat++ })
  const only = program()
  app.easeOn(only)
  for (let i = 0; i < 60 && heat < 2; i++) await wait(50)
  assert.equal(heat, 2, 'hot, then not')
  assert.equal(app.pcHot(), null)
  assert.deepEqual(app.easyEnvironment(), { PRODUCER_MAX_WORKERS: '1', PRODUCER_PLAYER_READY_TIMEOUT_MS: '180000' })
  app.setEasyOnPc(false)
  assert.deepEqual(app.easyEnvironment(), {})
}))

test('the setting: off by default, a yes or no only, one worker and more patience when on', () => limiter(async ({ app, dir }) => {
  assert.equal(app.longformSettingsView().easyOnPc, false)
  assert.throws(() => app.updateLongformSettings({ easyOnPc: 'yes' }), /Invalid setting/)
  const video = path.join(dir, 'video')
  fs.mkdirSync(path.join(video, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(video, 'logs', 'animate.json'), JSON.stringify({ chapters: { ch00: { renderWorkers: 2 } } }))
  const env = () => app.taskEnvironment(process.env.PATH, { videoFolder: video, storageFolder: dir })
  assert.equal(app.renderWorkers(video, 'ch00'), 2)
  assert.equal(env().PRODUCER_MAX_WORKERS, undefined)
  assert.equal(app.updateLongformSettings({ easyOnPc: true }).easyOnPc, true)
  app.setEasyOnPc(true)
  assert.equal(app.renderWorkers(video, 'ch00'), 1)
  assert.equal(env().PRODUCER_MAX_WORKERS, '1')
  assert.ok(app.updateLongformSettings({ claudeAtOnce: 3 }).easyOnPc, 'another change leaves it on')
}))

test('a render that was cut short goes on, a part never does', () => limiter(async ({ app, dir }) => {
  const output = path.join(dir, 'ch00.mp4')
  assert.ok(app.renderArgs('delivery', output, null, { continues: true }).includes('--resume'))
  assert.equal(app.renderArgs('delivery', output, null, { continues: true, part: { start: '0.000000', end: '2.000000' } }).includes('--resume'), false)
  assert.equal(app.renderArgs('delivery', output, null).includes('--resume'), false)
}))

test('a helper that ends by itself is started again and told of every running program (BUG-239)', async (t) => {
  const { EventEmitter } = require('node:events')
  const { dir, cleanup } = tempDir('bridgeclip-pc-limit-restart-')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  const helpers = []
  const spawnHelper = () => {
    const child = Object.assign(new EventEmitter(), { told: [], stdout: new EventEmitter() })
    child.stdin = Object.assign(new EventEmitter(), { write: (line) => child.told.push(line.trim()), end: (line) => { if (line) child.told.push(line.trim()) } })
    helpers.push(child)
    return child
  }
  const { electron } = fakeElectron(dir)
  const app = loadMain("export * from './src/main/longform/pc-limit'", { electron, child_process: { ...require('node:child_process'), spawn: spawnHelper },
    '../pipeline-runner': { getEnginePath: () => dir, resolvePythonPath: () => 'python', runtimeEnvironment: () => ({}) } })
  t.after(() => { app.stopPcLimit(); Object.defineProperty(process, 'platform', platform); cleanup() })
  const program = (pid) => Object.assign(new EventEmitter(), { pid })
  let changes = 0
  app.onPcHeat(() => { changes++ })
  assert.equal(app.limitInactive(), false, 'the setting is off')
  app.setEasyOnPc(true)
  assert.equal(app.limitInactive(), false)
  const [first, second] = [program(101), program(102)]
  app.easeOn(first); app.easeOn(second)
  assert.deepEqual(helpers[0].told, ['add 101', 'add 102'])
  second.emit('exit', 0)
  const before = changes
  helpers[0].emit('exit', 1)
  assert.equal(app.limitInactive(), true, 'Settings can say that it isn’t active')
  assert.ok(changes > before, 'and hears of it')
  await wait(2300)
  assert.equal(helpers.length, 2)
  assert.deepEqual(helpers[1].told, ['add 101'], 'only what still runs')
  assert.equal(app.limitInactive(), false)
  app.setEasyOnPc(false)
  assert.deepEqual(helpers[1].told, ['add 101', 'off'])
  helpers[1].emit('exit', 0)
  await wait(50)
  assert.equal(helpers.length, 2, 'turned off, it stays off')
})
