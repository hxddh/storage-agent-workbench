/**
 * Minimal Localhost HTTP + SSE Agent Runtime Server (`v52.0.0`).
 *
 * Security invariants:
 * - Binds STRICTLY to `127.0.0.1` by default.
 * - Strict Host-header allowlist + Origin-matched CORS (`Vary: Origin`) defeats DNS rebinding.
 * - SHA-256 constant-time Bearer token check (no length oracle, no empty-token bypass).
 * - Full top-level error boundary + tracked SSE lifecycle (`closeAllConnections()` on shutdown).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { StorageAgentCore } from '../index.js'
import { discoverLocalEnvironment } from '../kernel/onboarding.js'
import type { LlmModelConfig } from '../kernel/providers.js'
import { handleAgentRoutes } from './routes/agent.js'
import { handleConfigRoutes } from './routes/config.js'
import { handleGovernanceRoutes } from './routes/governance.js'
import { PayloadTooLargeError, sendJson, serveStatic } from './routes/helpers.js'

export interface RpcServerOptions {
  host?: string
  port?: number
  token?: string
  webDistDir?: string
  staticDir?: string
  defaultModel?: LlmModelConfig
}

export interface RunningRpcServer {
  url: string
  token: string
  close(): Promise<void>
}

export async function startRpcServer(
  core: StorageAgentCore,
  options: RpcServerOptions = {},
): Promise<RunningRpcServer> {
  const host = options.host ?? '127.0.0.1'
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const port = options.port ?? 0
  const token = options.token?.trim() || randomBytes(32).toString('hex')
  const staticRoot = options.webDistDir ?? options.staticDir
  const expectedHash = createHash('sha256').update(`Bearer ${token}`).digest()

  const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  let actualPort = port
  const activeSse = new Set<{ res: ServerResponse; cleanup: () => void }>()

  const allowedHosts = (): Set<string> => {
    const set = new Set<string>([`${urlHost}:${actualPort}`])
    if (isLoopbackBind) {
      set.add(`127.0.0.1:${actualPort}`)
      set.add(`localhost:${actualPort}`)
      set.add(`[::1]:${actualPort}`)
    }
    return set
  }

  const checkAuth = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization ?? ''
    const actualHash = createHash('sha256').update(auth).digest()
    return timingSafeEqual(actualHash, expectedHash)
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const rawHost = (req.headers.host ?? '').trim().toLowerCase()
      const allowed = allowedHosts()

      // Enforce strict Host allowlist on loopback binds to block DNS rebinding attacks
      if (isLoopbackBind && rawHost && !allowed.has(rawHost)) {
        return sendJson(res, 403, { error: 'Forbidden host header.' })
      }

      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
      if (origin) {
        try {
          const parsedOrigin = new URL(origin)
          if (parsedOrigin.protocol === 'http:' && allowed.has(parsedOrigin.host.toLowerCase())) {
            res.setHeader('access-control-allow-origin', origin)
            res.setHeader('vary', 'Origin')
          }
        } catch {
          // ignore malformed Origin
        }
      }
      res.setHeader('access-control-allow-headers', 'authorization, content-type')
      res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
      if (method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      let url: URL
      try {
        url = new URL(req.url ?? '/', `http://${urlHost}:${actualPort}`)
      } catch {
        return sendJson(res, 400, { error: 'Malformed request URL.' })
      }
      const path = url.pathname

      if (path === '/v1/health' && method === 'GET') {
        const llmSummary = core.llmSettings.getSummary()
        return sendJson(res, 200, {
          ok: true,
          version: '52.0.0',
          hasModel: Boolean(options.defaultModel || llmSummary.configured),
          accountsCount: core.accounts.list().length,
          skillsCount: core.playbooks.list().length,
          mcpServersCount: core.mcpClient.listServers().length,
        })
      }

      if (path.startsWith('/v1/')) {
        if (!checkAuth(req)) {
          return sendJson(res, 401, { error: 'Unauthorized: valid Bearer token required.' })
        }
      } else if (staticRoot) {
        return serveStatic(staticRoot, path, res, method)
      } else {
        return sendJson(res, 404, { error: 'Not found' })
      }

      if (path === '/v1/events' && method === 'GET') {
        if (res.destroyed || res.writableEnded) return
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        const safeWrite = (chunk: string) => {
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.write(chunk)
            } catch {
              cleanup()
            }
          }
        }
        let cleaned = false
        const unsub = core.events.subscribe((ev) => {
          safeWrite(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
        })
        const heartbeat = setInterval(() => safeWrite(': keepalive\n\n'), 20_000)
        heartbeat.unref?.()
        const entry = {
          res,
          cleanup: () => {
            if (cleaned) return
            cleaned = true
            clearInterval(heartbeat)
            unsub()
            activeSse.delete(entry)
          },
        }
        const cleanup = entry.cleanup
        activeSse.add(entry)
        res.once('close', cleanup)
        res.once('error', cleanup)
        safeWrite(`event: connected\ndata: ${JSON.stringify({ ok: true, version: '52.0.0' })}\n\n`)
        return
      }

      if (path === '/v1/onboarding/discover' && method === 'GET') {
        const probe = url.searchParams.get('probe') !== '0'
        return sendJson(res, 200, {
          discovered: await discoverLocalEnvironment({ probeNetwork: probe }),
        })
      }

      if (path === '/v1/vault/rotate' && method === 'POST') {
        return sendJson(res, 200, { rotation: core.rotateVaultKey() })
      }

      if (await handleAgentRoutes(core, req, res, url, path, method, options.defaultModel)) return
      if (await handleGovernanceRoutes(core, req, res, url, path, method)) return
      if (await handleConfigRoutes(core, req, res, path, method)) return

      return sendJson(res, 404, { error: `Unknown endpoint: ${method} ${path}` })
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        if (!res.writableEnded && !res.destroyed && !res.headersSent) {
          res.writeHead(413, {
            'content-type': 'application/json; charset=utf-8',
            connection: 'close',
          })
          res.end(JSON.stringify({ error: err.message }))
        }
        return
      }
      return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
  }

  const server = createServer((req, res) => {
    handler(req, res).catch((err) => {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })

  const addr = server.address()
  actualPort = typeof addr === 'object' && addr ? addr.port : port
  return {
    url: `http://${urlHost}:${actualPort}`,
    token,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const sse of [...activeSse]) {
          sse.cleanup()
          if (!sse.res.writableEnded && !sse.res.destroyed) sse.res.end()
        }
        server.close((err) => (err ? reject(err) : resolve()))
        ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
      }),
  }
}
