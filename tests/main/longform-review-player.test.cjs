'use strict'
// Who can reach Review's live player. HyperFrames' own `play` server listens on every address of the
// computer and has no option for it, so BridgeClip makes the player it starts listen on 127.0.0.1 only:
// otherwise other devices on the network can open the person's chapter while Review is open.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { execFile } = require('node:child_process')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

/** The environment startHyperframes gives a command, without starting it. */
function environmentOf(args) {
  const { dir, cleanup } = tempDir('bridgeclip review player ')
  const before = process.env.PATH
  try {
    const { electron } = fakeElectron(dir)
    const started = []
    // An npx where resolveNpx looks for it on each platform.
    const node = path.join(dir, 'nodejs')
    fs.mkdirSync(path.join(node, 'node_modules', 'npm', 'bin'), { recursive: true })
    for (const file of ['node.exe', 'npx', path.join('node_modules', 'npm', 'bin', 'npx-cli.js')]) fs.writeFileSync(path.join(node, file), '')
    process.env.PATH = node
    const app = loadMain(`export * from './src/main/longform/hyperframes-cli'`, {
      electron,
      '../assistant/cli-process': {
        cliEnvironment: (pathValue, extra) => ({ PATH: pathValue, ...extra }),
        spawnCli: (_cli, cliArgs, options) => {
          started.push({ args: cliArgs, env: options.env })
          return { child: { stdin: Object.assign(new EventEmitter(), { end: () => {} }) }, exited: new Promise(() => {}), stop: () => {} }
        }
      }
    })
    const videoFolder = path.join(dir, 'video folder')
    const chapter = path.join(videoFolder, 'video', 'ch01')
    fs.mkdirSync(chapter, { recursive: true })
    fs.writeFileSync(path.join(chapter, 'index.html'), '<!doctype html>')
    fs.writeFileSync(path.join(chapter, 'package.json'), JSON.stringify({ scripts: { dev: 'npx --yes hyperframes@0.10.46 preview' } }))
    app.startHyperframes({ videoFolder, storageFolder: path.join(dir, 'storage'), chapter: 'ch01', args })
    assert.equal(started.length, 1)
    assert.ok(started[0].args.includes(args[0]))
    return started[0].env
  } finally {
    process.env.PATH = before
    cleanup()
  }
}

/** The address a server really listens on, for each way of asking, in a process started by another one as npx does. */
function addressesWith(nodeOptions) {
  const inner = `
    import { createServer } from 'node:http'
    import { createServer as createTcp } from 'node:net'
    const asked = {
      'listen(port)': (s, done) => { s.once('listening', done); s.listen(0) },
      'listen(port, callback)': (s, done) => s.listen(0, done),
      'listen(port, undefined, callback)': (s, done) => s.listen(0, undefined, done),
      'listen("port")': (s, done) => { s.once('listening', done); s.listen('0') },
      'listen()': (s, done) => { s.once('listening', done); s.listen() },
      'listen(callback)': (s, done) => s.listen(done),
      'listen({ port })': (s, done) => s.listen({ port: 0 }, done),
      'listen({ port }) from a prototype': (s, done) => s.listen(Object.create({ port: 0 }), done),
      'listen({ port, host: "0.0.0.0" })': (s, done) => s.listen({ port: 0, host: '0.0.0.0' }, done),
      'listen(port, "0.0.0.0")': (s, done) => s.listen(0, '0.0.0.0', done),
      'listen(port, "::")': (s, done) => s.listen(0, '::', done),
      'listen(port, "127.0.0.1")': (s, done) => s.listen(0, '127.0.0.1', done)
    }
    const out = {}
    for (const [name, listen] of Object.entries(asked)) {
      const server = name.includes('{') ? createTcp() : createServer()
      await new Promise((resolve) => listen(server, resolve))
      out[name] = server.address().address
      await new Promise((resolve) => server.close(resolve))
    }
    console.log(JSON.stringify(out))`
  const outer = `require('node:child_process').spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(inner)}], { stdio: 'inherit' })`
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}) }
    execFile(process.execPath, ['-e', outer], { env, timeout: 20_000 }, (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(JSON.parse(stdout))))
  })
}

test('the player HyperFrames serves for Review listens on this computer only', { timeout: 30_000 }, async () => {
  const env = environmentOf(['play', '--no-open', '--port', '12345'])
  assert.ok(env.NODE_OPTIONS, 'the player gets the setting that keeps it on 127.0.0.1')
  const addresses = await addressesWith(env.NODE_OPTIONS)
  assert.equal(Object.keys(addresses).length, 12)
  for (const [asked, address] of Object.entries(addresses)) assert.equal(address, '127.0.0.1', asked)
})

/** npm's npx-cli.js beside this Node, as its installers lay it out, or null. */
function npxCli() {
  const beside = path.dirname(process.execPath)
  return [path.join(beside, 'node_modules'), path.join(beside, '..', 'lib', 'node_modules')].map((dir) => path.join(dir, 'npm', 'bin', 'npx-cli.js')).find((file) => fs.existsSync(file)) ?? null
}

// npm gives what npx starts its own NODE_OPTIONS when the person's .npmrc sets node-options, over the one BridgeClip set.
test('the player stays on this computer also when the person’s .npmrc sets node-options', { timeout: 60_000, skip: !npxCli() && 'npx not found beside this Node' }, async () => {
  const env = environmentOf(['play', '--no-open', '--port', '12345'])
  const { dir, cleanup } = tempDir('bridgeclip npx ')
  try {
    fs.writeFileSync(path.join(dir, 'npmrc'), 'node-options=--max-old-space-size=4096\n')
    fs.writeFileSync(path.join(dir, 'serve.cjs'), "const s = require('node:http').createServer(); s.listen(0, () => { console.log('ADDRESS ' + s.address().address); s.close() })")
    const own = Object.fromEntries(Object.entries(env).filter(([name]) => /node_options/i.test(name)))
    const stdout = await new Promise((resolve, reject) => execFile(process.execPath, [npxCli(), '-c', 'node serve.cjs'], {
      cwd: dir, timeout: 50_000, env: { ...process.env, npm_config_userconfig: path.join(dir, 'npmrc'), npm_config_cache: path.join(dir, 'cache'), npm_config_offline: 'true', npm_config_update_notifier: 'false', ...own }
    }, (error, out, err) => (error ? reject(new Error(err || error.message)) : resolve(out))))
    assert.match(stdout, /ADDRESS 127\.0\.0\.1/)
  } finally { cleanup() }
})

test('a render keeps HyperFrames’ own way of listening', () => {
  assert.equal(environmentOf(['render', '--fps', '30']).NODE_OPTIONS, undefined)
})
