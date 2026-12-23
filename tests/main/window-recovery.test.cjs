'use strict'
// BUG-305: the window's own process ending (a crash, out of memory) left an empty window with no way on.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { loadMain } = require('../zernio/support/load-main.cjs')

const mod = loadMain("export * from './src/main/window-recovery'")
const settle = () => new Promise((resolve) => setImmediate(resolve))

function crashing({ quitting = false } = {}) {
  const state = { asked: 0, reloads: 0, closes: 0, destroyed: false, quitting, answer: null }
  const webContents = Object.assign(new EventEmitter(), { reload: () => { state.reloads += 1 } })
  const window = { webContents, isDestroyed: () => state.destroyed, close: () => { state.closes += 1 } }
  mod.offerReloadAfterCrash(window, () => state.quitting, () => { state.asked += 1; return new Promise((resolve) => { state.answer = resolve }) })
  return { state, gone: (reason) => webContents.emit('render-process-gone', {}, { reason, exitCode: 5 }) }
}

test('a window whose process crashed is offered a reload, once for each crash (BUG-305)', async () => {
  const { state, gone } = crashing()
  gone('crashed')
  gone('crashed')
  assert.equal(state.asked, 1, 'the open question covers both')
  state.answer('reload')
  await settle()
  assert.deepEqual([state.reloads, state.closes], [1, 0])
  gone('oom')
  assert.equal(state.asked, 2)
  state.answer('close')
  await settle()
  assert.deepEqual([state.reloads, state.closes], [1, 1])
})

test('an ordinary end, a quit and a window that is gone are left alone (BUG-305)', async () => {
  const ended = crashing()
  ended.gone('clean-exit')
  assert.equal(ended.state.asked, 0)
  const quitting = crashing({ quitting: true })
  quitting.gone('killed')
  assert.equal(quitting.state.asked, 0)
  const closed = crashing()
  closed.gone('crashed')
  closed.state.destroyed = true
  closed.state.answer('reload')
  await settle()
  assert.equal(closed.state.reloads, 0)
})
