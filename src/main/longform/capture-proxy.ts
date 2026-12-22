import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'http'
import { lookup as dnsLookup } from 'dns/promises'
import { connect as netConnect, isIP, type AddressInfo, type Socket } from 'net'
import { isPublicAddress } from '../network-policy'

/**
 * The site capture's way out (BUG-094). Chromium would resolve each host again after BridgeClip checked
 * it, so a name could point at a public address for the check and a private one (a router, a local dev
 * server) for the connection. The capture window instead goes through this proxy on 127.0.0.1, which
 * resolves each host once, refuses unless every address is public, and connects to an address it checked:
 * CONNECT tunnels for https and wss (the page stays encrypted end to end), plain forwarding for http.
 */

export type ProxyLookup = (host: string) => Promise<{ address: string; family: number }[]>
export type ProxyConnect = (options: { host: string; port: number }) => Socket

export interface CaptureProxy {
  port: number
  close: () => Promise<void>
}

const LOOKUP_TIMEOUT_MS = 10_000
const CONNECT_TIMEOUT_MS = 5_000

/** The addresses to connect to for `host`, all checked public; empty when any isn't, or it doesn't resolve. */
async function checkedAddresses(host: string, lookup: ProxyLookup): Promise<string[]> {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (!bare || bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local')) return []
  if (isIP(bare)) return isPublicAddress(bare) ? [bare] : []
  let timer: NodeJS.Timeout | undefined
  try {
    const answers = await Promise.race([
      lookup(bare),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('The lookup took too long.')), LOOKUP_TIMEOUT_MS) })
    ])
    if (!answers.length || !answers.every(({ address }) => isPublicAddress(address))) return []
    // IPv4 first: a network with IPv6 that goes nowhere would otherwise stall each connection.
    const addresses = answers.map(({ address }) => address)
    return [...addresses.filter((address) => isIP(address) === 4), ...addresses.filter((address) => isIP(address) !== 4)]
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/** The first checked address that answers within a few seconds, tried in order. */
function dial(addresses: string[], port: number, connect: ProxyConnect, open: Set<Socket>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const attempt = (index: number): void => {
      if (index >= addresses.length) {
        reject(new Error('No checked address answered.'))
        return
      }
      const socket = connect({ host: addresses[index], port })
      open.add(socket)
      socket.once('close', () => open.delete(socket))
      let settled = false
      const failed = (): void => {
        if (settled) return
        settled = true
        socket.destroy()
        attempt(index + 1)
      }
      socket.setTimeout(CONNECT_TIMEOUT_MS, failed)
      socket.once('error', failed)
      socket.once('connect', () => {
        if (settled) return
        settled = true
        socket.setTimeout(0)
        socket.off('error', failed)
        resolve(socket)
      })
    }
    attempt(0)
  })
}

/** CONNECT host:port: a tunnel to a checked address, or a refusal. */
async function tunnel(request: IncomingMessage, client: Socket, head: Buffer, lookup: ProxyLookup, connect: ProxyConnect, open: Set<Socket>): Promise<void> {
  client.on('error', () => {})
  const target = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(request.url ?? '')
  const port = target ? Number(target[2]) : 0
  const addresses = target && port > 0 && port < 65536 ? await checkedAddresses(target[1], lookup) : []
  if (!addresses.length) {
    client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
    return
  }
  let upstream: Socket
  try {
    upstream = await dial(addresses, port, connect, open)
  } catch {
    client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    return
  }
  // The window gave up while the connection was being made.
  if (client.destroyed) {
    upstream.destroy()
    return
  }
  upstream.on('error', () => client.destroy())
  client.on('close', () => upstream.destroy())
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  if (head.length) upstream.write(head)
  upstream.pipe(client)
  client.pipe(upstream)
}

/** A plain http request in absolute form: forwarded over a connection to a checked address, or refused. */
async function forward(request: IncomingMessage, response: ServerResponse, lookup: ProxyLookup, connect: ProxyConnect, open: Set<Socket>): Promise<void> {
  let url: URL
  try {
    url = new URL(request.url ?? '')
  } catch {
    response.writeHead(400).end()
    return
  }
  if (url.protocol !== 'http:' || url.username || url.password) {
    response.writeHead(403).end()
    return
  }
  const addresses = await checkedAddresses(url.hostname, lookup)
  if (!addresses.length) {
    response.writeHead(403).end()
    return
  }
  const port = Number(url.port || 80)
  let socket: Socket
  try {
    socket = await dial(addresses, port, connect, open)
  } catch {
    response.writeHead(502).end()
    return
  }
  // The window gave up while the connection was being made.
  if (response.destroyed) {
    socket.destroy()
    return
  }
  const headers = { ...request.headers }
  delete headers['proxy-connection']
  delete headers['proxy-authorization']
  // The request goes over the socket to the checked address. No `agent`: with one, Node opens its own
  // connection and ignores createConnection; host and port name the checked address all the same.
  const upstream = httpRequest({ createConnection: () => socket, host: socket.remoteAddress ?? addresses[0], port, method: request.method, path: `${url.pathname}${url.search}`, headers, setHost: false })
  // The window gave up before the whole answer was in: nothing is left to fetch it for (BUG-061).
  response.on('close', () => { if (!response.writableFinished) upstream.destroy() })
  upstream.on('response', (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.headers)
    // A site that breaks off leaves the answer without an end, and the window would wait for it.
    answer.on('close', () => { if (!answer.complete) response.destroy() })
    answer.pipe(response)
  })
  upstream.on('error', () => {
    // Part of an answer must not look like all of it.
    if (response.headersSent) return response.destroy()
    response.writeHead(502)
    response.end()
  })
  request.pipe(upstream)
}

/** Starts the proxy on 127.0.0.1 at a free port. `lookup` and `connect` are for tests. */
export function startCaptureProxy(options: { lookup?: ProxyLookup; connect?: ProxyConnect } = {}): Promise<CaptureProxy> {
  const lookup: ProxyLookup = options.lookup ?? ((host) => dnsLookup(host, { all: true }))
  const connect: ProxyConnect = options.connect ?? ((target) => netConnect(target))
  const sockets = new Set<Socket>()
  // Connections out, closed with the proxy too.
  const upstream = new Set<Socket>()
  const server = createServer((request, response) => { void forward(request, response, lookup, connect, upstream) })
  server.on('connect', (request: IncomingMessage, client: Socket, head: Buffer) => { void tunnel(request, client, head, lookup, connect, upstream) })
  server.on('clientError', (_error, socket) => socket.destroy())
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        port,
        close: () => new Promise<void>((done) => {
          for (const socket of [...sockets, ...upstream]) socket.destroy()
          server.close(() => done())
        })
      })
    })
  })
}
