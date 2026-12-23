// Text typed in Long-form is kept until it is used (BUG-209), and an open dialog keeps the typing
// position while the page behind it updates (BUG-223). Run with: node --test tests/typed-text.test.cjs
const assert = require('node:assert/strict')
const { test } = require('node:test')
const path = require('node:path')
const vm = require('node:vm')
const { buildSync } = require('esbuild')

const bundle = (contents) => buildSync({
  stdin: { contents, resolveDir: path.resolve(__dirname, '..'), loader: 'tsx' },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', loader: { '.svg': 'dataurl', '.css': 'empty' }, write: false
}).outputFiles[0].text
const plain = (value) => JSON.parse(JSON.stringify(value))

const draftsCode = bundle(`export * from './src/renderer/longform/use-drafts-store'
  export * from './src/renderer/longform/new-video-draft'`)
/** One start of the app on the given saved storage. */
function start(store = new Map(), setItem = (key, value) => { store.set(key, value) }) {
  const module = { exports: {} }
  vm.runInNewContext(draftsCode, { module, exports: module.exports, require, localStorage: { getItem: (key) => store.get(key) ?? null, setItem } })
  const app = module.exports
  return { ...app, keep: (name, value) => app.useDraftsStore.getState().keep(name, value), drafts: () => plain(app.useDraftsStore.getState().drafts) }
}

test('typed text is there again after BridgeClip was closed, and gone once it is used', () => {
  const store = new Map()
  const app = start(store)
  app.keep(app.noteDraftName('v1', 'ch-1'), 'make the chart bigger')
  app.keep(app.styleDraftName('dossier'), 'warmer paper')
  app.keep(app.NEW_VIDEO_DRAFT, { ...app.EMPTY_VIDEO, topic: 'Roman concrete', format: 'vertical', minutes: '2', style: 'dossier' })

  const later = start(store)
  assert.deepEqual(later.drafts(), app.drafts())
  const form = later.videoDraft(later.drafts()[later.NEW_VIDEO_DRAFT])
  assert.deepEqual([form.topic, form.format, form.minutes, form.style, form.runMode], ['Roman concrete', 'vertical', '2', 'dossier', 'phases'])
  // Another chapter, video or style has its own.
  assert.equal(later.drafts()[later.noteDraftName('v1', 'ch-2')], undefined)

  later.keep(later.NEW_VIDEO_DRAFT, undefined)
  later.keep(later.styleDraftName('dossier'), undefined)
  assert.deepEqual(start(store).drafts(), { [later.noteDraftName('v1', 'ch-1')]: 'make the chart bigger' })
})

test('damaged or full storage never stops the typing, and only the last drafts are remembered', () => {
  for (const bad of ['', '{', '7', '[1]', 'null']) {
    const app = start(new Map([['bridgeclip.longform.drafts', bad]]))
    assert.deepEqual(app.drafts(), {})
    app.keep('note:a:b', 'x')
    assert.deepEqual(app.drafts(), { 'note:a:b': 'x' })
  }
  const full = start(new Map(), () => { throw new Error('full') })
  full.keep('note:a:b', 'x')
  assert.deepEqual(full.drafts(), { 'note:a:b': 'x' })

  const store = new Map()
  const app = start(store)
  for (let i = 0; i < 70; i++) app.keep(`note:v:${i}`, 'x')
  app.keep('note:v:0', 'huge '.repeat(20_000))
  const kept = Object.keys(start(store).drafts())
  assert.ok(kept.length <= 60 && kept.includes('note:v:69') && !kept.includes('note:v:0'))
})

test('a kept New video form from another version, or a damaged one, only fills in what the page can show', () => {
  const app = start()
  const empty = plain(app.EMPTY_VIDEO)
  for (const bad of [undefined, null, 'x', 7, [], {}]) assert.deepEqual(plain(app.videoDraft(bad)), empty)
  // The page as it first opens, with nothing kept, says nothing about "what you filled in before".
  for (const nothing of [app.videoDraft(undefined), app.EMPTY_VIDEO, app.videoDraft({ topic: '' }), { ...app.EMPTY_VIDEO, notes: '' }]) assert.ok(app.isEmptyVideo(nothing))
  assert.ok(!app.isEmptyVideo(app.videoDraft({ notes: 'keep it calm' })))
  const form = plain(app.videoDraft({ topic: 7, format: 'square', minutes: '99', captions: 'yes', runMode: 'all', research: 'none', style: 4, voice: {}, autonomous: 1, notes: 'n',
    models: { script: { provider: 'claude', model: 'opus', effort: 'medium' }, factcheck: { provider: 1 }, unknown: { provider: 'claude', model: 'x', effort: 'low' } } }))
  assert.deepEqual(form, { ...empty, notes: 'n', models: { script: { provider: 'claude', model: 'opus', effort: 'medium' } } })
  // A length of the other frame falls back to this frame's own.
  assert.equal(app.videoDraft({ format: 'vertical', minutes: '7' }).minutes, '1')
})

