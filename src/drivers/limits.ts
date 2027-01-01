/**
 * Time limits for the SDKs of S3 and COS, which wait for ever by themselves. Only silence counts: a
 * transfer that moves may take as long as it needs, and so may one that waits for our side.
 */
import http from 'node:http'
import https from 'node:https'
import type { Socket } from 'node:net'
import { proxyAgent } from './proxy.js'

const LIMITS = {
  connect: 10_000,
  idle: 60_000,
  /** Copying 5 GB and joining 10,000 parts happen on the server, which says nothing until the end. */
  serverWork: 15 * 60_000,
  /**
   * Bytes per second. Neither Node (over TLS) nor Bun tells how much of an upload has left, so one
   * gets the time that this speed of the whole line needs.
   */
  slowestUpload: 16 * 1024,
}

const timeoutError = (message: string) =>
  Object.assign(new Error(message), { name: 'TimeoutError', code: 'ETIMEDOUT' })

type Sent = http.ClientRequest & { res?: http.IncomingMessage }

/** The other side waits for us: nobody takes what it sent, or we have nothing to send yet. */
function waitsForUs(request: Sent): boolean {
  const { res } = request
  if (!res) return !request.writableEnded && request.writableLength === 0
  return res.readableLength > 0 || (res.isPaused() && res.listenerCount('readable') === 0)
}

const serverWorks = (request: http.ClientRequest) =>
  request.hasHeader('x-amz-copy-source') ||
  request.hasHeader('x-cos-copy-source') ||
  (request.method === 'POST' && /[?&]uploadId=/i.test(request.path))

function limit<A extends http.Agent>(agent: A, limits: typeof LIMITS): A {
  const guarded = new WeakSet<Socket>()
  /** Requests that share the line now. */
  const inUse = () =>
    Math.max(
      1,
      Object.values(agent.sockets).reduce((sum, list) => sum + (list?.length ?? 0), 0),
    )
  const guard = (socket: Socket, host: string) => {
    if (guarded.has(socket)) return
    guarded.add(socket)
    const opening = setTimeout(
      () => socket.destroy(timeoutError(`${host} does not answer.`)),
      limits.connect,
    )
    const opened = () => clearTimeout(opening)
    socket.once('encrypted' in socket ? 'secureConnect' : 'connect', opened)
    socket.once('close', opened)
    let silent: { request?: Sent; ms: number; at: number } = { ms: 0, at: 0 }
    socket.on('timeout', () => {
      const { _httpMessage: request } = socket as { _httpMessage?: Sent }
      if (!request) return
      const now = Date.now()
      const still = silent.request === request && now - silent.at < limits.idle * 1.5
      silent = { request, ms: (still ? silent.ms : 0) + limits.idle, at: now }
      const upload = request.res ? 0 : Number(request.getHeader('content-length')) || 0
      const allowed = serverWorks(request)
        ? limits.serverWork
        : limits.idle + ((upload * inUse()) / limits.slowestUpload) * 1000
      if (waitsForUs(request) || silent.ms < allowed) {
        socket.setTimeout(limits.idle)
        return
      }
      const error = timeoutError(
        `${host} sent and took nothing for ${Math.round(silent.ms / 1000)} seconds.`,
      )
      request.res?.destroy(error)
      socket.destroy(error)
    })
  }
  type Open = (options: http.RequestOptions, done: (err: unknown, s?: Socket) => void) => Socket
  const own = agent as unknown as { createConnection: Open; options: { timeout?: number } }
  // The agent sets this on every socket, also on one that is used again.
  own.options.timeout = limits.idle
  const open = own.createConnection
  own.createConnection = (options, done) => {
    const host = String(options.host ?? options.hostname)
    const socket = open.call(agent, options, (err, later) => {
      if (later) guard(later, host)
      done(err, later)
    })
    if (socket) guard(socket, host)
    return socket
  }
  return agent
}

/** Connections for an SDK, through the proxy of the environment where there is one. */
export function limitedAgents(limits: Partial<typeof LIMITS> = {}) {
  const all = { ...LIMITS, ...limits }
  const options = { keepAlive: true, maxSockets: 50 }
  return {
    httpAgent: limit(new http.Agent(options), all),
    httpsAgent: limit(proxyAgent() ?? new https.Agent(options), all),
  }
}
