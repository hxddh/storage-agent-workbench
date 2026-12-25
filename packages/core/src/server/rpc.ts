/**
 * Local Headless HTTP + SSE RPC Server (`v50` Modular Dispatcher).
 *
 * Binds strictly to `127.0.0.1` with constant-time Bearer auth and delegates
 * to 3 crisp domain route modules: `routes/agent.ts`, `routes/storage.ts`,
 * and `routes/governance.ts`. Optionally serves static Agent-Native Canvas assets.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { resolve } from 'node:path'
import type { StorageAgentCore } from '../core.js'
import { discoverLocalEnvironment } from '../kernel/onboarding.js'
import type { LlmModelConfig } from '../kernel/providers.js'
import { handleAgentRoutes } from './routes/agent.js'
import { handleGovernanceRoutes } from './routes/governance.js'
import { sendJson, serveStatic } from './routes/helpers.js'
import { handleStorageRoutes } from './routes/storage.js'

export interface RpcServerOptions {
  port?: number
  host?: string
  token?: string
  defaultModel?: () => LlmModelConfig | null
  /** Optional directory holding built static Agent-Native Canvas files (`packages/web/dist`). */
  staticDir?: string
  /** Start the background WatchDaemon loop while the server is running. */
  enableWatchLoop?: boolean
}

export interface RunningRpcServer {
  server: Server
  url: string
  token: string
  close: () => Promise<void>
}

export async function startRpcServer(
  core: StorageAgentCore,
  options: RpcServerOptions = {},
): Promise<RunningRpcServer> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const token = options.token ?? randomBytes(24).toString('hex')
  const tokenBuf = Buffer.from(token)
  const staticRoot = options.staticDir ? resolve(options.staticDir) : null

  const checkAuth = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization ?? ''
    if (!auth.startsWith('Bearer ')) return false
    const provided = Buffer.from(auth.slice(7))
    if (provided.length !== tokenBuf.length) return false
    return timingSafeEqual(provided, tokenBuf)
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const path = url.pathname
      const method = req.method ?? 'GET'

      // Allow local Web/Desktop clients over loopback only
      const origin = req.headers.origin
      if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        res.setHeader('access-control-allow-origin', origin)
        res.setHeader('access-control-allow-headers', 'authorization, content-type')
        res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
      }
      if (method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      if (path === '/v1/health' && method === 'GET') {
        const llmSummary = core.llmSettings.getSummary()
        return sendJson(res, 200, {
          ok: true,
          version: '50.0.0',
          hasModel: Boolean(llmSummary.configured || options.defaultModel?.()),
          vaultBackend: core.vault.keyBackend,
          mcpServersCount: core.mcpClient.listServers().length,
          customSkillsCount: core.playbooks.list().filter((p) => p.source === 'user').length,
          eventSubscribers: core.events.subscriberCount,
        })
      }

      // Serve static Agent-Native Web Canvas for non-/v1 routes when configured
      if (!path.startsWith('/v1/')) {
        if (staticRoot && existsSync(staticRoot)) {
          return serveStatic(staticRoot, path, res)
        }
        return sendJson(res, 404, { error: `Route not found: ${method} ${path}` })
      }

      if (!checkAuth(req)) {
        return sendJson(res, 401, { error: 'Unauthorized: missing or invalid Bearer token.' })
      }

      // Global Real-Time SSE Event Hub
      if (path === '/v1/events' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        res.write(
          `event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString(), recent: core.events.getRecent(15) })}\n\n`,
        )
        const unsub = core.events.subscribe((evt) => {
          res.write(`id: ${evt.id}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`)
        })
        const hb = setInterval(() => {
          try {
            res.write(': heartbeat\n\n')
          } catch {
            // closed
          }
        }, 20_000)
        req.on('close', () => {
          clearInterval(hb)
          unsub()
        })
        return
      }

      if (path === '/v1/vault/rotate' && method === 'POST') {
        return sendJson(res, 200, { rotation: core.rotateVaultKey() })
      }

      if (path === '/v1/onboarding/discover' && method === 'GET') {
        const probe = url.searchParams.get('probe') !== '0'
        return sendJson(res, 200, {
          discovered: await discoverLocalEnvironment({ probeNetwork: probe }),
        })
      }

      const routeCtx = { core, req, res, url, path, method, defaultModel: options.defaultModel }
      if (await handleAgentRoutes(routeCtx)) return
      if (await handleStorageRoutes(routeCtx)) return
      if (await handleGovernanceRoutes(routeCtx)) return

      return sendJson(res, 404, { error: `Route not found: ${method} ${path}` })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes('not found') ? 404 : 400
      if (!res.headersSent) {
        sendJson(res, status, { error: msg })
      } else {
        res.end()
      }
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen())
  })

  if (options.enableWatchLoop) {
    core.watches.startLoop()
  }

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port

  return {
    server,
    url: `http://${host}:${actualPort}`,
    token,
    close: () => {
      if (options.enableWatchLoop) core.watches.stopLoop()
      return new Promise<void>((resolveClose, rejectClose) =>
        server.close((e) => (e ? rejectClose(e) : resolveClose())),
      )
    },
  }
}