const dialogCode = bundle(`export { ConfirmDialog } from './src/renderer/components/ui/ConfirmDialog'
  export { EditInspector } from './src/renderer/components/EditInspector'
  export { useDialogKeys } from './src/renderer/longform/final-shared'`)

/** Runs one dialog's hooks like React would, with a pretend page: what has focus, and the keys it listens for. */
function openDialog(use) {
  const real = require('react')
  const slots = []
  let at = 0
  let waiting = []
  class Element { focus() { page.activeElement = this; page.focused.push(this) } querySelectorAll() { return [] } contains() { return true } closest() { return null } }
  const page = { activeElement: new Element(), focused: [], keys: new Set(), body: {}, fullscreenElement: null,
    addEventListener: (_type, fn) => page.keys.add(fn), removeEventListener: (_type, fn) => page.keys.delete(fn),
    // The one dialog that is open, so the keys are for it (BUG-322).
    querySelectorAll: () => [panel] }
  const panel = new Element()
  const slot = (make) => { const i = at++; if (!(i in slots)) slots[i] = make(); return slots[i] }
  const React = { ...real,
    useRef: (init) => slot(() => ({ current: init })), useId: () => slot(() => 'id'), useState: (init) => [slot(() => init), () => {}], useMemo: (fn) => fn(), useCallback: (fn) => fn,
    useEffect: (fn, deps) => { const own = slot(() => ({ deps: null })); if (!own.deps || !deps || deps.some((dep, i) => !Object.is(dep, own.deps[i]))) waiting.push(() => { own.undo?.(); own.undo = fn() }); own.deps = deps }
  }
  React.useLayoutEffect = React.useEffect
  const module = { exports: {} }
  const load = (name) => (name === 'react' ? React : require(name))
  new Function('module', 'exports', 'require', 'document', 'HTMLElement', 'window', dialogCode)(module, module.exports, load, page, Element, { bridgeclip: { edits: { inspect: () => new Promise(() => {}) } } })
  const before = page.activeElement
  const update = (onClose) => {
    at = 0
    use(module.exports, onClose, { useRef: React.useRef })
    // What React does after drawing: the elements are there, then the effects run.
    for (const entry of slots) if (entry && typeof entry === 'object' && 'current' in entry && entry.current === null) entry.current = panel
    const run = waiting
    waiting = []
    for (const effect of run) effect()
  }
  const press = (key) => { for (const fn of [...page.keys]) fn({ key, preventDefault() {}, shiftKey: false }) }
  const close = () => { for (const entry of slots) entry?.undo?.() }
  return { page, before, update, press, close }
}

for (const [name, use] of [
  ['the question dialog', (app, onClose) => app.ConfirmDialog({ request: { title: 'Delete?', body: 'x', confirmLabel: 'Delete', onConfirm() {} }, onClose })],
  ['Transcript & edits', (app, onClose) => app.EditInspector({ outputDir: 'run', onClose })],
  ['the Long-form dialogs', (app, onClose, { useRef }) => app.useDialogKeys(useRef(null), useRef(null), onClose)]
]) {
  test(`${name}: updates of the page behind it leave the typing position alone (BUG-223)`, () => {
    const dialog = openDialog(use)
    const closed = []
    dialog.update(() => closed.push('first'))
    assert.equal(dialog.page.focused.length, 1, 'focus goes in once, on opening')
    // The person goes to a text box; the page behind updates and hands over a new function each time.
    const box = { focus() {} }
    dialog.page.activeElement = box
    for (const time of ['second', 'third']) dialog.update(() => closed.push(time))
    assert.equal(dialog.page.focused.length, 1)
    assert.equal(dialog.page.activeElement, box)
    dialog.press('Escape')
    assert.deepEqual(closed, ['third'], 'Escape does what the page wants now')
    dialog.close()
    assert.equal(dialog.page.activeElement, dialog.before, 'focus returns to where it was before the dialog')
    assert.equal(dialog.page.keys.size, 0)
  })
}
