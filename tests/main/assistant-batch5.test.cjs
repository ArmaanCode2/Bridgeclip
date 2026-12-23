'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const { EventEmitter } = require('node:events')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    }
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

test('BUG-018: openrouter-agent ignores headers and keep-alives for onActivity, sets max_tokens, rejects non-integer tool index', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug018-')
  try {
    const { electron } = fakeElectron(dir)
    const app = loadMain(`export { runOpenRouterTurn } from './src/main/assistant/openrouter-agent'`, { electron })
    let sentBody = null
    let activity = 0
    const errKeepAlive = await app.runOpenRouterTurn({
      apiKey: 'k', model: 'm', systemPrompt: 's', history: [], prompt: 'hi', tools: [],
      signal: new AbortController().signal,
      fetch: async (_url, init) => {
        sentBody = JSON.parse(init.body)
        return sseResponse([': OPENROUTER PROCESSING\n\n', '\n\n', 'data: {"choices":[{"delta":{}}]}\n\n', 'data: [DONE]\n\n'])
      },
      onText: () => {},
      onActivity: () => { activity++ },
      callTool: async () => ({ text: 'ok' })
    })
    assert.equal(activity, 0, 'headers and keep-alive comments must not reset idle watchdog')
    assert.equal(sentBody.max_tokens, 8192)
    assert.match(errKeepAlive, /without replying/i)

    // Real delta.content DOES trigger onActivity.
    let realActivity = 0
    const okRes = await app.runOpenRouterTurn({
      apiKey: 'k', model: 'm', systemPrompt: 's', history: [], prompt: 'hi', tools: [],
      signal: new AbortController().signal,
      fetch: async () => sseResponse(['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n', 'data: [DONE]\n\n']),
      onText: () => {},
      onActivity: () => { realActivity++ },
      callTool: async () => ({ text: 'ok' })
    })
    assert.equal(okRes, null)
    assert.ok(realActivity >= 1)

    // Reasoning deltas reset watchdog, finish_reason:length gives a clear error, callTool gets scoped signal.
    let reasoningActivity = 0
    const lenErr = await app.runOpenRouterTurn({
      apiKey: 'k', model: 'm', systemPrompt: 's', history: [], prompt: 'hi', tools: [],
      signal: new AbortController().signal,
      fetch: async () => sseResponse([
        'data: {"choices":[{"delta":{"reasoning":"thinking..."}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
        'data: [DONE]\n\n'
      ]),
      onText: () => {},
      onActivity: () => { reasoningActivity++ },
      callTool: async () => ({ text: 'ok' })
    })
    assert.ok(reasoningActivity >= 1, 'reasoning delta must trigger onActivity')
    assert.match(lenErr, /output limit/i)

    let receivedSignal = null
    await app.runOpenRouterTurn({
      apiKey: 'k', model: 'm', systemPrompt: 's', history: [], prompt: 'hi',
      tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
      signal: new AbortController().signal,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body)
        if (body.messages.some((m) => m.role === 'tool')) {
          return sseResponse(['data: {"choices":[{"delta":{"content":"done"}}]}\n\n', 'data: [DONE]\n\n'])
        }
        return sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"t","arguments":"{}"}}]}}]}\n\n',
          'data: [DONE]\n\n'
        ])
      },
      onText: () => {},
      onActivity: () => {},
      callTool: async (_n, _a, signal) => { receivedSignal = signal; return { text: 'ok' } }
    })
    assert.ok(receivedSignal instanceof AbortSignal, 'callTool must receive scoped AbortSignal')

    // Non-integer / invalid tool_calls indexes (null / NaN / 1.5 / -1 / 16 / "0") must error instead of silently dropping.
    for (const rawIndex of ['null', '1.5', '-1', '16', '"0"']) {
      const badRes = await app.runOpenRouterTurn({
        apiKey: 'k', model: 'm', systemPrompt: 's', history: [], prompt: 'hi',
        tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
        signal: new AbortController().signal,
        fetch: async () => sseResponse([
          `data: {"choices":[{"delta":{"tool_calls":[{"index":${rawIndex},"id":"c1","function":{"name":"t","arguments":"{}"}}]}}]}\n\n`,
          'data: [DONE]\n\n'
        ]),
        onText: () => {},
        onActivity: () => {},
        callTool: async () => ({ text: 'ok' })
      })
      assert.ok(typeof badRes === 'string' && badRes.length > 0, `expected error for index=${rawIndex}`)
    }

    // finish_reason:length with a truncated tool call must return an error instead of executing the tool.
    let toolRan = false
    const truncToolErr = await app.runOpenRouterTurn({
      apiKey: 'k', model: 'm', systemPrompt: 's', history: [], prompt: 'hi',
      tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
      signal: new AbortController().signal,
      fetch: async () => sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"t","arguments":""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
        'data: [DONE]\n\n'
      ]),
      onText: () => {},
      onActivity: () => {},
      callTool: async () => { toolRan = true; return { text: 'ok' } }
    })
    assert.equal(toolRan, false, 'truncated tool call must never run')
    assert.match(truncToolErr, /output limit/i)
  } finally {
    cleanup()
  }
})

