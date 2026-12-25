/**
 * Local Headless HTTP + SSE RPC Server.
 *
 * Binds strictly to 127.0.0.1 with bearer-token auth so thin clients
 * (Web Workbench, CLI remote mode, or a future Native Shell / NSH app)
 * can drive StorageAgentCore cleanly over a stable JSON/SSE contract.
 * Optionally serves static Web Workbench assets from `staticDir`.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import type { StorageAgentCore } from '../core.js'
import {
  type AccessRequestContext,
  type AccessStateSnapshot,
  evaluateAccess,
} from '../diagnose/access-graph.js'
import { type LifecycleSimulationInput, simulateLifecycle } from '../diagnose/cost-sim.js'
import { renderFleetPostureMarkdown, runFleetPostureAudit } from '../diagnose/fleet-audit.js'
import { analyzeAccessLogAttribution } from '../diagnose/log-attribution.js'
import { diagnosePresignedUrl, runNetProbe } from '../diagnose/net-probe.js'
import { createLlmClient, type LlmModelConfig } from '../kernel/providers.js'
import type { AccountInput } from '../types.js'
import type { CreateChannelInput, CreateWatchInput } from '../watch/daemon.js'

export interface RpcServerOptions {
  port?: number
  host?: string
  token?: string
  defaultModel?: () => LlmModelConfig | null
  /** Optional directory holding built static Web Workbench files (`packages/web/dist`). */
  staticDir?: string
  /** Start the background WatchDaemon loop while the server is running. */
  enableWatchLoop?: boolean
}

