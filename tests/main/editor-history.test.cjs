// The clip editor's undo, redo and shortcut rules (src/renderer/lib/editor-history.ts).
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')

const code = buildSync({ stdin: { contents: `export * from './src/renderer/lib/editor-history'; export { refineEdit } from './src/shared/clip-editor';`,
  resolveDir: path.resolve(__dirname, '../..'), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false }).outputFiles[0].text
const history = { exports: {} }
new Function('module', 'exports', 'require', code)(history, history.exports, require)
const { editorShortcut, createEditHistory, createGestures, splitRanges, startTrimDrag, refineEdit, keyStep, changedClip } = history.exports
const fixture = require('../fixtures/editor/project.json')

const press = (key, mods = {}) => editorShortcut({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods })

// BUG-058: with Shift held (or Caps Lock on) Windows and Linux report 'Z', so the redo shortcut never matched.
test('Ctrl+Shift+Z and Ctrl+Y redo, and Caps Lock does not stop Ctrl+Z or Ctrl+S', () => {
  assert.equal(press('Z', { ctrlKey: true, shiftKey: true }), 'redo')
  assert.equal(press('z', { metaKey: true, shiftKey: true }), 'redo')
  assert.equal(press('y', { ctrlKey: true }), 'redo')
  assert.equal(press('Y', { ctrlKey: true }), 'redo')
  assert.equal(press('z', { ctrlKey: true }), 'undo')
  assert.equal(press('Z', { ctrlKey: true }), 'undo', 'Caps Lock on')
  assert.equal(press('z', { metaKey: true }), 'undo')
  assert.equal(press('s', { ctrlKey: true }), 'save')
  assert.equal(press('S', { ctrlKey: true }), 'save', 'Caps Lock on')
})

test('other keys and combinations behave as before', () => {
  assert.equal(press('z'), null)
  assert.equal(press('y', { metaKey: true }), null, 'Cmd+Y is not redo on a Mac')
  assert.equal(press('y', { ctrlKey: true, altKey: true }), null)
  assert.equal(press('Y', { ctrlKey: true, shiftKey: true }), null)
  assert.equal(press('S', { ctrlKey: true, shiftKey: true }), null, 'Ctrl+Shift+S was never save on Windows')
  assert.equal(press('c', { ctrlKey: true }), null)
  // Unchanged from before the fix: Ctrl+Alt+Z undoes, and Cmd+Shift+S (which a Mac reports as 's') saves.
  assert.equal(press('z', { ctrlKey: true, altKey: true }), 'undo')
  assert.equal(press('s', { metaKey: true, shiftKey: true }), 'save')
})

// A clip as the editor holds it: the fixture's first candidate with a status.
const clip = (patch = {}) => ({ ...structuredClone(fixture.candidates[0]), status: 'refining', caption_edits: [], ...patch })

/** A trim handle with its listeners, on a timeline 1000 px wide. */
const handle = () => {
  const listeners = {}
  const target = {
    focus() {},
    setPointerCapture() {},
    addEventListener: (name, listener) => { listeners[name] = listener },
    removeEventListener: (name) => { delete listeners[name] },
    parentElement: { parentElement: { getBoundingClientRect: () => ({ width: 1000 }) } }
  }
  return { listeners, press: { preventDefault() {}, stopPropagation() {}, clientX: 100, pointerId: 1, currentTarget: target } }
}

// BUG-059: the drags took their undo step without noting the baked render, so Undo left the clip in Refining.
test('undoing a drag on a baked clip brings Baked back', () => {
  const book = createEditHistory()
  const baked = clip({ status: 'baked' })
  let edits = [baked], undo = []
  const grip = handle()
  startTrimDrag(grip.press, 0, 0, 0, 10000, 12000, baked, 0, (update) => { edits = update(edits) }, () => { undo = book.step(edits, 0)(undo) }, () => {})
  grip.listeners.pointermove({ clientX: 150 })
  grip.listeners.pointermove({ clientX: 200 })
  grip.listeners.lostpointercapture()
  assert.equal(edits[0].status, 'refining', 'a drag takes a baked clip back to Refining')
  assert.deepEqual(edits[0].ranges[0], [2000, 5000])
  assert.equal(undo.length, 1, 'the whole drag is one undo step')
  assert.equal(book.restore(undo.at(-1), edits)[0].status, 'baked')
})

test('a baked snapshot whose content is not the current render is restored as Refining', () => {
  const book = createEditHistory()
  const first = clip({ status: 'baked' })
  // Edited, marked ready and baked again with other content: the render is now `second`.
  const second = clip({ status: 'baked', ranges: [[1500, 5000], [7000, 10000]] })
  const old = book.step([first], 0)([])
  book.step([second], 0)
  const edited = refineEdit(second, { title: 'Changed' })
  assert.equal(book.restore(old.at(-1), [edited])[0].status, 'refining')
  assert.equal(createEditHistory().restore([first], [edited])[0].status, 'refining', 'a render never noted is never Baked again')
  book.clear()
  assert.equal(book.restore(book.step([second], 0)([]).at(-1), [edited])[0].status, 'baked')
})

test('the editor keeps the last 50 undo steps', () => {
  const book = createEditHistory()
  let undo = []
  for (let i = 0; i < 60; i++) undo = book.step([clip({ title: `Title ${i}` })], 0)(undo)
  assert.equal(undo.length, 50)
  assert.equal(undo[0][0].title, 'Title 10')
})

// BUG-057: a slider fired a change, and an undo step, for every pixel of a drag; the title, one per keystroke.
test('a slider drag is one undo step, each key press one, and a held key one', () => {
  const gestures = createGestures()
  gestures.begin('crop-0')
  assert.equal(gestures.step('crop-0'), true)
  for (let i = 0; i < 200; i++) assert.equal(gestures.step('crop-0'), false)
  gestures.end('crop-0')
  for (let press = 0; press < 3; press++) {
    gestures.begin('crop-zoom')
    assert.equal(gestures.step('crop-zoom'), true, 'each key press is a step')
    assert.equal(gestures.step('crop-zoom'), false, 'its key repeats are not')
    gestures.end('crop-zoom')
  }
  gestures.begin('crop-1')
  assert.equal(gestures.step('caption-y'), true, 'a change to another control is its own step')
  assert.equal(gestures.step('crop-1'), true)
  gestures.end('crop-1')
  assert.equal(gestures.step('crop-1'), true, 'a change outside a gesture (set by a script) is a step')
  assert.equal(gestures.step('crop-1'), true)
})

// Clicking slider B while slider A (or the title) has focus: pointer down on B, B moves, A blurs, B takes focus.
test('the blur of the field before a slider does not split the slider drag into two steps', () => {
  const gestures = createGestures()
  gestures.focus('crop-zoom')
  gestures.begin('crop-1')
  assert.equal(gestures.step('crop-1'), true)
  gestures.end('crop-zoom')
  gestures.focus('crop-1')
  for (let i = 0; i < 20; i++) assert.equal(gestures.step('crop-1'), false)
  gestures.end('crop-1')
  assert.equal(gestures.step('crop-1'), true, 'after its own end, the next change is a new step')
  gestures.focus('title')
  assert.equal(gestures.step('title'), true)
  gestures.end('crop-zoom')
  assert.equal(gestures.step('title'), false, 'another control ending leaves the title gesture open')
})

// Chromium moves a slider on pointer down before it focuses it: focus must not start a second step mid-drag.
test('a slider that takes focus during its drag is still one undo step', () => {
  const gestures = createGestures()
  gestures.begin('crop-0')
  assert.equal(gestures.step('crop-0'), true)
  gestures.focus('crop-0')
  for (let i = 0; i < 20; i++) assert.equal(gestures.step('crop-0'), false)
  gestures.end('crop-0')
  gestures.focus('crop-zoom')
  gestures.begin('crop-zoom')
  assert.equal(gestures.step('crop-zoom'), true, 'focus, then a key press: one step for the press')
  gestures.end('crop-zoom')
})

test('typing in the title is one undo step per visit to the field', () => {
  const gestures = createGestures()
  gestures.focus('title')
  assert.equal(gestures.step('title'), true)
  for (const key of 'a longer title typed one key at a time') assert.equal(gestures.step('title'), false, `key ${key}`)
  gestures.end('title')
  gestures.focus('title')
  assert.equal(gestures.step('title'), true)
})

test('pressing a trim handle without moving adds no undo step', () => {
  let edits = [clip()], steps = 0, finished = false
  const grip = handle()
  startTrimDrag(grip.press, 0, 1, 0, 10000, 12000, edits[0], 0, (update) => { edits = update(edits) }, () => { steps += 1 }, () => { finished = true })
  grip.listeners.pointermove({ clientX: 100 })
  grip.listeners.lostpointercapture()
  assert.equal(finished, true)
  assert.equal(steps, 0)
  assert.equal(edits[0].status, 'refining')
  assert.deepEqual(edits[0].ranges, clip().ranges)
})

test('Split does nothing, and adds no undo step, when the playhead is not inside a cut', () => {
  const ranges = [[1000, 5000], [7000, 10000]]
  assert.deepEqual(splitRanges(ranges, 3000.4), [[1000, 3000], [3000, 5000], [7000, 10000]])
  assert.equal(splitRanges(ranges, 6000), null, 'between cuts')
  assert.equal(splitRanges(ranges, 1050), null, 'too close to the start')
  assert.equal(splitRanges(ranges, 9950), null, 'too close to the end')
  const many = Array.from({ length: 24 }, (_, i) => [i * 1000, i * 1000 + 900])
  assert.equal(splitRanges(many, 500), null, 'a clip has at most 24 cuts')
})

test('BUG-036: startTrimDrag focuses handle, tolerates setPointerCapture errors, filters pointerId on window fallback, and cleans up', () => {
  let focused = null
  let finished = 0
  let moves = 0
  const targetListeners = {}
  const winListeners = {}
  const prevWindow = globalThis.window
  globalThis.window = {
    addEventListener: (name, fn) => { winListeners[name] = fn },
    removeEventListener: (name) => { delete winListeners[name] }
  }
  try {
    const target = {
      isConnected: true,
      focus: (opts) => { focused = opts },
      setPointerCapture() { throw new Error('InvalidPointerId') },
      addEventListener: (name, fn) => { targetListeners[name] = fn },
      removeEventListener: (name) => { delete targetListeners[name] },
      parentElement: { parentElement: { getBoundingClientRect: () => ({ width: 1000 }) } }
    }
    const press = { preventDefault() {}, stopPropagation() {}, clientX: 100, pointerId: 7, currentTarget: target }
    const c = clip()
    startTrimDrag(press, 0, 0, 0, 10000, 12000, c, 0, () => { moves += 1 }, () => {}, () => { finished += 1 })
    assert.deepEqual(focused, { preventScroll: true })
    assert.equal(typeof winListeners.pointercancel, 'function', 'must register pointercancel fallback on window')
    assert.equal(typeof winListeners.pointerup, 'function', 'must register pointerup fallback on window')
    // Another pointer's events must be ignored completely.
    winListeners.pointermove({ pointerId: 99, pointerType: 'mouse', buttons: 1, clientX: 250 })
    winListeners.pointercancel({ pointerId: 99 })
    assert.equal(moves, 0)
    assert.equal(finished, 0)
    // Matching pointer moves then cancels cleanly.
    winListeners.pointermove({ pointerId: 7, pointerType: 'mouse', buttons: 1, clientX: 150 })
    assert.equal(moves, 1)
    winListeners.pointercancel({ pointerId: 7 })
    assert.equal(finished, 1)
    assert.equal(Object.keys(winListeners).length, 0, 'all window listeners removed after cancel')
    assert.equal(Object.keys(targetListeners).length, 0, 'all target listeners removed after cancel')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('a held arrow key on a handle is one undo step (BUG-283)', () => {
  const gestures = createGestures()
  const press = (control, repeats) => Array.from({ length: repeats + 1 }, (_, i) => keyStep(gestures, control, i > 0)).filter(Boolean).length
  assert.equal(press('trim:0:0', 60), 1)
  assert.equal(press('trim:0:0', 0), 1, 'the next press is a step of its own')
  assert.equal(press('trim:0:0', 0), 1)
  // The key was already down when the focus reached this handle.
  assert.equal(Array.from({ length: 60 }, () => keyStep(gestures, 'caption-position', true)).filter(Boolean).length, 1)
})

test('undo and redo show the clip they change (BUG-284)', () => {
  const before = [clip({ id: 'a' }), clip({ id: 'b' }), clip({ id: 'c' })]
  const only = (index) => before.map((c, i) => i === index ? { ...c, title: 'Edited' } : c)
  assert.equal(changedClip(before, only(0), 1), 0, 'edited clip 1, looking at clip 2')
  assert.equal(changedClip(before, only(2), 2), 2)
  assert.equal(changedClip(before, before.map((c) => ({ ...c, title: 'All' })), 1), 1, 'the one on screen changed too')
  assert.equal(changedClip(before, structuredClone(before), 1), 1)
})
