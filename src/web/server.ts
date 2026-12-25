/**
 * Ultra-Thin Loopback HTTP + SSE Bridge for `sagent web` (~180 LOC).
 *
 * Zero bundler, zero SQLite, zero Vault: serves `ui.html` directly and streams
 * the exact same `AgentEvent` + interactive `PermissionGate` approvals over SSE.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compactSession, learnSkillFromSession, runAgentTurn } from '../agent/loop.js'
import { parseModelSpec } from '../agent/model.js'
import type { ApprovalDecision, ApprovalRequest, SafetyMode } from '../safety/policy.js'
import {
  createSession,
  deleteSession,
  listSessions,
  loadSession,
  probeEnvironment,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'

export interface WebServerHandle {
  url: string
  token: string
  close: () => Promise<void>
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return true
  const raw = hostHeader.trim().toLowerCase()
  const allowed = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    '127.0.0.1',
    'localhost',
    '[::1]',
  ])
  return allowed.has(raw)
}

function readBody(req: IncomingMessage, maxBytes = 256_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        req.resume()
        reject(new Error('Payload too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>)
      } catch {
        reject(new Error('Invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

export async function startWebServer(opts: {
  cwd: string
  mode: SafetyMode
  modelSpec?: string
  host?: string
  port?: number
  token?: string
}): Promise<WebServerHandle> {
  const host = opts.host || '127.0.0.1'
  const token = opts.token || randomBytes(24).toString('hex')
  const tokenBuf = Buffer.from(token)
  const here = dirname(fileURLToPath(import.meta.url))
  const html = readFileSync(join(here, 'ui.html'), 'utf8')

  let currentMode: SafetyMode = opts.mode
  let currentModel = opts.modelSpec
  const activeTurns = new Map<string, { ac: AbortController; steerQueue: string[] }>()
  const pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>()

  const checkAuth = (req: IncomingMessage): boolean => {
    const h = req.headers.authorization || ''
    const m = /^Bearer\s+(.+)$/i.exec(h)
    if (!m) return false
    const provided = Buffer.from(m[1]!.trim())
    return provided.length === tokenBuf.length && timingSafeEqual(provided, tokenBuf)
  }

  let actualPort = opts.port ?? 7420

  const server = createServer(async (req, res) => {
    try {
      if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
        if (!isAllowedHost(req.headers.host, actualPort)) {
          sendJson(res, 403, { error: 'Forbidden Host header' })
          return
        }
      }

      const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`)
      const path = url.pathname

      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      if (req.method === 'GET' && path === '/api/health') {
        const parsed = parseModelSpec(currentModel)
        sendJson(res, 200, {
          ok: true,
          version: '53.0.0',
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
        })
        return
      }

      if (!checkAuth(req)) {
        sendJson(res, 401, { error: 'Unauthorized: invalid Bearer token' })
        return
      }

      if (req.method === 'GET' && path === '/api/state') {
        const parsed = parseModelSpec(currentModel)
        sendJson(res, 200, {
          cwd: opts.cwd,
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          env: probeEnvironment(opts.cwd),
          skills: listSkillSummaries(opts.cwd),
          sessions: listSessions(30),
        })
        return
      }

      if (req.method === 'POST' && path === '/api/config') {
        const body = await readBody(req)
        if (
          typeof body.mode === 'string' &&
          ['default', 'plan', 'auto-edit', 'yolo'].includes(body.mode)
        ) {
          currentMode = body.mode as SafetyMode
        }
        if (typeof body.model === 'string' && body.model.trim()) {
          currentModel = body.model.trim()
        }
        sendJson(res, 200, { mode: currentMode, model: currentModel })
        return
      }

      if (req.method === 'POST' && path === '/api/sessions') {
        const body = await readBody(req)
        const s = createSession(opts.cwd, String(body.title || 'New Session'), currentModel)
        sendJson(res, 201, { session: s.meta })
        return
      }

      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(path)
      if (sessMatch) {
        const sid = decodeURIComponent(sessMatch[1]!)
        if (req.method === 'GET') {
          const s = loadSession(sid)
          if (!s) return sendJson(res, 404, { error: 'Session not found' })
          sendJson(res, 200, { session: s.meta, messages: s.messages })
          return
        }
        if (req.method === 'DELETE') {
          sendJson(res, 200, { deleted: deleteSession(sid) })
          return
        }
      }

      const approveMatch = /^\/api\/approve\/([^/]+)$/.exec(path)
      if (req.method === 'POST' && approveMatch) {
        const aid = decodeURIComponent(approveMatch[1]!)
        const resolver = pendingApprovals.get(aid)
        if (!resolver) return sendJson(res, 404, { error: 'Approval request not found or expired' })
        const body = await readBody(req)
        const dec = String(body.decision || 'deny') as ApprovalDecision
        pendingApprovals.delete(aid)
        resolver(['allow-once', 'allow-session', 'deny'].includes(dec) ? dec : 'deny')
        sendJson(res, 200, { ok: true, decision: dec })
        return
      }

      const actionMatch = /^\/api\/sessions\/([^/]+)\/(turn|abort|steer|compact|learn)$/.exec(path)
      if (req.method === 'POST' && actionMatch) {
        const sid = decodeURIComponent(actionMatch[1]!)
        const action = actionMatch[2]!
        const body = await readBody(req)

        if (action === 'abort') {
          const active = activeTurns.get(sid)
          active?.ac.abort('user-stop')
          sendJson(res, 200, { aborted: Boolean(active) })
          return
        }
        if (action === 'steer') {
          const active = activeTurns.get(sid)
          const note = String(body.note || '').trim()
          if (active && note) active.steerQueue.push(note)
          sendJson(res, 200, { queued: Boolean(active && note) })
          return
        }

        const session = loadSession(sid)
        if (!session) return sendJson(res, 404, { error: 'Session not found' })

        if (action === 'compact') {
          sendJson(res, 200, await compactSession(session, currentModel))
          return
        }
        if (action === 'learn') {
          const name =
            typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined
          sendJson(res, 200, { skill: await learnSkillFromSession(session, name, currentModel) })
          return
        }

        // SSE Turn Stream
        if (activeTurns.has(sid)) {
          sendJson(res, 409, { error: 'A turn is already active on this session.' })
          return
        }
        const prompt = String(body.prompt || '').trim()
        if (!prompt) return sendJson(res, 400, { error: 'prompt is required' })

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        const emitSse = (payload: Record<string, unknown>) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`)
        }

        const ac = new AbortController()
        const steerQueue: string[] = []
        activeTurns.set(sid, { ac, steerQueue })
        req.on('close', () => ac.abort('client-disconnected'))

        try {
          await runAgentTurn({
            session,
            prompt,
            cwd: opts.cwd,
            mode: currentMode,
            modelSpec: currentModel,
            signal: ac.signal,
            steerQueue,
            prompter: (permReq: ApprovalRequest) =>
              new Promise<ApprovalDecision>((resolve) => {
                pendingApprovals.set(permReq.id, resolve)
                emitSse({ type: 'approval_request', request: permReq })
                ac.signal.addEventListener(
                  'abort',
                  () => {
                    if (pendingApprovals.delete(permReq.id)) resolve('deny')
                  },
                  { once: true },
                )
              }),
            onEvent: (ev) => emitSse(ev as Record<string, unknown>),
          })
        } catch (err) {
          emitSse({ type: 'error', message: err instanceof Error ? err.message : String(err) })
        } finally {
          activeTurns.delete(sid)
          if (!res.writableEnded) res.end()
        }
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 7420, host, () => resolve())
  })
  const addr = server.address() as { port: number }
  actualPort = addr.port
  const urlHost = host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '127.0.0.1' : host

  return {
    url: `http://${urlHost}:${actualPort}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        for (const { ac } of activeTurns.values()) ac.abort('shutdown')
        for (const [id, fn] of pendingApprovals) {
          pendingApprovals.delete(id)
          fn('deny')
        }
        server.close(() => resolve())
      }),
  }
}
