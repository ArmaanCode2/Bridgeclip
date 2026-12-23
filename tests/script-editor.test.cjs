'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const vm = require('node:vm')
const { build } = require('esbuild')

async function loadScriptEditor() {
  const stubPlugin = {
    name: 'stub-content-shared',
    setup(esbuild) {
      esbuild.onResolve({ filter: /^\.\/content-shared$/ }, () => ({ path: 'content-shared-stub', namespace: 'stub' }))
      esbuild.onLoad({ filter: /^content-shared-stub$/, namespace: 'stub' }, () => ({
        contents: `
          export const VERDICT_LABEL = {};
          export const VERDICT_ORDER = [];
          export const VERDICT_TONE = {};
          export const phaseSignature = () => 'sig';
          export const useLeaveGuard = () => ({ leave: (fn) => fn(), dialog: null });
          export const useVideoPhase = () => ({ detail: { title: 'Video' }, phase: { status: 'waiting-approval', approval: 'script' } });
        `,
        loader: 'js'
      }))
    }
  }
  const bundled = (await build({
    stdin: {
      contents: `export { ScriptEditorView } from './src/renderer/longform/ScriptEditorView'`,
      resolveDir: path.resolve(__dirname, '..'),
      loader: 'tsx'
    },
    plugins: [stubPlugin],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    jsx: 'automatic',
    write: false
  })).outputFiles[0].text
  return bundled
}

let bundlePromise
const getBundle = () => (bundlePromise ??= loadScriptEditor())

function makeScript(revision, p1Text = 'Alpha', p2Text = 'Beta') {
  return {
    title: 'Demo',
    header: '',
    revision,
    targetMinutes: 6,
    words: 2,
    wordsPerMinute: 150,
    estimatedSeconds: 1,
    approved: false,
    editedAfterCheck: false,
    usedByLater: false,
    factcheck: null,
    claims: [],
    context: [],
    chapters: [{
      heading: 'Intro',
      paragraphs: [
        { id: 'P1', text: p1Text, visuals: ['v1'] },
        { id: 'P2', text: p2Text, visuals: ['v2'] }
      ]
    }]
  }
}

