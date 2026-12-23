const assert = require('node:assert/strict')
const { test } = require('node:test')
const vm = require('node:vm')
const path = require('node:path')
const { buildSync } = require('esbuild')

const bundle = buildSync({
  stdin: { contents: "export * from './src/renderer/lib/clip-sorting'", resolveDir: path.resolve(__dirname, '..'), loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
}).outputFiles[0].text

function load(store = new Map()) {
  const module = { exports: {} }
  const localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value) } }
  vm.runInNewContext(bundle, { module, exports: module.exports, require, localStorage })
  return module.exports
}
const plain = (value) => JSON.parse(JSON.stringify(value))
const clip = (n) => ({ clip_index: n, s3_url: `file:///E:/runs/a/clip_${n}.mp4` })

test('choices are kept per run and by file, and sorting goes on where it stopped', () => {
  const store = new Map(), app = load(store), clips = [clip(0), clip(1), clip(2)]
  assert.equal(app.firstOpen(clips, {}), 0)
  app.saveChoices('run a', { 'clip_0.mp4': 'keep', 'clip_1.mp4': 'skip' })
  app.saveChoices('run b', { 'clip_0.mp4': 'skip' })
  const later = load(store) // another start of the app
  const choices = later.savedChoices('run a')
  assert.deepEqual(plain(choices), { 'clip_0.mp4': 'keep', 'clip_1.mp4': 'skip' })
  assert.equal(later.firstOpen(clips, choices), 2)
  assert.equal(later.firstOpen(clips.slice(0, 2), choices), 2, 'all sorted: the end')
  assert.deepEqual(plain(later.pickedBy(clips, choices, 'keep').map((item) => item.clip_index)), [0])
  assert.deepEqual(plain(later.pickedBy(clips, choices, 'skip').map((item) => item.clip_index)), [1])
  // Another file in the place of clip 0 has no choice yet.
  assert.equal(later.firstOpen([{ clip_index: 0, s3_url: 'E:\\runs\\a\\clip_0-new.mp4' }], choices), 0)
  later.saveChoices('run a', {})
  assert.deepEqual(plain(later.savedChoices('run a')), {})
  assert.deepEqual(plain(later.savedChoices('run b')), { 'clip_0.mp4': 'skip' })
})

test('damaged or full storage never stops the sorting, and only the last runs are remembered', () => {
  for (const bad of ['', '{', '7', '[7,["a"],["b",{"x":"maybe"}]]']) {
    const app = load(new Map([['bridgeclip.sorting', bad]]))
    assert.deepEqual(plain(app.savedChoices('b')), {})
    app.saveChoices('b', { 'c.mp4': 'keep' })
    assert.deepEqual(plain(app.savedChoices('b')), { 'c.mp4': 'keep' })
  }
  const module = { exports: {} }
  vm.runInNewContext(bundle, { module, exports: module.exports, require, localStorage: { getItem: () => null, setItem: () => { throw new Error('full') } } })
  module.exports.saveChoices('a', { 'c.mp4': 'keep' })
  const app = load()
  for (let i = 0; i < 45; i++) app.saveChoices(`run ${i}`, { 'c.mp4': 'keep' })
  assert.deepEqual(plain(app.savedChoices('run 4')), {})
  assert.deepEqual(plain(app.savedChoices('run 5')), { 'c.mp4': 'keep' })
})

test('the arrow keys, and nothing while another key is held', () => {
  const { actionFor } = load()
  const press = (key, held = {}) => actionFor({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...held })
  assert.deepEqual(['ArrowRight', 'ArrowLeft', 'ArrowUp', 'Backspace', ' ', 'Escape', 'ArrowDown', 'a'].map((key) => press(key)), ['keep', 'skip', 'back', 'back', 'play', 'close', null, null])
  assert.equal(press('ArrowLeft', { altKey: true }), null)
})
