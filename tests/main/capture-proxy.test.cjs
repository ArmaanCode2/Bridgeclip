'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-094: a site capture connects only to addresses BridgeClip checked. The capture window goes through
// a proxy in main that resolves each host once, refuses any address that isn't public, and connects to
// the address it checked, so a name that changes to a private address after the check reaches nothing.

/** A TCP server on 127.0.0.1 that counts connections and answers each with `reply`. */
function server(reply) {
  const seen = []
  const srv = net.createServer((socket) => { seen.push(socket.remotePort); socket.on('error', () => {}); socket.end(reply) })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, seen, close: () => new Promise((done) => srv.close(() => done())) })))
}

/** Sends raw bytes to the proxy and resolves with everything it answers. */
function ask(port, text) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    let answer = ''
    socket.on('data', (chunk) => { answer += chunk })
    socket.on('error', () => resolve(answer))
    socket.on('close', () => resolve(answer))
    socket.write(text)
    setTimeout(() => socket.end(), 500)
  })
}

test('the capture proxy connects only to the address it checked: a name that rebinds to a private address reaches nothing', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-proxy-')
  const standIn = await server('public site')
  const canary = await server('private service')
  let proxy
  try {
    const { electron } = fakeElectron(dir)
    const app = loadMain("export { startCaptureProxy } from './src/main/longform/capture-proxy'", { electron })
    const lookups = []
    const dialled = []
    let answers = 0
    proxy = await app.startCaptureProxy({
      // The first answer is public, every later one private: the rebinding trick.
      lookup: async (host) => { lookups.push(host); return answers++ === 0 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }] },
      // The "public" address is a local stand-in; anything else would really be dialled.
      connect: ({ host, port }) => { dialled.push(`${host}:${port}`); return host === '93.184.216.34' ? net.connect(standIn.port, '127.0.0.1') : net.connect(port, host) }
    })
    const first = await ask(proxy.port, 'CONNECT site.test:443 HTTP/1.1\r\nHost: site.test:443\r\n\r\n')
    assert.match(first, /^HTTP\/1\.1 200/)
    assert.match(first, /public site/)
    assert.deepEqual(dialled, ['93.184.216.34:443'], 'it dialled the address it checked, not the name')
    const second = await ask(proxy.port, `CONNECT site.test:${canary.port} HTTP/1.1\r\nHost: site.test\r\n\r\n`)
    assert.match(second, /^HTTP\/1\.1 403/)
    assert.deepEqual(canary.seen, [], 'the private service saw no connection')
    assert.deepEqual(dialled, ['93.184.216.34:443'])
    assert.deepEqual(lookups, ['site.test', 'site.test'], 'one lookup per connection')
    // Plain http goes through the same check.
    const plain = await ask(proxy.port, `GET http://site.test:${canary.port}/x HTTP/1.1\r\nHost: site.test\r\nConnection: close\r\n\r\n`)
    assert.match(plain, /^HTTP\/1\.1 403/)
    assert.deepEqual(canary.seen, [])
    // An address written out, and localhost, are checked without a lookup.
    assert.match(await ask(proxy.port, `CONNECT 127.0.0.1:${canary.port} HTTP/1.1\r\n\r\n`), /^HTTP\/1\.1 403/)
    assert.match(await ask(proxy.port, `CONNECT localhost:${canary.port} HTTP/1.1\r\n\r\n`), /^HTTP\/1\.1 403/)
    assert.deepEqual(canary.seen, [])
  } finally {
    await proxy?.close()
    await standIn.close()
    await canary.close()
    cleanup()
  }
})

test('a plain http page is fetched from the address the proxy checked, never from this computer', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-proxy-http-')
  const site = http.createServer((request, response) => { response.end(`checked site ${request.url} for ${request.headers.host}`) })
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve))
  let proxy
  try {
    const { electron } = fakeElectron(dir)
    const app = loadMain("export { startCaptureProxy } from './src/main/longform/capture-proxy'", { electron })
    const dialled = []
    proxy = await app.startCaptureProxy({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      connect: ({ host, port }) => { dialled.push(`${host}:${port}`); return net.connect(site.address().port, '127.0.0.1') }
    })
    const answer = await ask(proxy.port, 'GET http://site.test/page?x=1 HTTP/1.1\r\nHost: site.test\r\nConnection: close\r\n\r\n')
    assert.match(answer, /^HTTP\/1\.1 200/)
    assert.match(answer, /checked site \/page\?x=1 for site\.test/)
    assert.deepEqual(dialled, ['93.184.216.34:80'])
  } finally {
    await proxy?.close()
    await new Promise((resolve) => site.close(resolve))
    cleanup()
  }
})

