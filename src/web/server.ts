/**
 * Loopback HTTP + SSE Bridge for `sagent web`.
 *
 * Productized local web experience:
 * - Stable per-user loopback secret (~/.sagent/web.secret, chmod 600) + HttpOnly SameSite=Strict
 *   cookie exchange so browser tabs stay connected seamlessly across restarts (Bearer header still supported)
 * - Live AI model verification (`POST /api/test-model`)
 * - Built-in S3-compatible storage profile manager & live SigV4 tester (`/api/storage*`)
 * - Live SSE streaming + interactive Permission Gate approvals
 */
import { timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compactSession, learnSkillFromSession, runAgentTurn } from '../agent/loop.js'
import {
  formatFriendlyError,
  hasConfiguredModel,
  type ProviderName,
  parseModelSpec,
  verifyModelConnection,
} from '../agent/model.js'
import { APP_VERSION, EMBEDDED_UI_HTML } from '../generated/assets.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
  type SafetyMode,
} from '../safety/policy.js'
import {
  createSession,
  deleteSession,
  getOrCreateWebSecret,
  listSessions,
  loadSession,
  probeEnvironment,
  removeStorageProfile,
  type StorageProfile,
  updateUserConfig,
  upsertStorageProfile,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'
import {
  type AuditReport,
  computeHealthScore,
  renderAuditHtml,
  runDemoStorageAudit,
  runStorageAudit,
} from '../storage/audit.js'
import { listSnapshots, rollbackBucketSnapshot } from '../storage/mutate.js'
import { explainPresignedUrl } from '../storage/presigned.js'
import {
  listSafeStorageProfiles,
  resolveStorageProfile,
  STORAGE_PRESETS,
  s3List,
  testStorageProfile,
} from '../storage/s3.js'
import { connectMcpServers } from '../tools/mcp.js'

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

function readBody(req: IncomingMessage, maxBytes = 512_000): Promise<Record<string, unknown>> {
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

function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...(extraHeaders || {}),
  })
  res.end(JSON.stringify(data))
}

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim())
  }
  return undefined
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
  const token = opts.token || getOrCreateWebSecret()
  const tokenBuf = Buffer.from(token)
  const here = dirname(fileURLToPath(import.meta.url))
  const uiPath = join(here, 'ui.html')
  const html = existsSync(uiPath) ? readFileSync(uiPath, 'utf8') : EMBEDDED_UI_HTML

  let currentMode: SafetyMode = opts.mode
  let currentModel = opts.modelSpec
  let lastAuditReport: AuditReport | null = null
  const activeTurns = new Map<string, { ac: AbortController; steerQueue: string[] }>()
  const pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>()

  // Persistent MCP servers shared cleanly across Web UI turns (parity with TUI)
  let activeMcpGate = new PermissionGate('plan', opts.cwd)
  const mcp = await connectMcpServers(opts.cwd, () => activeMcpGate).catch(() => ({
    tools: {},
    names: [],
    close: async () => {},
  }))

  const safeMatch = (candidate: string | undefined): boolean => {
    if (!candidate) return false
    const buf = Buffer.from(candidate.trim())
    return buf.length === tokenBuf.length && timingSafeEqual(buf, tokenBuf)
  }

  const checkAuth = (req: IncomingMessage): boolean => {
    const h = req.headers.authorization || ''
    const m = /^Bearer\s+(.+)$/i.exec(h)
    if (m && safeMatch(m[1])) return true
    const cookieTok = parseCookie(req.headers.cookie, 'sagent_auth')
    return safeMatch(cookieTok)
  }

  const makeCookieHeader = () =>
    `sagent_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`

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

      // Auto-bootstrap HttpOnly cookie when opened via `http://127.0.0.1:7420/?token=...`
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const qTok = url.searchParams.get('token')
        if (qTok && safeMatch(qTok)) {
          res.writeHead(302, {
            location: '/',
            'set-cookie': makeCookieHeader(),
          })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      if (req.method === 'GET' && path === '/api/health') {
        const parsed = parseModelSpec(currentModel)
        sendJson(res, 200, {
          ok: true,
          version: APP_VERSION,
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          configured: hasConfiguredModel(currentModel),
        })
        return
      }

      if (req.method === 'POST' && path === '/api/auth') {
        const body = await readBody(req)
        const provided = typeof body.token === 'string' ? body.token : ''
        if (!safeMatch(provided)) {
          sendJson(res, 401, { error: 'Invalid access token' })
          return
        }
        sendJson(res, 200, { ok: true }, { 'set-cookie': makeCookieHeader() })
        return
      }

      if (!checkAuth(req)) {
        sendJson(res, 401, { error: 'Unauthorized: invalid Bearer token' })
        return
      }

      if (req.method === 'GET' && path === '/api/state') {
        const parsed = parseModelSpec(currentModel)
        sendJson(res, 200, {
          version: APP_VERSION,
          cwd: opts.cwd,
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          configured: hasConfiguredModel(currentModel),
          env: probeEnvironment(opts.cwd),
          storageProfiles: listSafeStorageProfiles(),
          storagePresets: STORAGE_PRESETS,
          skills: listSkillSummaries(opts.cwd),
          sessions: listSessions(30),
          snapshotsCount: listSnapshots(50).length,
          mcpServers: mcp.names,
        })
        return
      }

      if (req.method === 'POST' && path === '/api/test-model') {
        const body = await readBody(req)
        const provider = String(body.provider || 'anthropic') as ProviderName
        if (!['anthropic', 'openai', 'gemini', 'compatible'].includes(provider)) {
          sendJson(res, 400, { error: 'Invalid provider' })
          return
        }
        const check = await verifyModelConnection({
          provider,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        })
        sendJson(res, 200, check)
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
        const provider =
          typeof body.provider === 'string' &&
          ['anthropic', 'openai', 'gemini', 'compatible'].includes(body.provider)
            ? (body.provider as ProviderName)
            : undefined
        const model =
          typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined
        const baseUrl =
          typeof body.baseUrl === 'string' ? body.baseUrl.trim() || undefined : undefined
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : undefined

        if (provider || model || baseUrl !== undefined || apiKey) {
          const fullModel = model
            ? model.includes('/') || !provider
              ? model
              : `${provider}/${model}`
            : undefined
          updateUserConfig({
            ...(provider ? { provider } : {}),
            ...(fullModel ? { model: fullModel } : {}),
            ...(body.baseUrl !== undefined ? { baseUrl } : {}),
            ...(apiKey && provider ? { apiKeys: { [provider]: apiKey } } : {}),
          })
          if (fullModel) currentModel = fullModel
        }

        const parsed = parseModelSpec(currentModel)
        sendJson(res, 200, {
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          configured: hasConfiguredModel(currentModel),
        })
        return
      }

      // Built-in S3-compatible storage profile endpoints (zero secret echo)
      if (req.method === 'GET' && path === '/api/storage') {
        sendJson(res, 200, {
          profiles: listSafeStorageProfiles(),
          presets: STORAGE_PRESETS,
        })
        return
      }

      if (req.method === 'POST' && (path === '/api/storage/test' || path === '/api/storage')) {
        const body = await readBody(req)
        const provider = String(body.provider || 'aws') as StorageProfile['provider']
        const profile: StorageProfile = {
          name: String(body.name || provider).trim() || provider,
          provider,
          region: String(body.region || 'us-east-1').trim() || 'us-east-1',
          endpoint:
            typeof body.endpoint === 'string' ? body.endpoint.trim() || undefined : undefined,
          accessKeyId: String(body.accessKeyId || '').trim(),
          secretAccessKey: String(body.secretAccessKey || '').trim(),
          defaultBucket:
            typeof body.defaultBucket === 'string'
              ? body.defaultBucket.trim() || undefined
              : undefined,
          forcePathStyle:
            typeof body.forcePathStyle === 'boolean' ? body.forcePathStyle : undefined,
        }
        if (!profile.accessKeyId || !profile.secretAccessKey) {
          sendJson(res, 400, { error: 'accessKeyId and secretAccessKey are required' })
          return
        }
        if (path === '/api/storage/test') {
          sendJson(res, 200, await testStorageProfile(profile))
          return
        }
        upsertStorageProfile(profile, true)
        sendJson(res, 200, { ok: true, profiles: listSafeStorageProfiles() })
        return
      }

      if (req.method === 'GET' && path === '/api/storage/buckets') {
        const profileName = url.searchParams.get('profile') || undefined
        try {
          const prof = resolveStorageProfile(profileName)
          if (prof.defaultBucket) {
            sendJson(res, 200, {
              ok: true,
              profile: prof.name,
              provider: prof.provider,
              buckets: [prof.defaultBucket],
            })
            return
          }
          const listed = await s3List(prof)
          const buckets = ('buckets' in listed && listed.buckets ? listed.buckets : [])
            .map((b) => b.name)
            .filter(Boolean)
            .slice(0, 40)
          sendJson(res, 200, { ok: true, profile: prof.name, provider: prof.provider, buckets })
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            buckets: [],
            error: formatFriendlyError(err),
          })
        }
        return
      }

      const storageDelMatch = /^\/api\/storage\/([^/]+)$/.exec(path)
      if (req.method === 'DELETE' && storageDelMatch) {
        const name = decodeURIComponent(storageDelMatch[1]!)
        sendJson(res, 200, {
          deleted: removeStorageProfile(name),
          profiles: listSafeStorageProfiles(),
        })
        return
      }

      if (req.method === 'POST' && path === '/api/audit') {
        const body = await readBody(req)
        const report =
          body.demo === true
            ? runDemoStorageAudit()
            : await runStorageAudit({
                profileName:
                  typeof body.profile === 'string' && body.profile ? body.profile : undefined,
                bucket: typeof body.bucket === 'string' && body.bucket ? body.bucket : undefined,
                maxObjects: typeof body.maxObjects === 'number' ? body.maxObjects : 2000,
              })
        lastAuditReport = report
        sendJson(res, 200, { ...report, healthScore: computeHealthScore(report) })
        return
      }

      if (req.method === 'GET' && path === '/api/audit/report.html') {
        if (!lastAuditReport) {
          sendJson(res, 404, { error: 'No audit report generated yet. Run an audit first.' })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': `attachment; filename="sagent-audit-${lastAuditReport.profile}.html"`,
        })
        res.end(renderAuditHtml(lastAuditReport))
        return
      }

      if (req.method === 'POST' && path === '/api/explain-url') {
        const body = await readBody(req)
        const rawUrl = String(body.url || '').trim()
        if (!rawUrl) return sendJson(res, 400, { error: 'url is required' })
        sendJson(res, 200, explainPresignedUrl(rawUrl))
        return
      }

      if (req.method === 'GET' && path === '/api/snapshots') {
        sendJson(res, 200, { snapshots: listSnapshots(25) })
        return
      }

      const rbMatch = /^\/api\/snapshots\/([^/]+)\/rollback$/.exec(path)
      if (req.method === 'POST' && rbMatch) {
        const sid = decodeURIComponent(rbMatch[1]!)
        sendJson(res, 200, await rollbackBucketSnapshot(sid))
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

        const turnPrompter = (permReq: ApprovalRequest) =>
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
          })
        activeMcpGate = new PermissionGate(currentMode, opts.cwd, turnPrompter)

        try {
          await runAgentTurn({
            session,
            prompt,
            cwd: opts.cwd,
            mode: currentMode,
            modelSpec: currentModel,
            signal: ac.signal,
            steerQueue,
            extraTools: mcp.tools,
            prompter: turnPrompter,
            onEvent: (ev) => emitSse(ev as Record<string, unknown>),
          })
        } catch (err) {
          emitSse({ type: 'error', message: formatFriendlyError(err) })
        } finally {
          activeMcpGate = new PermissionGate('plan', opts.cwd)
          activeTurns.delete(sid)
          if (!res.writableEnded) res.end()
        }
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      sendJson(res, 500, { error: formatFriendlyError(err) })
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
    close: async () => {
      for (const { ac } of activeTurns.values()) ac.abort('shutdown')
      for (const [id, fn] of pendingApprovals) {
        pendingApprovals.delete(id)
        fn('deny')
      }
      await mcp.close().catch(() => {})
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