function fakeCliRun() {
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const stdin = new EventEmitter()
  stdin.write = () => {}
  let resolveExited
  const exited = new Promise((r) => { resolveExited = r })
  return {
    child: { stdout, stderr, stdin },
    exited,
    stop: () => resolveExited({ code: 1, signal: 'SIGTERM' }),
    finish: (code = 0) => resolveExited({ code, signal: null })
  }
}

test('BUG-019: SignInManager serializes concurrent start, uses homedir, keeps first URL past 32KB, guards old exit', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug019-si-')
  const prevHome = process.env.HOME
  delete process.env.HOME
  try {
    const { electron } = fakeElectron(dir)
    const spawned = []
    let releaseResolve
    const resolveWait = new Promise((r) => { releaseResolve = r })
    const app = loadMain(`export { SignInManager } from './src/main/assistant/sign-in'`, {
      electron,
      './cli-process': {
        resolveCli: async () => {
          await resolveWait
          return { command: 'claude', prefixArgs: [], pathValue: '' }
        },
        cliEnvironment: () => ({}),
        spawnCli: (_cli, _args, opts) => {
          const run = fakeCliRun()
          run.cwd = opts.cwd
          spawned.push(run)
          return run
        }
      }
    })
    const mgr = new app.SignInManager(() => {}, () => {})
    const p1 = mgr.start('claude')
    const p2 = mgr.start('claude')
    releaseResolve()
    await Promise.all([p1, p2])
    assert.equal(spawned.length, 1, 'concurrent start() must spawn only once')
    assert.equal(spawned[0].cwd, os.homedir())

    // Split OAuth URL must NOT be exposed before its delimiter arrives, and stderr interleaving must NOT corrupt it.
    spawned[0].child.stdout.emit('data', Buffer.from('Visit https://claude.ai/log'))
    assert.equal(mgr.state('claude').url, null, 'incomplete URL must not be published before delimiter')
    spawned[0].child.stderr.emit('data', Buffer.from('warning: keyring\n'))
    assert.equal(mgr.state('claude').url, null, 'stderr line must not prematurely terminate stdout URL')
    spawned[0].child.stdout.emit('data', Buffer.from('in?a=1\x1b[0m\nPaste code\n'))
    assert.equal(mgr.state('claude').url, 'https://claude.ai/login?a=1', 'split OAuth URL must complete cleanly across chunks and strip ANSI')
    spawned[0].child.stdout.emit('data', Buffer.from('https://claude.ai/other\n'))
    assert.equal(mgr.state('claude').url, 'https://claude.ai/login?a=1', 'completed first URL stays locked')
    spawned[0].child.stdout.emit('data', Buffer.alloc(40 * 1024, 'x'))
    assert.equal(mgr.state('claude').url, 'https://claude.ai/login?a=1', 'URL must persist after 40KB output')
    assert.equal(mgr.state('claude').acceptsCode, true)

    // Cancel and immediately start a second login before the first exits.
    mgr.cancel('claude')
    const p3 = mgr.start('claude')
    await p3
    assert.equal(spawned.length, 2)
    // First process finishes later — must not clear/overwrite the second login.
    spawned[0].finish(1)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(mgr.state('claude').status, 'waiting')
    spawned[1].finish(0)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    cleanup()
  }
})