export interface RunningRpcServer {
  server: Server
  url: string
  token: string
  close(): Promise<void>
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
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
    return provided.length === tokenBuf.length && timingSafeEqual(provided, tokenBuf)
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`)
      const path = url.pathname
      const method = req.method ?? 'GET'

      // Local-only CORS for Vite dev server
      const origin = req.headers.origin
      if (origin && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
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
        return sendJson(res, 200, {
          ok: true,
          version: '2.0.0-alpha.2',
          hasModel: Boolean(options.defaultModel?.()),
        })
      }

      // Serve static Web Workbench files for non-/v1 routes when configured
      if (!path.startsWith('/v1/')) {
        if (staticRoot && existsSync(staticRoot)) {
          return serveStatic(staticRoot, path, res)
        }
        return sendJson(res, 404, { error: `Route not found: ${method} ${path}` })
      }

      if (!checkAuth(req)) {
        return sendJson(res, 401, { error: 'Unauthorized: missing or invalid Bearer token.' })
      }

      // Accounts & Capability Probing
      if (path === '/v1/accounts' && method === 'GET') {
        return sendJson(res, 200, { accounts: core.accounts.list() })
      }
      if (path === '/v1/accounts' && method === 'POST') {
        const body = (await readJson(req)) as AccountInput
        return sendJson(res, 201, { account: core.accounts.save(body) })
      }
      const probeAcctMatch = /^\/v1\/accounts\/([^/]+)\/probe$/.exec(path)
      if (probeAcctMatch && method === 'POST') {
        const id = decodeURIComponent(probeAcctMatch[1]!)
        const caps = await core.broker.probeCapabilities(id)
        return sendJson(res, 200, { capabilities: caps })
      }
      const acctMatch = /^\/v1\/accounts\/([^/]+)$/.exec(path)
      if (acctMatch && method === 'DELETE') {
        core.accounts.remove(decodeURIComponent(acctMatch[1]!))
        return sendJson(res, 200, { deleted: true })
      }

      // Direct DuckDB SQL Lab endpoint
      if (path === '/v1/sql' && method === 'POST') {
        const body = (await readJson(req)) as {
          sql: string
          mode?: 'sql' | 'bucket_listing'
          accountId?: string
          bucket?: string
          prefix?: string
          maxRows?: number
        }
        const resSql =
          body.mode === 'bucket_listing' && body.bucket
            ? await core.duckdb.queryObjectsListing({
                objects: (
                  await core.broker.listObjectsParallel({
                    accountId: body.accountId,
                    bucket: body.bucket,
                    prefix: body.prefix,
                    sessionId: 'web-sql',
                  })
                ).objects,
                sql: body.sql,
                sessionId: 'web-sql',
                maxRows: body.maxRows,
              })
            : await core.duckdb.query({
                sql: body.sql,
                accountId: body.accountId,
                sessionId: 'web-sql',
                maxRows: body.maxRows,
              })
        return sendJson(res, 200, resSql)
      }

      // Direct Truth Engines / Diagnostics endpoint
      if (path === '/v1/diagnose' && method === 'POST') {
        const body = (await readJson(req)) as {
          kind: 'access_graph' | 'cost_sim' | 'net_probe' | 'presigned_url' | 'log_attribution'
          request?: AccessRequestContext
          state?: AccessStateSnapshot
          simulation?: LifecycleSimulationInput
          url?: string
          method?: 'HEAD' | 'GET' | 'OPTIONS'
          headers?: Record<string, string>
          accountId?: string
          logPath?: string
        }
        if (body.kind === 'access_graph') {
          return sendJson(res, 200, evaluateAccess(body.request!, body.state!))
        }
        if (body.kind === 'cost_sim') {
          return sendJson(res, 200, simulateLifecycle(body.simulation!))
        }
        if (body.kind === 'presigned_url') {
          return sendJson(res, 200, diagnosePresignedUrl(body.url ?? ''))
        }
        if (body.kind === 'log_attribution') {
          return sendJson(
            res,
            200,
            await analyzeAccessLogAttribution({
              duckdb: core.duckdb,
              filePathOrGlob: body.logPath ?? '',
              accountId: body.accountId,
              sessionId: 'rpc-logs',
            }),
          )
        }
        if (body.kind === 'net_probe') {
          let allowedPrivateHost: string | undefined
          if (body.accountId) {
            try {
              const acct = core.accounts.resolve(body.accountId)
              if (acct.endpoint) allowedPrivateHost = new URL(acct.endpoint).hostname
            } catch {
              // ignore
            }
          }
          return sendJson(
            res,
            200,
            await runNetProbe({
              url: body.url ?? '',
              method: body.method ?? 'HEAD',
              headers: body.headers,
              allowedPrivateHost,
            }),
          )
        }
        return sendJson(res, 400, { error: `Unknown diagnose kind "${String(body.kind)}".` })
      }

      // Playbooks & Workspace inspection
      if (path === '/v1/playbooks' && method === 'GET') {
        return sendJson(res, 200, {
          playbooks: core.playbooks
            .list()
            .map((p) => ({ name: p.name, description: p.description })),
        })
      }
      if (path === '/v1/workspace' && method === 'GET') {
        return sendJson(res, 200, { entries: core.artifacts.list('', 4) })
      }

      // Sessions & SSE Agent Turns
      if (path === '/v1/sessions' && method === 'GET') {
        return sendJson(res, 200, { sessions: core.kernel.listSessions() })
      }
      if (path === '/v1/sessions' && method === 'POST') {
        const body = (await readJson(req)) as { title?: string }
        return sendJson(res, 201, { session: core.kernel.createSession(body.title) })
      }
      const sessionDelMatch = /^\/v1\/sessions\/([^/]+)$/.exec(path)
      if (sessionDelMatch && method === 'DELETE') {
        core.kernel.deleteSession(decodeURIComponent(sessionDelMatch[1]!))
        return sendJson(res, 200, { deleted: true })
      }
      const msgMatch = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(path)
      if (msgMatch && method === 'GET') {
        const sessionId = decodeURIComponent(msgMatch[1]!)
        return sendJson(res, 200, { messages: core.kernel.getMessages(sessionId) })
      }
      const turnMatch = /^\/v1\/sessions\/([^/]+)\/turns$/.exec(path)
      if (turnMatch && method === 'POST') {
        const sessionId = decodeURIComponent(turnMatch[1]!)
        const body = (await readJson(req)) as { prompt: string; model?: LlmModelConfig }
        const modelCfg = body.model ?? options.defaultModel?.()
        if (!modelCfg) {
          return sendJson(res, 400, {
            error:
              'No LLM model configured. Pass `model` in body or set SAGENT_PROVIDER + API key.',
          })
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

      // L2 Change Plans (Out-of-Band Approval Surface + IaC Patch Export)
      if (path === '/v1/plans' && method === 'GET') {
        return sendJson(res, 200, { plans: core.plans.list() })
      }
      const planMatch = /^\/v1\/plans\/([^/]+)(?:\/(approve|reject|rollback|iac))?$/.exec(path)
      if (planMatch) {
        const id = decodeURIComponent(planMatch[1]!)
        const action = planMatch[2]
        if (!action && method === 'GET') {
          const plan = core.plans.get(id)
          return plan ? sendJson(res, 200, { plan }) : sendJson(res, 404, { error: 'Not found' })
        }
        if (action === 'iac' && method === 'GET') {
          const format =
            url.searchParams.get('format') === 'cloudformation' ? 'cloudformation' : 'terraform'
          return sendJson(res, 200, await core.plans.exportIac(id, format))
        }
        if (action === 'approve' && method === 'POST') {
          const body = (await readJson(req)) as { approver?: string }
          return sendJson(res, 200, { plan: await core.plans.approve(id, body.approver) })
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

      // Watch Daemon & Alert Inbox
      if (path === '/v1/watches' && method === 'GET') {
        return sendJson(res, 200, { watches: core.watches.list() })
      }
      if (path === '/v1/watches' && method === 'POST') {
        const body = (await readJson(req)) as CreateWatchInput
        return sendJson(res, 201, { watch: core.watches.create(body) })
      }
      const watchRunMatch = /^\/v1\/watches\/([^/]+)\/run$/.exec(path)
      if (watchRunMatch && method === 'POST') {
        const id = decodeURIComponent(watchRunMatch[1]!)
        return sendJson(res, 200, { report: await core.watches.runOnce(id) })
      }
      const watchToggleMatch = /^\/v1\/watches\/([^/]+)\/toggle$/.exec(path)
      if (watchToggleMatch && method === 'POST') {
        const id = decodeURIComponent(watchToggleMatch[1]!)
        const body = (await readJson(req)) as { enabled?: boolean }
        return sendJson(res, 200, { watch: core.watches.setEnabled(id, Boolean(body.enabled)) })
      }
      const watchDelMatch = /^\/v1\/watches\/([^/]+)$/.exec(path)
      if (watchDelMatch && method === 'DELETE') {
        core.watches.remove(decodeURIComponent(watchDelMatch[1]!))
        return sendJson(res, 200, { deleted: true })
      }

      if (path === '/v1/alerts' && method === 'GET') {
        const unreadOnly = url.searchParams.get('unread') === '1'
        return sendJson(res, 200, { alerts: core.watches.listAlerts(unreadOnly) })
      }
      if (path === '/v1/alerts/ack-all' && method === 'POST') {
        core.watches.acknowledgeAll()
        return sendJson(res, 200, { acknowledged: true })
      }
      const alertAckMatch = /^\/v1\/alerts\/([^/]+)\/ack$/.exec(path)
      if (alertAckMatch && method === 'POST') {
        core.watches.acknowledgeAlert(decodeURIComponent(alertAckMatch[1]!))
        return sendJson(res, 200, { acknowledged: true })
      }

      // Notification Channels (Webhook / Slack / Discord)
      if (path === '/v1/watch-channels' && method === 'GET') {
        return sendJson(res, 200, { channels: core.watches.listChannels() })
      }
      if (path === '/v1/watch-channels' && method === 'POST') {
        const body = (await readJson(req)) as CreateChannelInput
        return sendJson(res, 201, { channel: core.watches.addChannel(body) })
      }
      const chTestMatch = /^\/v1\/watch-channels\/([^/]+)\/test$/.exec(path)
      if (chTestMatch && method === 'POST') {
        const id = decodeURIComponent(chTestMatch[1]!)
        return sendJson(res, 200, { delivery: await core.watches.testChannel(id) })
      }
      const chDelMatch = /^\/v1\/watch-channels\/([^/]+)$/.exec(path)
      if (chDelMatch && method === 'DELETE') {
        core.watches.removeChannel(decodeURIComponent(chDelMatch[1]!))
        return sendJson(res, 200, { deleted: true })
      }

      // Multi-Account Cross-Cloud Fleet Posture Audit
      if (path === '/v1/fleet/audit' && method === 'POST') {
        const body = (await readJson(req)) as {
          accountIds?: string[]
          staleMultipartDays?: number
          saveMarkdown?: boolean
        }
        const report = await runFleetPostureAudit({
          broker: core.broker,
          nativeAdmin: core.nativeAdmin,
          accountIds: body.accountIds,
          staleMultipartDays: body.staleMultipartDays,
          sessionId: 'rpc-fleet',
        })
        const markdown = renderFleetPostureMarkdown(report)
        let savedPath: string | undefined
        if (body.saveMarkdown) {
          const ts = report.generatedAt.replaceAll(':', '-').slice(0, 19)
          savedPath = `reports/fleet-posture-${ts}.md`
          core.artifacts.write(savedPath, markdown)
        }
        return sendJson(res, 200, { report, markdown, ...(savedPath ? { savedPath } : {}) })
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
      return new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())))
    },
  }
}

function serveStatic(root: string, reqPath: string, res: ServerResponse): void {
  const clean = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '')
  let target = resolve(root, clean)
  if (target !== root && !target.startsWith(root + sep)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  if (!existsSync(target) || statSync(target).isDirectory()) {
    target = resolve(root, 'index.html')
  }
  if (!existsSync(target)) {
    res.writeHead(404)
    res.end('Not Found')
    return
  }
  const ext = extname(target)
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' })
  res.end(readFileSync(target))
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
