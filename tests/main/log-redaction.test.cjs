'use strict'
// BUG-310: the app's own log hid less than the engine's. The engine's test reads the same samples
// (engine/tests/test_logging_safety.py).
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('../zernio/support/load-main.cjs')

const { safeLogText } = loadMain("export * from './src/main/log-redaction'")
const samples = require('../fixtures/log-redaction.json')

test('no sample shows its key, address or path (BUG-310)', () => {
  assert.ok(samples.hidden.length > 100)
  assert.deepEqual(samples.hidden.filter(([raw, needle]) => safeLogText(raw).includes(needle)), [])
})

test('ordinary messages stay readable, around a hidden key too (BUG-310)', () => {
  assert.deepEqual(samples.readable.filter((text) => safeLogText(text) !== text), [])
  assert.equal(safeLogText('Authorization: Bearer tok123xyz was refused with 401'), '[redacted credential] was refused with 401')
  assert.equal(safeLogText('https://example.com/v?token=secret123&x=1'), '[redacted URL]')
  assert.equal(safeLogText('open /Users/jane/clip.mp4: denied'), 'open [redacted path]: denied')
})