test('BUG-019: signInAgy serializes concurrent start, keeps first URL past 32KB, and guards old exit', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug019-agy-')
  try {
    const { electron } = fakeElectron(dir)
    const spawned = []
    let releaseResolve
    let resolveGate = new Promise((r) => { releaseResolve = r })
    const app = loadMain(`
      export { signInAgy, cancelAgySignIn, openAgySignInPage, agyAccountAction } from './src/main/longform/agy'
    `, {
      electron,
      '../assistant/cli-process': {
        resolveCli: async () => {
          await resolveGate
          return { command: 'agy', prefixArgs: [], pathValue: '' }
        },
        cliEnvironment: () => ({}),
        spawnCli: () => {
          const run = fakeCliRun()
          spawned.push(run)
          return run
        }
      },
      './agy-gate': { agyRunActive: () => false }
    })
    const p1 = app.signInAgy()
    const p2 = app.signInAgy()
    releaseResolve()
    await Promise.all([p1, p2])
    assert.equal(spawned.length, 1, 'concurrent signInAgy() must spawn only once')

    spawned[0].child.stdout.emit('data', Buffer.from('Open https://accounts.google.com/o/oauth2/'))
    assert.equal(await app.openAgySignInPage(), false, 'incomplete agy URL must not open prematurely')
    spawned[0].child.stderr.emit('data', Buffer.from('keyring notice\n'))
    assert.equal(await app.openAgySignInPage(), false, 'stderr interleaving must not corrupt stdout URL')
    spawned[0].child.stdout.emit('data', Buffer.from('v2/auth?client=1\n'))
    spawned[0].child.stdout.emit('data', Buffer.alloc(40 * 1024, 'y'))
    assert.equal(await app.openAgySignInPage(), true)

    resolveGate = Promise.resolve()
    app.cancelAgySignIn()
    await app.signInAgy()
    assert.equal(spawned.length, 2)
    spawned[0].finish(1)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(app.agyAccountAction().status, 'waiting')
    app.cancelAgySignIn()
  } finally {
    cleanup()
  }
})

test('the 15 minutes of a reply count only the model’s own time (BUG-291)', async (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-bug291-')
  t.after(cleanup)
  const app = loadMain(`export { runOpenRouterTurn } from './src/main/assistant/openrouter-agent'`, { electron: fakeElectron(dir).electron })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const call = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","type":"function","function":{"name":"wait_for_job","arguments":"{}"}}]}}]}\n\n'
  const run = (thinking) => {
    let step = 0
    return app.runOpenRouterTurn({
      apiKey: 'k', model: 'm', systemPrompt: 's', history: [], prompt: 'hi', tools: [], signal: new AbortController().signal,
      fetch: async (_url, init) => {
        t.mock.timers.tick(thinking * 60_000)
        if (init.signal?.aborted) throw new Error('aborted')
        return sseResponse([step++ < 2 ? call : 'data: {"choices":[{"delta":{"content":"Done"}}]}\n\n', 'data: [DONE]\n\n'])
      },
      onText: () => {}, onActivity: () => {},
      callTool: async () => { t.mock.timers.tick(16 * 60_000); return { text: 'ok' } }
    })
  }
  assert.equal(await run(1), null, 'two waits of 16 minutes')
  assert.match(await run(6), /took too long/, 'three times six minutes of its own')
})