async function mountScriptEditor(api) {
  let states = []
  let refs = []
  let memos = []
  let callbacks = []
  let effects = []
  let cleanups = []
  let mounted = true
  let idxState = 0
  let idxRef = 0
  let idxMemo = 0
  let idxCb = 0
  let idxEff = 0
  let lastTree = null
  const depsChanged = (prev, next) => !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]))
  const postUnmountWrites = []

  const fakeReact = {
    memo: (fn) => fn,
    forwardRef: (fn) => fn,
    useState: (init) => {
      const i = idxState++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = (next) => {
        if (!mounted) postUnmountWrites.push(i)
        states[i] = typeof next === 'function' ? next(states[i]) : next
        render()
      }
      return [states[i], set]
    },
    useRef: (init) => {
      const i = idxRef++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useMemo: (fn, deps) => {
      const i = idxMemo++
      if (!memos[i] || depsChanged(memos[i].deps, deps)) memos[i] = { value: fn(), deps }
      return memos[i].value
    },
    useCallback: (fn, deps) => {
      const i = idxCb++
      if (!callbacks[i] || depsChanged(callbacks[i].deps, deps)) callbacks[i] = { fn, deps }
      return callbacks[i].fn
    },
    useEffect: (fn, deps) => {
      const i = idxEff++
      if (!effects[i] || depsChanged(effects[i].deps, deps)) {
        effects[i] = { deps }
        const ret = fn()
        if (typeof ret === 'function') cleanups.push(ret)
      }
    },
    useLayoutEffect: (fn, deps) => fakeReact.useEffect(fn, deps),
    useSyncExternalStore: (_sub, snap) => snap(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } })
  }
  const fakeJsx = {
    Fragment: Symbol('Fragment'),
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props })
  }
  const fakeRequire = (name) => {
    if (name === 'react') return fakeReact
    if (name === 'react/jsx-runtime') return fakeJsx
    if (name === 'lucide-react') return new Proxy({}, { get: () => () => null })
    if (name.endsWith('content-shared') || name.includes('content-shared')) {
      return {
        VERDICT_LABEL: {}, VERDICT_ORDER: [], VERDICT_TONE: {},
        phaseSignature: () => 'sig',
        useLeaveGuard: () => ({ leave: (fn) => fn(), dialog: null }),
        useVideoPhase: () => ({ detail: { title: 'Video' }, phase: { status: 'waiting-approval', approval: 'script' } })
      }
    }
    return require(name)
  }
  const module = { exports: {} }
  const context = {
    module, exports: module.exports, require: fakeRequire,
    window: { bridgeclip: api }, document: { body: {} },
    navigator: {}, console, setTimeout, clearTimeout, Promise, Object, Array, Map, Set, Math, Error
  }
  vm.runInNewContext(await getBundle(), context)
  const { ScriptEditorView } = module.exports

  let rendering = false
  function render() {
    if (rendering || !mounted) return
    rendering = true
    try {
      idxState = idxRef = idxMemo = idxCb = idxEff = 0
      lastTree = ScriptEditorView({ videoId: 'vid-1' })
    } finally {
      rendering = false
    }
  }
  function findAll(node, pred, out = []) {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach((n) => findAll(n, pred, out)); return out }
    if (pred(node)) out.push(node)
    if (node.props?.children) findAll(node.props.children, pred, out)
    if (node.props?.action) findAll(node.props.action, pred, out)
    if (node.props?.leading) findAll(node.props.leading, pred, out)
    return out
  }
  render()
  return {
    getTree: () => lastTree,
    findAll: (pred) => findAll(lastTree, pred),
    unmount: () => { mounted = false; cleanups.splice(0).forEach((fn) => fn()) },
    postUnmountWrites
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('ScriptEditorView preserves edits typed while saveScript is in flight and guards double-click and unmount', async () => {
  const saveGate = deferred()
  let saveCalls = 0
  const api = {
    longform: {
      script: async () => makeScript('r1'),
      saveScript: async (_id, edit) => {
        saveCalls++
        await saveGate.promise
        return makeScript('r2', edit.paragraphs.find((p) => p.id === 'P1')?.text ?? 'Alpha', 'Beta')
      },
      detail: async () => ({ id: 'vid-1', title: 'Video', phases: [] }),
      videos: async () => []
    }
  }
  const view = await mountScriptEditor(api)
  await new Promise((r) => setTimeout(r, 20))

  const cards = () => view.findAll((n) => n.props && n.props.paragraph && n.props.onText)
  cards().find((c) => c.props.paragraph.id === 'P1').props.onText('P1', 'Alpha edited')

  const saveBtn = () => view.findAll((n) => n.props && typeof n.props.onClick === 'function' && n.props.children === 'Save')[0]
  saveBtn().props.onClick()
  // Rapid double-click must not send a second IPC with stale revision.
  saveBtn().props.onClick()
  assert.equal(saveCalls, 1)

  // Edit P2 AND edit P1 further while P1 save is in flight.
  cards().find((c) => c.props.paragraph.id === 'P2').props.onText('P2', 'Beta mid-save')
  cards().find((c) => c.props.paragraph.id === 'P1').props.onText('P1', 'Alpha newer')

  saveGate.resolve()
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(cards().find((c) => c.props.paragraph.id === 'P2').props.text, 'Beta mid-save')
  assert.equal(cards().find((c) => c.props.paragraph.id === 'P1').props.text, 'Alpha newer')

  // Unmount mid-save produces zero post-unmount state setter calls.
  const saveGate2 = deferred()
  api.longform.saveScript = async () => saveGate2.promise
  saveBtn().props.onClick()
  view.unmount()
  saveGate2.resolve(makeScript('r3'))
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(view.postUnmountWrites, [])
})