test('a site capture sends its window through the checking proxy before it loads the page', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-capture-')
  try {
    const calls = []
    const { electron } = fakeElectron(dir)
    const ses = {
      setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} },
      setProxy: async (config) => { calls.push(['setProxy', config]) }
    }
    class FakeWindow {
      constructor() {
        this.webContents = {
          id: 7,
          setWindowOpenHandler() {}, on() {}, setAudioMuted() {}, setWebRTCIPHandlingPolicy() {},
          loadURL: async (url) => { calls.push(['loadURL', url]) },
          executeJavaScript: async () => ({ title: 'Page', colours: [], fonts: [], height: 900 }),
          capturePage: async () => ({ toPNG: () => Buffer.alloc(200) }),
          getURL: () => 'http://93.184.216.34/'
        }
      }
      setContentSize() {}
      isDestroyed() { return false }
      destroy() {}
    }
    const app = loadMain("export { captureSite } from './src/main/longform/site-capture'", { electron: { ...electron, BrowserWindow: FakeWindow, session: { fromPartition: () => ses } } })
    const capture = await app.captureSite('http://93.184.216.34/')
    assert.equal(capture.title, 'Page')
    const order = calls.map(([name]) => name)
    assert.ok(order.indexOf('setProxy') >= 0 && order.indexOf('setProxy') < order.indexOf('loadURL'), order.join(', '))
    assert.match(calls.find(([name]) => name === 'setProxy')[1].proxyRules, /^http:\/\/127\.0\.0\.1:\d+$/)
  } finally { cleanup() }
})
/** A site that answers with `reply` and then keeps the connection open; `closed` resolves when the other side ends it. */
async function slowSite(reply) {
  let reached
  let gone
  const asked = new Promise((resolve) => { reached = resolve })
  const closed = new Promise((resolve) => { gone = resolve })
  const srv = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', () => { if (reply) socket.write(reply); reached() })
    socket.on('close', () => gone('closed'))
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  return { port: srv.address().port, asked, closed, close: () => new Promise((resolve) => srv.close(resolve)) }
}

test('a client that leaves ends the request going out, before or in the middle of the answer (BUG-061)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-proxy-leave-')
  const { electron } = fakeElectron(dir)
  const app = loadMain("export { startCaptureProxy } from './src/main/longform/capture-proxy'", { electron })
  try {
    for (const [when, reply] of [['before the answer', ''], ['in the middle of it', 'HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\nthe first part']]) {
      const site = await slowSite(reply)
      const proxy = await app.startCaptureProxy({ lookup: async () => [{ address: '93.184.216.34', family: 4 }], connect: () => net.connect(site.port, '127.0.0.1') })
      try {
        const client = net.connect(proxy.port, '127.0.0.1')
        client.on('error', () => {})
        client.write('GET http://site.test/big HTTP/1.1\r\nHost: site.test\r\n\r\n')
        await site.asked
        if (reply) await new Promise((resolve) => client.once('data', resolve))
        client.destroy()
        assert.equal(await Promise.race([site.closed, new Promise((resolve) => setTimeout(() => resolve('still going'), 2000))]), 'closed', when)
      } finally {
        await proxy.close()
        await site.close()
      }
    }
  } finally { cleanup() }
})

test('a site that breaks off in the middle of its answer ends the client’s too, instead of leaving it waiting', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-proxy-broken-')
  const { electron } = fakeElectron(dir)
  const app = loadMain("export { startCaptureProxy } from './src/main/longform/capture-proxy'", { electron })
  const site = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', (request) => {
      if (String(request).includes('/bad-chunk')) return socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\nnot a length\r\n')
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\nthe first part')
      setTimeout(() => socket.destroy(), 50)
    })
  })
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve))
  const proxy = await app.startCaptureProxy({ lookup: async () => [{ address: '93.184.216.34', family: 4 }], connect: () => net.connect(site.address().port, '127.0.0.1') })
  const client = net.connect(proxy.port, '127.0.0.1')
  try {
    const ended = new Promise((resolve) => client.once('close', () => resolve('ended')))
    client.on('error', () => {}).resume()
    client.write('GET http://site.test/big HTTP/1.1\r\nHost: site.test\r\n\r\n')
    assert.equal(await Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3000))]), 'ended')
    // A chunk that makes no sense: the answer must not look whole.
    const whole = await new Promise((resolve) => {
      const request = http.get({ host: '127.0.0.1', port: proxy.port, path: 'http://site.test/bad-chunk', agent: false }, (answer) => answer.on('error', () => {}).on('close', () => resolve(answer.complete)).resume())
      request.on('error', () => resolve(false))
    })
    assert.equal(whole, false)
  } finally {
    client.destroy()
    await proxy.close()
    await new Promise((resolve) => site.close(resolve))
    cleanup()
  }
})

test('a client that leaves while the connection out is being made leaves no connection behind (BUG-061)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-proxy-early-')
  const { electron } = fakeElectron(dir)
  const app = loadMain("export { startCaptureProxy } from './src/main/longform/capture-proxy'", { electron })
  const site = await slowSite('')
  let lookedUp
  const looking = new Promise((resolve) => { lookedUp = resolve })
  let answerLookup
  const proxy = await app.startCaptureProxy({
    lookup: () => { lookedUp(); return new Promise((resolve) => { answerLookup = () => resolve([{ address: '93.184.216.34', family: 4 }]) }) },
    connect: () => net.connect(site.port, '127.0.0.1')
  })
  try {
    const client = net.connect(proxy.port, '127.0.0.1')
    client.on('error', () => {})
    client.write('GET http://site.test/ HTTP/1.1\r\nHost: site.test\r\n\r\n')
    await looking
    client.destroy()
    await new Promise((resolve) => setTimeout(resolve, 100))
    answerLookup()
    assert.equal(await Promise.race([site.closed, site.asked.then(() => 'the request was sent'), new Promise((resolve) => setTimeout(() => resolve('still open'), 2000))]), 'closed')
  } finally {
    await proxy.close()
    await site.close()
    cleanup()
  }
})
