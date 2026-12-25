/**
 * Local Headless HTTP + SSE RPC Server.
 *
 * Binds strictly to 127.0.0.1 with bearer-token auth so thin clients
 * (Web Workbench, CLI remote mode, or a future Native Shell / NSH app)
 * can drive StorageAgentCore cleanly over a stable JSON/SSE contract.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { StorageAgentCore } from '../core'
import { createLlmClient, type LlmModelConfig } from '../kernel/providers'
import type { AccountInput } from '../types'

export interface RpcServerOptions {
  port?: number
  host?: string
  token?: string
  defaultModel?: () => LlmModelConfig | null
}

export interface RunningRpcServer {
  server: Server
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
  const token = options.token ?? randomBytes(24).toString('hex')
  const tokenBuf = Buffer.from(token)

  const checkAuth = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization ?? ''
    if (!auth.startsWith('Bearer ')) return false
    const provided = Buffer.from(auth.slice(7))
    return provided.length === tokenBuf.length && timingSafeEqual(provided, tokenBuf)
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`)
      const path = url.pathname
      const method = req.method ?? 'GET'

      if (path === '/v1/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, version: '2.0.0-alpha.1' })
      }

      if (!checkAuth(req)) {
        return sendJson(res, 401, { error: 'Unauthorized: missing or invalid Bearer token.' })
      }

      // Accounts
      if (path === '/v1/accounts' && method === 'GET') {
        return sendJson(res, 200, { accounts: core.accounts.list() })
      }
      if (path === '/v1/accounts' && method === 'POST') {
        const body = (await readJson(req)) as AccountInput
        return sendJson(res, 201, { account: core.accounts.save(body) })
      }
      const acctMatch = /^\/v1\/accounts\/([^/]+)$/.exec(path)
      if (acctMatch && method === 'DELETE') {
        core.accounts.remove(decodeURIComponent(acctMatch[1]!))
        return sendJson(res, 200, { deleted: true })
      }

      // Sessions & SSE Agent Turns
      if (path === '/v1/sessions' && method === 'GET') {
        return sendJson(res, 200, { sessions: core.kernel.listSessions() })
      }
      if (path === '/v1/sessions' && method === 'POST') {
        const body = (await readJson(req)) as { title?: string }
        return sendJson(res, 201, { session: core.kernel.createSession(body.title) })
      }
      const turnMatch = /^\/v1\/sessions\/([^/]+)\/turns$/.exec(path)
      if (turnMatch && method === 'POST') {
        const sessionId = decodeURIComponent(turnMatch[1]!)
        const body = (await readJson(req)) as { prompt: string; model?: LlmModelConfig }
        const modelCfg = body.model ?? options.defaultModel?.()
        if (!modelCfg) {
          return sendJson(res, 400, { error: 'No LLM model configured.' })
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        const ac = new AbortController()
        req.on('close', () => ac.abort())

        try {
          const result = await core.kernel.runTurn({
            sessionId,
            prompt: body.prompt,
            llm: createLlmClient(modelCfg),
            contextWindow: modelCfg.contextWindow,
            signal: ac.signal,
            emit: (event) => {
              res.write(`data: ${JSON.stringify(event)}\n\n`)
            },
          })
          res.write(`event: done\ndata: ${JSON.stringify(result)}\n\n`)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          res.write(`event: error\ndata: ${JSON.stringify({ error: msg })}\n\n`)
        } finally {
          res.end()
        }
        return
      }

      // L2 Change Plans (Out-of-Band Approval Surface)
      if (path === '/v1/plans' && method === 'GET') {
        return sendJson(res, 200, { plans: core.plans.list() })
      }
      const planMatch = /^\/v1\/plans\/([^/]+)(?:\/(approve|reject|rollback))?$/.exec(path)
      if (planMatch) {
        const id = decodeURIComponent(planMatch[1]!)
        const action = planMatch[2]
        if (!action && method === 'GET') {
          const plan = core.plans.get(id)
          return plan ? sendJson(res, 200, { plan }) : sendJson(res, 404, { error: 'Not found' })
        }
        if (action === 'approve' && method === 'POST') {
          return sendJson(res, 200, { plan: await core.plans.approve(id) })
        }
        if (action === 'reject' && method === 'POST') {
          return sendJson(res, 200, { plan: core.plans.reject(id) })
        }
        if (action === 'rollback' && method === 'POST') {
          return sendJson(res, 200, { plan: await core.plans.rollback(id) })
        }
      }

      // L3 Batch Jobs (Out-of-Band Approval & Monitoring)
      if (path === '/v1/jobs' && method === 'GET') {
        return sendJson(res, 200, { jobs: core.jobs.list() })
      }
      const jobMatch = /^\/v1\/jobs\/([^/]+)(?:\/(approve|cancel|retry|dead-letters))?$/.exec(path)
      if (jobMatch) {
        const id = decodeURIComponent(jobMatch[1]!)
        const action = jobMatch[2]
        if (!action && method === 'GET') {
          const job = core.jobs.get(id)
          return job ? sendJson(res, 200, { job }) : sendJson(res, 404, { error: 'Not found' })
        }
        if (action === 'approve' && method === 'POST') {
          return sendJson(res, 200, { job: await core.jobs.approveAndRun(id) })
        }
        if (action === 'retry' && method === 'POST') {
          core.jobs.resetFailedForRetry(id)
          return sendJson(res, 200, { job: await core.jobs.approveAndRun(id) })
        }
        if (action === 'cancel' && method === 'POST') {
          return sendJson(res, 200, { job: core.jobs.cancel(id) })
        }
        if (action === 'dead-letters' && method === 'GET') {
          return sendJson(res, 200, { items: core.jobs.deadLetters(id) })
        }
      }

      // Audit Log & Chain Integrity
      if (path === '/v1/audit' && method === 'GET') {
        return sendJson(res, 200, { entries: core.audit.list(100) })
      }
      if (path === '/v1/audit/verify' && method === 'GET') {
        return sendJson(res, 200, core.audit.verifyChain())
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${path}` })
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen())
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port

  return {
    server,
    url: `http://${host}:${actualPort}`,
    token,
    close: () => new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res()))),
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > 2 * 1024 * 1024) throw new Error('Request body exceeds 2 MiB limit.')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}
