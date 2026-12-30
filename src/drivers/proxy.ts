/**
 * HTTPS_PROXY and NO_PROXY for the storage SDKs, which do not read them. Each connection to a host is
 * a tunnel, so the proxy sees names of hosts and nothing else. Plain http is not sent to a proxy.
 */
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

const CONNECT_TIMEOUT_MS = 20_000

type Env = Record<string, string | undefined>

/** This computer and its network are never reached through a proxy. */
function isLocal(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  return (
    Boolean(isIP(host)) &&
    /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(host)
  )
}

export function proxyFor(host: string, env: Env = process.env): URL | undefined {
  const value = (env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY)?.trim()
  const name = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (!value || isLocal(name)) return undefined
  const direct = (env.no_proxy || env.NO_PROXY || '')
    .toLowerCase()
    .split(/[\s,]+/)
    .map((entry) => entry.replace(/:\d+$/, '').replace(/^\*?\./, ''))
    .filter(Boolean)
  if (direct.some((d) => d === '*' || name === d || name.endsWith(`.${d}`))) return undefined
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`)
    return url.protocol === 'http:' ? url : undefined
  } catch {
    return undefined
  }
}

type Done = (err: Error | null, socket?: unknown) => void

/** Opens a tunnel for the hosts that need one, and an ordinary connection for the others. */
export class ProxyAgent extends https.Agent {
  override createConnection(options: https.RequestOptions, done?: unknown) {
    const callback = done as Done
    const host = String(options.host ?? options.hostname)
    const proxy = proxyFor(host)
    if (!proxy) return super.createConnection(options, callback as never)
    const login = proxy.username
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : undefined
    const target = `${host}:${options.port || 443}`
    const request = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: target,
      headers: { host: target, ...(login ? { 'proxy-authorization': login } : {}) },
      agent: false,
      timeout: CONNECT_TIMEOUT_MS,
    })
    const fail = (err: Error) => {
      request.destroy()
      callback(err)
    }
    request.on('timeout', () => fail(new Error(`The proxy ${proxy.host} does not answer.`)))
    request.on('error', (err) =>
      callback(new Error(`The proxy ${proxy.host} failed: ${err.message}`)),
    )
    request.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        return fail(new Error(`The proxy ${proxy.host} refused ${host} (${response.statusCode}).`))
      }
      request.setTimeout(0)
      const { path: _path, ...tls } = options as object as Record<string, unknown>
      callback(
        null,
        tlsConnect({ ...tls, socket, servername: options.servername || host } as never),
      )
    })
    request.end()
    return undefined as never
  }
}

/** For an SDK that takes its own agent. Undefined when no proxy is set, so nothing changes. */
export const proxyAgent = (): ProxyAgent | undefined =>
  process.env.https_proxy ||
  process.env.HTTPS_PROXY ||
  process.env.all_proxy ||
  process.env.ALL_PROXY
    ? new ProxyAgent({ keepAlive: true, maxSockets: 50 })
    : undefined
