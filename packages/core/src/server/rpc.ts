/**
 * Minimal Localhost HTTP + SSE Agent Runtime Server (`v51.0.0`, pure Agent-Native routes).
 *
 * Security invariants:
 * - Binds STRICTLY to `127.0.0.1` by default.
 * - Requires 256-bit Bearer token (timing-safe) on every `/v1/*` route except `/v1/health`.
 * - Serves the static Generative Web Canvas when `webDistDir` is configured.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { StorageAgentCore } from '../index.js'
import { discoverLocalEnvironment } from '../kernel/onboarding.js'
import type { LlmModelConfig } from '../kernel/providers.js'
import { handleAgentRoutes } from './routes/agent.js'
import { handleConfigRoutes } from './routes/config.js'
import { handleGovernanceRoutes } from './routes/governance.js'
import { sendJson, serveStatic } from './routes/helpers.js'

export interface RpcServerOptions {
  host?: string
  port?: number
  token?: string
  webDistDir?: string
  staticDir?: string
  defaultModel?: LlmModelConfig
  enableWatchLoop?: boolean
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
  const port = options.port ?? 0
  const token = options.token ?? randomBytes(32).toString('hex')
  const staticRoot = options.webDistDir ?? options.staticDir
  const expectedBuf = Buffer.from(`Bearer ${token}`)

  const checkAuth = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization ?? ''
    const actualBuf = Buffer.from(auth)
    if (actualBuf.length !== expectedBuf.length) return false
    return timingSafeEqual(actualBuf, expectedBuf)
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', `http://${host}`)
    const path = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()

    res.setHeader('access-control-allow-origin', `http://${host}`)
    res.setHeader('access-control-allow-headers', 'authorization, content-type')
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
    if (method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (path === '/v1/health' && method === 'GET') {
      const llmSummary = core.llmSettings.getSummary()
      return sendJson(res, 200, {
        ok: true,
        version: '51.0.0',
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
      return serveStatic(staticRoot, path, res)
    } else {
      return sendJson(res, 404, { error: 'Not found' })
    }

    try {
      if (path === '/v1/events' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, version: '51.0.0' })}\n\n`)
        const unsub = core.events.subscribe((ev) => {
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
        })
        const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 20_000)
        req.on('close', () => {
          clearInterval(heartbeat)
          unsub()
        })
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
      return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
  }

  const server = createServer((req, res) => {
    void handler(req, res)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  if (options.enableWatchLoop) core.watches.startLoop()

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  return {
    url: `http://${host}:${actualPort}`,
    token,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (options.enableWatchLoop) core.watches.stopLoop()
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}
