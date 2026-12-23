'use strict'
// BUG-062: closing with typed Settings text asks Save / Discard / Cancel, like the clip editor.
// The renderer reports which kinds of work are unsaved; the prompt names them.
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('../zernio/support/load-main.cjs')

const load = () => loadMain("export * from './src/main/unsaved-work'", { electron: {} })

test('only the clip editor, the script and Settings can be reported as unsaved, in a fixed order', () => {
  const work = load()
  assert.deepEqual(work.unsavedWork(), [])
  work.setUnsavedWork(['settings', 'editor'])
  assert.deepEqual(work.unsavedWork(), ['editor', 'settings'])
  work.setUnsavedWork(['settings', 'script', 'editor'])
  assert.deepEqual(work.unsavedWork(), ['editor', 'script', 'settings'])
  work.setUnsavedWork([])
  assert.deepEqual(work.unsavedWork(), [])
  for (const bad of [null, 'editor', {}, ['editor', 'editor', 'settings'], ['admin'], [1], ['editor', 'settings', 'settings']]) {
    assert.throws(() => work.setUnsavedWork(bad), /Invalid unsaved work/, JSON.stringify(bad))
  }
  work.setUnsavedWork(['settings'])
  work.clearUnsavedWork()
  assert.deepEqual(work.unsavedWork(), [], 'a reload starts with nothing reported')
})

test('the close prompt names what is unsaved; the clip editor keeps its words', () => {
  const { unsavedCloseMessage } = load()
  assert.deepEqual(unsavedCloseMessage(['editor']), {
    message: 'Save your clip edits?',
    detail: 'Your latest changes in the clip editor are not saved yet. If you discard them, the editor reopens at your last save.'
  })
  assert.deepEqual(unsavedCloseMessage(['settings']), {
    message: 'Save your Settings changes?',
    detail: 'Text you typed in Settings, such as Custom vocabulary, is not saved yet. If you discard it, Settings keeps its last saved values.'
  })
  const both = unsavedCloseMessage(['editor', 'settings'])
  assert.equal(both.message, 'Save your changes?')
  assert.match(both.detail, /clip edits/)
  assert.match(both.detail, /Settings/)
  // The script of a Long-form video (BUG-209).
  const script = unsavedCloseMessage(['script'])
  assert.equal(script.message, 'Save your script changes?')
  assert.match(script.detail, /the script stays as you last saved it/)
  assert.match(unsavedCloseMessage(['script', 'settings']).detail, /^Your script changes and text you typed in Settings are not saved yet/)
  assert.match(unsavedCloseMessage(['editor', 'script', 'settings']).detail, /^Your latest clip edits, your script changes and text you typed in Settings/)
  // Nothing reported yet (a report still on its way): neutral words, not the editor's.
  const unknown = unsavedCloseMessage([])
  assert.equal(unknown.message, 'Save your changes?')
  assert.doesNotMatch(unknown.detail, /clip editor/)
})
