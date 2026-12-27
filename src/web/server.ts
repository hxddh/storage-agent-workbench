/**
 * Storage Agent Workbench Server (`src/web/server.ts`).
 *
 * Serves the Vite-built React 19 + Tailwind v4 Workbench UI (`EMBEDDED_WEB_ASSETS` or `dist-web/`)
 * and exposes the complete Multi-Cloud Object Storage + Analytics + Lakehouse + Transfer + Ops
 * + Context-Aware AI Copilot REST & SSE API.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAgentTurn } from '../agent/loop.js'
import {
  formatFriendlyError,
  hasConfiguredModel,
  type ProviderName,
  parseModelSpec,
  verifyModelConnection,
  WORKBENCH_MODEL_PRESETS,
} from '../agent/model.js'
import {
  clearDriverCache,
  createDriverFromProfile,
  discoverAmbientConnections,
  getDriver,
  importDiscoveredConnection,
  PROVIDER_CATALOG,
} from '../drivers/registry.js'
import type { CorsRule, PublicAccessBlockConfig, RefererConfig } from '../drivers/types.js'
import { analyzeBucketSpace } from '../engine/analytics.js'
import { inspectCloudLakehouseTables } from '../engine/lakehouse.js'
import {
  applySafeFix,
  listOpsSnapshots,
  previewSafeFix,
  probeCors,
  restoreDeletedObjects,
  rollbackSafeFix,
  runDriverAudit,
  type SafeFixActionId,
  scanDeletedObjects,
} from '../engine/ops.js'
import { previewObject } from '../engine/preview.js'
import { queryCloudObjectSql } from '../engine/sql.js'
import { type TransferJob, transferManager } from '../engine/transfers.js'
import { APP_VERSION, EMBEDDED_WEB_ASSETS } from '../generated/assets.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
  type SafetyMode,
} from '../safety/policy.js'
import { registerRuntimeSecret } from '../safety/redact.js'
import {
  createSession,
  deleteSession,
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
} from '../storage/audit.js'
import { listSnapshots, rollbackBucketSnapshot } from '../storage/mutate.js'
import { explainPresignedUrl } from '../storage/presigned.js'
import { listSafeStorageProfiles } from '../storage/s3.js'
import { type ConnectedMcp, connectMcpServers } from '../tools/mcp.js'

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
}

function safeInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === null || raw === undefined) return fallback
  if (typeof raw === 'string' && raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function resolveDiskWebAsset(pathname: string): { contentType: string; buf: Buffer } | null {
  try {
    const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
    const distWeb = resolve(join(root, 'dist-web'))
    if (!existsSync(distWeb)) return null
    const rel = pathname === '/' ? '/index.html' : pathname
    const safe = resolve(distWeb, `.${rel}`)
    if (safe !== distWeb && !safe.startsWith(`${distWeb}${sep}`)) return null
    if (!existsSync(safe) || !statSync(safe).isFile()) return null
    const buf = readFileSync(safe)
    const ct = MIME_BY_EXT[extname(safe).toLowerCase()] || 'application/octet-stream'
    return { contentType: ct, buf }
  } catch {
    return null
  }
}

function serveWebAsset(pathname: string, res: ServerResponse): boolean {
  const key = pathname === '/' ? '/index.html' : pathname
  const disk = resolveDiskWebAsset(key)
  if (disk) {
    res.writeHead(200, {
      'content-type': disk.contentType,
      'cache-control': key.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    })
    res.end(disk.buf)
    return true
  }
  const emb = EMBEDDED_WEB_ASSETS[key]
  if (emb) {
    const body = emb.encoding === 'base64' ? Buffer.from(emb.data, 'base64') : emb.data
    res.writeHead(200, {
      'content-type': emb.contentType,
      'cache-control': key.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    })
    res.end(body)
    return true
  }
  return false
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
): Promise<Record<string, any>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += b.length
    if (total > maxBytes) throw new Error('Request body too large')
    chunks.push(b)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw) as Record<string, any>
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0)
  const a = parse(candidate)
  const b = parse(current)
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av > bv
  }
  return false
}

interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  releaseUrl: string | null
}

const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000
let updateCheckCache: { expiresAt: number; data: UpdateCheckResult } | null = null

async function checkLatestRelease(): Promise<UpdateCheckResult> {
  const fallback: UpdateCheckResult = {
    currentVersion: APP_VERSION,
    latestVersion: APP_VERSION,
    updateAvailable: false,
    releaseUrl: null,
  }
  if (process.env.SAGENT_NO_UPDATE_CHECK === '1') return fallback
  const now = Date.now()
  if (updateCheckCache && updateCheckCache.expiresAt > now) {
    return updateCheckCache.data
  }
  try {
    const res = await fetch(
      'https://api.github.com/repos/hxddh/storage-agent-workbench/releases/latest',
      {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': `storage-agent/${APP_VERSION}`,
        },
        signal: AbortSignal.timeout(4500),
      },
    )
    if (!res.ok) return fallback
    const json = (await res.json()) as { tag_name?: string; html_url?: string }
    const latest = String(json.tag_name || '')
      .trim()
      .replace(/^v/i, '')
    if (!/^\d+\.\d+\.\d+$/.test(latest)) return fallback
    const data: UpdateCheckResult = {
      currentVersion: APP_VERSION,
      latestVersion: latest,
      updateAvailable: isNewerSemver(latest, APP_VERSION),
      releaseUrl:
        typeof json.html_url === 'string' && json.html_url.startsWith('https://')
          ? json.html_url
          : `https://github.com/hxddh/storage-agent-workbench/releases/tag/v${latest}`,
    }
    updateCheckCache = { expiresAt: now + UPDATE_CHECK_TTL_MS, data }
    return data
  } catch {
    return fallback
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders || {}),
  })
  res.end(JSON.stringify(data))
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim()
    const rawVal = part.slice(eq + 1).trim()
    try {
      out[k] = decodeURIComponent(rawVal)
    } catch {
      out[k] = rawVal
    }
  }
  return out
}

export interface WebServerOptions {
  cwd: string
  mode: SafetyMode
  modelSpec?: string
  host?: string
  port?: number
  token?: string
}

export async function startWebServer(opts: WebServerOptions): Promise<{
  url: string
  token: string
  close: () => Promise<void>
}> {
  const host = opts.host ?? '127.0.0.1'
  const token = opts.token || randomBytes(24).toString('hex')
  registerRuntimeSecret(token)
  const tokenBuf = Buffer.from(token)
  const cookieName = 'sagent_auth'
  let actualPort = opts.port ?? 7420

  const safeMatch = (candidate: string): boolean => {
    const candBuf = Buffer.from(candidate)
    return candBuf.length === tokenBuf.length && timingSafeEqual(candBuf, tokenBuf)
  }

  const checkOrigin = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin
    if (!origin) return true
    try {
      const u = new URL(origin)
      if (u.protocol === 'tauri:') return true
      const reqHost = (req.headers.host || '').toLowerCase()
      if ((host === '0.0.0.0' || host === '::') && reqHost && u.host.toLowerCase() === reqHost) {
        return true
      }
      const allowedHost =
        u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === host
      return (
        allowedHost && (u.port === String(actualPort) || u.port === '5173' || u.port === '1420')
      )
    } catch {
      return false
    }
  }

  const checkAuth = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization || ''
    if (auth.startsWith('Bearer ') && safeMatch(auth.slice(7).trim())) return true
    const cookieTok = parseCookies(req.headers.cookie)[cookieName]
    if (cookieTok && safeMatch(cookieTok)) {
      if (req.method !== 'GET' && req.method !== 'HEAD' && !checkOrigin(req)) return false
      return true
    }
    return false
  }

  const makeCookieHeader = () =>
    `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`

  let currentMode: SafetyMode = opts.mode
  let currentModel: string | undefined = opts.modelSpec
  let lastAuditReport: AuditReport | null = null

  const pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>()
  const activeTurns = new Map<string, { ac: AbortController; steerQueue: string[] }>()
  const sseClosers = new Set<() => void>()
  const turnGateStore = new AsyncLocalStorage<PermissionGate>()
  let mcp: ConnectedMcp = { tools: {}, names: [], close: async () => {} }
  let resolveMcpReady!: () => void
  const mcpReady = new Promise<void>((resolve) => {
    resolveMcpReady = resolve
  })

  const buildConnectionsList = () => {
    const saved = listSafeStorageProfiles().map((p) => ({
      id: p.name,
      name: p.name,
      provider: p.provider,
      region: p.region,
      endpoint: p.endpoint,
      defaultBucket: p.defaultBucket,
      isDefault: p.isDefault,
      builtIn: false,
    }))
    return [
      ...saved,
      {
        id: 'sandbox',
        name: 'Sandbox (Demo)',
        provider: 'sandbox',
        region: 'us-east-1',
        endpoint: 'sandbox://local',
        defaultBucket: undefined,
        isDefault: saved.length === 0,
        builtIn: true,
      },
    ]
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
      const path = url.pathname

      // Auto-authenticate browser on `/?token=...` (and preserve native desktop shell hint)
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const qTok = url.searchParams.get('token')
        if (qTok && safeMatch(qTok)) {
          const cookies = [makeCookieHeader()]
          const desk = url.searchParams.get('desktop')
          if (desk && ['macos', 'windows', 'linux'].includes(desk)) {
            cookies.push(`sagent_desktop=${desk}; SameSite=Strict; Path=/`)
          }
          res.writeHead(302, { location: '/', 'set-cookie': cookies })
          res.end()
          return
        }
        if (serveWebAsset('/index.html', res)) return
      }

      // Serve static built React/Vite assets (JS/CSS/SVG/favicon)
      if (req.method === 'GET' && !path.startsWith('/api/')) {
        if (serveWebAsset(path, res)) return
        // SPA fallback
        if (serveWebAsset('/index.html', res)) return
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
        const body = await readJsonBody(req)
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

      // ── Workbench State & Discovery ───────────────────────────────────────────────────────
      if (req.method === 'GET' && path === '/api/state') {
        await mcpReady
        const parsed = parseModelSpec(currentModel)
        sendJson(res, 200, {
          version: APP_VERSION,
          cwd: opts.cwd,
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          configured: hasConfiguredModel(currentModel),
          connections: buildConnectionsList(),
          providerCatalog: PROVIDER_CATALOG,
          modelPresets: WORKBENCH_MODEL_PRESETS,
          env: probeEnvironment(opts.cwd),
          skills: listSkillSummaries(opts.cwd),
          sessions: listSessions(30),
          snapshotsCount: listOpsSnapshots(50).length + listSnapshots(50).length,
          transfers: transferManager.listJobs(30),
          mcpServers: mcp.names,
        })
        return
      }

      if (req.method === 'GET' && path === '/api/update-check') {
        sendJson(res, 200, await checkLatestRelease())
        return
      }

      if (req.method === 'GET' && path === '/api/connections/discover') {
        const discovered = discoverAmbientConnections().map((d) => ({
          source: d.source,
          suggestedName: d.suggestedName,
          provider: d.provider,
          region: d.region,
          endpoint: d.endpoint,
          detail: d.detail,
        }))
        sendJson(res, 200, { discovered })
        return
      }

      if (req.method === 'POST' && path === '/api/connections/import') {
        const body = await readJsonBody(req)
        const targetName = String(body.suggestedName || '')
        const all = discoverAmbientConnections()
        const match = all.find((d) => d.suggestedName === targetName)
        if (!match) {
          sendJson(res, 404, { error: `Discovered connection "${targetName}" not found.` })
          return
        }
        importDiscoveredConnection(match)
        sendJson(res, 200, { ok: true, connections: buildConnectionsList() })
        return
      }

      if (
        req.method === 'POST' &&
        (path === '/api/connections/test' ||
          path === '/api/connections' ||
          path === '/api/storage/test' ||
          path === '/api/storage')
      ) {
        const body = await readJsonBody(req)
        const provider = String(body.provider || 'aws') as StorageProfile['provider']
        const rawName = String(body.name || `${provider}-default`).trim()
        let safeName = rawName
          .replace(/[^a-zA-Z0-9._-]/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '')
        if (!safeName || safeName !== rawName.replace(/\s+/g, '-')) {
          const suffix = createHash('sha256').update(rawName).digest('hex').slice(0, 6)
          safeName = safeName ? `${safeName}-${suffix}` : `${provider}-${suffix}`
        }
        if (safeName.toLowerCase() === 'sandbox') {
          sendJson(res, 400, {
            error: 'Connection name "sandbox" is reserved for the built-in Sandbox.',
          })
          return
        }
        const profile: StorageProfile = {
          name: safeName,
          provider,
          region: String(
            body.region ||
              (provider === 'r2'
                ? 'auto'
                : provider === 'oss'
                  ? 'oss-cn-hangzhou'
                  : provider === 'cos'
                    ? 'ap-guangzhou'
                    : 'us-east-1'),
          ).trim(),
          endpoint:
            typeof body.endpoint === 'string' ? body.endpoint.trim() || undefined : undefined,
          accessKeyId: String(body.accessKeyId || '').trim(),
          secretAccessKey: String(body.secretAccessKey || '').trim(),
          sessionToken:
            typeof body.sessionToken === 'string'
              ? body.sessionToken.trim() || undefined
              : undefined,
          defaultBucket:
            typeof body.defaultBucket === 'string'
              ? body.defaultBucket.trim() || undefined
              : undefined,
          forcePathStyle:
            typeof body.forcePathStyle === 'boolean' ? body.forcePathStyle : undefined,
        }
        if (!profile.accessKeyId || !profile.secretAccessKey) {
          sendJson(res, 400, { error: 'Access Key ID and Secret Access Key are required.' })
          return
        }
        if (path.endsWith('/test')) {
          const drv = createDriverFromProfile(profile)
          try {
            sendJson(res, 200, await drv.testConnection())
          } finally {
            try {
              ;(drv as { destroy?: () => void }).destroy?.()
            } catch {
              // ignore cleanup errors
            }
          }
          return
        }
        upsertStorageProfile(profile, true)
        clearDriverCache(profile.name)
        sendJson(res, 200, {
          ok: true,
          connections: buildConnectionsList(),
          profiles: listSafeStorageProfiles(),
        })
        return
      }

      const connDel = /^\/api\/(?:connections|storage)\/([^/]+)$/.exec(path)
      if (req.method === 'DELETE' && connDel) {
        const id = decodeURIComponent(connDel[1]!)
        const deleted = removeStorageProfile(id)
        clearDriverCache(id)
        sendJson(res, 200, {
          deleted,
          connections: buildConnectionsList(),
          profiles: listSafeStorageProfiles(),
        })
        return
      }

      // ── Buckets & Objects Data Plane ──────────────────────────────────────────────────────
      if (req.method === 'GET' && (path === '/api/buckets' || path === '/api/storage/buckets')) {
        const conn = url.searchParams.get('conn') || url.searchParams.get('profile') || undefined
        try {
          const driver = getDriver(conn)
          const buckets = await driver.listBuckets()
          sendJson(res, 200, {
            ok: true,
            connectionId: driver.id,
            provider: driver.provider,
            buckets: path === '/api/storage/buckets' ? buckets.map((b) => b.name) : buckets,
            bucketDetails: buckets,
          })
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            buckets: [],
            bucketDetails: [],
            error: formatFriendlyError(err),
          })
        }
        return
      }

      if (req.method === 'POST' && path === '/api/buckets') {
        const body = await readJsonBody(req)
        const name = String(body.name || '').trim()
        if (!name) {
          sendJson(res, 400, { error: 'Bucket name is required.' })
          return
        }
        const driver = getDriver(body.conn)
        if (!driver.createBucket) {
          sendJson(res, 400, {
            error: `Driver "${driver.provider}" does not support creating buckets.`,
          })
          return
        }
        const beforeNames = new Set((await driver.listBuckets()).map((b) => b.name))
        await driver.createBucket(name)
        const buckets = await driver.listBuckets()
        const createdBucket =
          buckets.find((b) => b.name === name)?.name ||
          buckets.find((b) => !beforeNames.has(b.name))?.name ||
          name
        sendJson(res, 201, { ok: true, bucket: createdBucket, bucketDetails: buckets })
        return
      }

      if (req.method === 'GET' && path === '/api/objects/search') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const prefix = url.searchParams.get('prefix') || ''
        const q = (url.searchParams.get('q') || '').trim().toLowerCase()
        const maxScan = safeInt(url.searchParams.get('maxScan'), 3000, 100, 5000)
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        const matches: Array<{
          key: string
          name: string
          isFolder: boolean
          size: number
          lastModified?: string
          storageClass?: string
          etag?: string
        }> = []
        let scanned = 0
        let cursor: string | undefined
        let truncated = false
        while (scanned < maxScan && matches.length < 500) {
          const page = await driver.listObjects(bucket, {
            prefix,
            delimiter: '',
            cursor,
            maxKeys: Math.min(1000, maxScan - scanned),
          })
          for (let i = 0; i < page.objects.length; i++) {
            const o = page.objects[i]!
            scanned++
            if (o.isFolder) continue
            if (!q || o.key.toLowerCase().includes(q)) {
              matches.push({ ...o, name: o.key.slice(prefix.length) || o.key })
              if (matches.length >= 500) {
                if (i + 1 < page.objects.length || page.truncated) truncated = true
                break
              }
            }
          }
          if (matches.length >= 500) break
          if (!page.truncated || !page.nextCursor) break
          cursor = page.nextCursor
          if (scanned >= maxScan) truncated = true
        }
        sendJson(res, 200, { bucket, prefix, q, scanned, truncated, objects: matches })
        return
      }

      if (req.method === 'POST' && path === '/api/objects/query') {
        const body = await readJsonBody(req)
        const bucket = String(body.bucket || '')
        const key = String(body.key || '')
        const sql = String(body.sql || '').trim()
        if (!bucket || !key || !sql) {
          sendJson(res, 400, { error: 'bucket, key, and sql are required.' })
          return
        }
        const driver = getDriver(body.conn)
        const resSql = await queryCloudObjectSql(
          driver,
          bucket,
          key,
          sql,
          safeInt(body.maxScanRows, 5000, 10, 50000),
        )
        sendJson(res, 200, resSql)
        return
      }

      if (req.method === 'GET' && path === '/api/governance') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        sendJson(res, 200, await driver.getBucketGovernance(bucket))
        return
      }

      if (req.method === 'POST' && path === '/api/governance/save') {
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        const bucket = String(body.bucket || '')
        const kind = String(body.kind || '')
        if (!bucket || !kind) {
          sendJson(res, 400, { error: 'bucket and kind are required.' })
          return
        }
        if (kind === 'policy') {
          if (!driver.putBucketPolicy)
            throw new Error('Driver does not support Bucket Policy editing.')
          await driver.putBucketPolicy(bucket, body.policy ?? null)
        } else if (kind === 'cors') {
          if (!driver.putBucketCors) throw new Error('Driver does not support CORS editing.')
          await driver.putBucketCors(bucket, (body.corsRules || []) as CorsRule[])
        } else if (kind === 'bpa') {
          if (!driver.putBucketPublicAccessBlock)
            throw new Error('Driver does not support PublicAccessBlock.')
          await driver.putBucketPublicAccessBlock(
            bucket,
            body.publicAccessBlock as PublicAccessBlockConfig,
          )
        } else if (kind === 'referer') {
          if (!driver.putBucketReferer) throw new Error('Driver does not support Referer editing.')
          await driver.putBucketReferer(bucket, body.referer as RefererConfig)
        } else if (kind === 'encryption') {
          if (!driver.putBucketEncryption)
            throw new Error('Driver does not support Encryption editing.')
          await driver.putBucketEncryption(
            bucket,
            body.algorithm === 'aws:kms' ? 'aws:kms' : 'AES256',
          )
        } else {
          sendJson(res, 400, { error: `Unsupported governance kind "${kind}"` })
          return
        }
        sendJson(res, 200, { ok: true, governance: await driver.getBucketGovernance(bucket) })
        return
      }

      if (req.method === 'GET' && path === '/api/objects') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket query param is required' })
          return
        }
        const prefix = url.searchParams.get('prefix') || ''
        const cursor = url.searchParams.get('cursor') || undefined
        const maxKeys = safeInt(url.searchParams.get('maxKeys'), 500, 1, 1000)
        const driver = getDriver(conn)
        const page = await driver.listObjects(bucket, { prefix, delimiter: '/', cursor, maxKeys })
        sendJson(res, 200, page)
        return
      }

      if (req.method === 'GET' && path === '/api/objects/stat') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const key = url.searchParams.get('key') || ''
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'bucket and key are required' })
          return
        }
        const driver = getDriver(conn)
        const [stat, versions] = await Promise.all([
          driver.statObject(bucket, key),
          driver.listObjectVersions(bucket, { prefix: key, maxKeys: 50 }).catch(() => []),
        ])
        sendJson(res, 200, { stat, versions: versions.filter((v) => v.key === key) })
        return
      }

      if (req.method === 'GET' && path === '/api/objects/preview') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const key = url.searchParams.get('key') || ''
        const maxRows = safeInt(url.searchParams.get('maxRows'), 100, 1, 1000)
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'bucket and key are required' })
          return
        }
        const driver = getDriver(conn)
        const preview = await previewObject(driver, bucket, key, { maxRows })
        sendJson(res, 200, preview)
        return
      }

      if (req.method === 'GET' && path === '/api/objects/download') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const key = url.searchParams.get('key') || ''
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'bucket and key are required' })
          return
        }
        const driver = getDriver(conn)
        const { stream, size, contentType } = await driver.getObjectStream(bucket, key)
        const rawBase = (key.split('/').pop() || 'download').replace(/[\r\n]/g, '')
        const asciiBase = rawBase.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
        const encodedName = encodeURIComponent(rawBase)
        res.writeHead(200, {
          'content-type': contentType || 'application/octet-stream',
          ...(size > 0 ? { 'content-length': String(size) } : {}),
          'content-disposition': `attachment; filename="${asciiBase}"; filename*=UTF-8''${encodedName}`,
        })
        stream.on('error', () => {
          if (!res.writableEnded) res.destroy()
        })
        res.on('close', () => {
          if (!res.writableEnded) stream.destroy()
        })
        stream.pipe(res)
        return
      }

      if (req.method === 'POST' && path === '/api/objects/presign') {
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        const expiresInSec = safeInt(body.expiresInSec, 3600, 60, 604800)
        const shareUrl = await driver.getPresignedUrl(
          String(body.bucket || ''),
          String(body.key || ''),
          expiresInSec,
          body.method === 'PUT' ? 'PUT' : 'GET',
        )
        sendJson(res, 200, { url: shareUrl, expiresInSec })
        return
      }

      if (req.method === 'POST' && path === '/api/objects/folder') {
        const body = await readJsonBody(req)
        const bucket = String(body.bucket || '').trim()
        const rawPrefix = String(body.prefix || '').trim()
        const hasControlChars = (s: string) => {
          for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i)
            if (c < 0x20 || c === 0x7f) return true
          }
          return false
        }
        const validBucket =
          /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) &&
          !bucket.includes('..') &&
          !bucket.includes('.-') &&
          !bucket.includes('-.') &&
          !/^\d{1,3}(\.\d{1,3}){3}$/.test(bucket)

        if (!bucket || !rawPrefix) {
          sendJson(res, 400, { error: 'bucket and prefix are required' })
          return
        }
        if (!validBucket) {
          sendJson(res, 400, {
            error: 'Invalid bucket name (must be 3-63 lowercase letters, digits, hyphens, or dots)',
          })
          return
        }
        if (hasControlChars(rawPrefix) || rawPrefix.includes('\\')) {
          sendJson(res, 400, {
            error: 'Invalid folder prefix (backslashes and control characters are not allowed)',
          })
          return
        }
        if (rawPrefix.startsWith('/') || !rawPrefix.endsWith('/') || rawPrefix.includes('//')) {
          sendJson(res, 400, {
            error: 'Invalid folder prefix (must be relative, non-empty, and end with "/")',
          })
          return
        }
        const segments = rawPrefix.slice(0, -1).split('/')
        if (segments.length === 0 || segments.some((s) => !s || s === '.' || s === '..')) {
          sendJson(res, 400, {
            error: 'Invalid folder prefix (path traversal segments "." or ".." are not allowed)',
          })
          return
        }

        const driver = getDriver(body.conn)
        await driver.putObject(bucket, rawPrefix, Buffer.alloc(0), {
          contentType: 'application/x-directory',
        })
        sendJson(res, 201, { ok: true, prefix: rawPrefix })
        return
      }

      if (req.method === 'POST' && path === '/api/objects/upload') {
        const conn = String(req.headers['x-sagent-conn'] || 'sandbox')
        const bucket = decodeURIComponent(String(req.headers['x-sagent-bucket'] || ''))
        const key = decodeURIComponent(String(req.headers['x-sagent-key'] || ''))
        const storageClass = String(req.headers['x-sagent-storage-class'] || '') || undefined
        const contentType = String(req.headers['content-type'] || 'application/octet-stream')
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'x-sagent-bucket and x-sagent-key headers are required' })
          return
        }
        const rawLen = Number(req.headers['content-length'])
        const contentLength =
          req.headers['content-length'] !== undefined && Number.isFinite(rawLen) && rawLen >= 0
            ? rawLen
            : undefined
        const data = contentLength === 0 ? Buffer.alloc(0) : req
        const job = await transferManager.enqueueUpload({
          connectionId: conn,
          bucket,
          key,
          data,
          contentLength,
          contentType,
          storageClass,
        })
        sendJson(res, job.status === 'completed' ? 200 : 500, {
          ok: job.status === 'completed',
          ...(job.status !== 'completed' ? { error: job.error || 'Upload failed' } : {}),
          job,
        })
        return
      }

      if (req.method === 'POST' && path === '/api/objects/tags') {
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        await driver.setObjectTags(
          String(body.bucket),
          String(body.key),
          (body.tags || {}) as Record<string, string>,
        )
        sendJson(res, 200, { ok: true })
        return
      }

      if (req.method === 'POST' && path === '/api/objects/delete') {
        const body = await readJsonBody(req)
        const bucket = String(body.bucket || '').trim()
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(body.conn)
        const items: Array<{ key: string; versionId?: string }> = Array.isArray(body.items)
          ? body.items
          : Array.isArray(body.keys)
            ? body.keys.map((k: unknown) => ({ key: String(k) }))
            : []
        const result = await driver.deleteObjects(bucket, items)
        sendJson(res, 200, result)
        return
      }

      // ── Space & Cost Analytics + Cloud Lakehouse ──────────────────────────────────────────
      if (req.method === 'GET' && path === '/api/analytics/space') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const prefix = url.searchParams.get('prefix') || ''
        const maxObjects = safeInt(url.searchParams.get('maxObjects'), 5000, 100, 20000)
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        const report = await analyzeBucketSpace(driver, bucket, { prefix, maxObjects })
        sendJson(res, 200, report)
        return
      }

      if (req.method === 'GET' && path === '/api/lakehouse/inspect') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const prefix = url.searchParams.get('prefix') || ''
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        const tables = await inspectCloudLakehouseTables(driver, bucket, prefix)
        sendJson(res, 200, { bucket, prefix, tables })
        return
      }

      // ── Audit, 1-Click Safe Fixes, Snapshots, Time-Travel Undelete & CORS Probe ───────────
      if (req.method === 'POST' && path === '/api/audit') {
        const body = await readJsonBody(req)
        if (body.demo === true) {
          const demo = runDemoStorageAudit()
          lastAuditReport = demo
          sendJson(res, 200, { ...demo, healthScore: computeHealthScore(demo) })
          return
        }
        const driver = getDriver(body.conn || body.profile)
        const report = await runDriverAudit(driver, body.bucket || undefined)
        lastAuditReport = report
        sendJson(res, 200, report)
        return
      }

      if (req.method === 'GET' && path === '/api/audit/report.html') {
        if (!lastAuditReport) {
          sendJson(res, 404, { error: 'No audit report generated yet.' })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': `inline; filename="storage-audit-${new Date().toISOString().slice(0, 10)}.html"`,
        })
        res.end(renderAuditHtml(lastAuditReport))
        return
      }

      if (req.method === 'POST' && path === '/api/ops/fix/preview') {
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        const snap = await previewSafeFix(
          driver,
          String(body.bucket),
          String(body.actionId) as SafeFixActionId,
          body.corsRule ? { corsRule: body.corsRule as CorsRule } : undefined,
        )
        sendJson(res, 200, snap)
        return
      }

      if (req.method === 'POST' && path === '/api/ops/fix/apply') {
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        const snap = await applySafeFix(driver, String(body.snapshotId))
        sendJson(res, 200, { ok: true, snapshot: snap })
        return
      }

      if (req.method === 'GET' && (path === '/api/ops/snapshots' || path === '/api/snapshots')) {
        sendJson(res, 200, {
          opsSnapshots: listOpsSnapshots(50),
          snapshots: listSnapshots(50),
        })
        return
      }

      const opsRb = /^\/api\/ops\/snapshots\/([^/]+)\/rollback$/.exec(path)
      if (req.method === 'POST' && opsRb) {
        const snapId = decodeURIComponent(opsRb[1]!)
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        const snap = await rollbackSafeFix(driver, snapId)
        sendJson(res, 200, { ok: true, snapshot: snap })
        return
      }

      const legacyRb = /^\/api\/snapshots\/([^/]+)\/rollback$/.exec(path)
      if (req.method === 'POST' && legacyRb) {
        const snapId = decodeURIComponent(legacyRb[1]!)
        sendJson(res, 200, await rollbackBucketSnapshot(snapId))
        return
      }

      if (req.method === 'GET' && path === '/api/ops/deleted') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const prefix = url.searchParams.get('prefix') || ''
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        const deleted = await scanDeletedObjects(driver, bucket, prefix)
        sendJson(res, 200, { bucket, prefix, deleted })
        return
      }

      if (req.method === 'POST' && path === '/api/ops/undelete') {
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        const items = Array.isArray(body.items) ? body.items : []
        const result = await restoreDeletedObjects(driver, String(body.bucket), items)
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && path === '/api/ops/cors-probe') {
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        const result = await probeCors(driver, String(body.bucket), {
          url: typeof body.url === 'string' ? body.url : undefined,
          key: typeof body.key === 'string' ? body.key : undefined,
          origin: String(body.origin || 'https://app.example.com'),
          method: String(body.method || 'GET'),
          requestHeaders: Array.isArray(body.requestHeaders)
            ? body.requestHeaders.map(String)
            : undefined,
        })
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && path === '/api/explain-url') {
        const body = await readJsonBody(req)
        sendJson(res, 200, explainPresignedUrl(String(body.url || '').trim()))
        return
      }

      // ── Transfers Queue & SSE Stream ──────────────────────────────────────────────────────
      if (req.method === 'GET' && path === '/api/transfers') {
        sendJson(res, 200, { jobs: transferManager.listJobs(50) })
        return
      }

      if (req.method === 'GET' && path === '/api/transfers/stream') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        const send = (ev: string, data: unknown) => {
          if (!res.writableEnded) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        send('init', { jobs: transferManager.listJobs(50) })
        const onUpdate = (job: TransferJob) => send('update', job)
        const onCleared = () => send('init', { jobs: transferManager.listJobs(50) })
        transferManager.on('update', onUpdate)
        transferManager.on('cleared', onCleared)
        const ping = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n')
        }, 20_000)
        const cleanup = () => {
          clearInterval(ping)
          transferManager.off('update', onUpdate)
          transferManager.off('cleared', onCleared)
          sseClosers.delete(closeStream)
        }
        const closeStream = () => {
          cleanup()
          if (!res.writableEnded) res.end()
        }
        sseClosers.add(closeStream)
        res.on('close', cleanup)
        return
      }

      if (req.method === 'POST' && path === '/api/transfers/copy') {
        const body = await readJsonBody(req)
        const job = transferManager.startCrossCloudCopy({
          sourceConnectionId: String(body.sourceConn || 'sandbox'),
          sourceBucket: String(body.sourceBucket),
          sourceKeys: Array.isArray(body.sourceKeys) ? body.sourceKeys.map(String) : [],
          destConnectionId: String(body.destConn || body.sourceConn || 'sandbox'),
          destBucket: String(body.destBucket),
          destPrefix: typeof body.destPrefix === 'string' ? body.destPrefix : '',
          storageClass:
            typeof body.storageClass === 'string' && body.storageClass
              ? body.storageClass
              : undefined,
        })
        sendJson(res, 200, { ok: true, job })
        return
      }

      if (req.method === 'POST' && path === '/api/transfers/sync') {
        const body = await readJsonBody(req)
        const job = transferManager.startPrefixSync({
          sourceConnectionId: String(body.sourceConn || 'sandbox'),
          sourceBucket: String(body.sourceBucket),
          sourcePrefix: String(body.sourcePrefix || ''),
          destConnectionId: String(body.destConn || body.sourceConn || 'sandbox'),
          destBucket: String(body.destBucket),
          destPrefix: String(body.destPrefix || ''),
          storageClass:
            typeof body.storageClass === 'string' && body.storageClass
              ? body.storageClass
              : undefined,
        })
        sendJson(res, 200, { ok: true, job })
        return
      }

      if (req.method === 'POST' && path === '/api/transfers/storage-class') {
        const body = await readJsonBody(req)
        const job = transferManager.startBatchStorageClass({
          connectionId: String(body.conn || 'sandbox'),
          bucket: String(body.bucket),
          keys: Array.isArray(body.keys) ? body.keys.map(String) : [],
          storageClass: String(body.storageClass || 'STANDARD_IA'),
        })
        sendJson(res, 200, { ok: true, job })
        return
      }

      const txCancel = /^\/api\/transfers\/([^/]+)\/cancel$/.exec(path)
      if (req.method === 'POST' && txCancel) {
        sendJson(res, 200, {
          cancelled: transferManager.cancelJob(decodeURIComponent(txCancel[1]!)),
        })
        return
      }

      if (req.method === 'POST' && path === '/api/transfers/clear') {
        sendJson(res, 200, { cleared: transferManager.clearFinished() })
        return
      }

      // ── AI Model Config & Context-Aware AI Copilot ────────────────────────────────────────
      if (req.method === 'POST' && path === '/api/test-model') {
        const body = await readJsonBody(req)
        const provider = String(body.provider || 'compatible') as ProviderName
        const check = await verifyModelConnection({
          provider,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        })
        sendJson(res, 200, check)
        return
      }

      if (req.method === 'POST' && path === '/api/config') {
        const body = await readJsonBody(req)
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
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : undefined
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : undefined

        if (provider || model || apiKey !== undefined || baseUrl !== undefined) {
          const patch: Parameters<typeof updateUserConfig>[0] = {}
          if (provider) patch.provider = provider
          if (model) {
            const qualified =
              provider && !model.toLowerCase().startsWith(`${provider}/`)
                ? `${provider}/${model}`
                : model
            patch.model = qualified
            currentModel = qualified
          }
          if (provider && apiKey) patch.apiKeys = { [provider]: apiKey }
          if (provider && baseUrl !== undefined) {
            patch.baseUrl = baseUrl
            patch.baseUrls = { [provider]: baseUrl || undefined }
          }
          updateUserConfig(patch)
        }
        const parsed = parseModelSpec(currentModel)
        sendJson(res, 200, {
          ok: true,
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          configured: hasConfiguredModel(currentModel),
        })
        return
      }

      if (req.method === 'GET' && path === '/api/sessions') {
        sendJson(res, 200, { sessions: listSessions(30) })
        return
      }

      if (req.method === 'POST' && path === '/api/sessions') {
        const body = await readJsonBody(req)
        const title =
          typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'New Session'
        const sess = createSession(opts.cwd, title, currentModel)
        sendJson(res, 201, sess.meta)
        return
      }

      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(path)
      if (sessMatch) {
        const id = decodeURIComponent(sessMatch[1]!)
        if (req.method === 'GET') {
          const data = loadSession(id)
          if (!data) {
            sendJson(res, 404, { error: 'Session not found' })
            return
          }
          sendJson(res, 200, data)
          return
        }
        if (req.method === 'DELETE') {
          sendJson(res, 200, { deleted: deleteSession(id) })
          return
        }
      }

      if (req.method === 'POST' && path === '/api/approve') {
        const body = await readJsonBody(req)
        const id = String(body.id || '')
        const decision = String(body.decision || 'deny') as ApprovalDecision
        const resolver = pendingApprovals.get(id)
        if (!resolver) {
          sendJson(res, 404, { error: 'Approval request not found or already resolved' })
          return
        }
        pendingApprovals.delete(id)
        resolver(decision)
        sendJson(res, 200, { ok: true })
        return
      }

      if (req.method === 'POST' && path === '/api/cancel') {
        const body = await readJsonBody(req)
        const entry = activeTurns.get(String(body.sessionId || ''))
        if (entry) entry.ac.abort('Cancelled by user')
        sendJson(res, 200, { ok: true })
        return
      }

      if (req.method === 'POST' && path === '/api/chat') {
        const body = await readJsonBody(req)
        const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
        if (!rawPrompt) {
          sendJson(res, 400, { error: 'prompt is required' })
          return
        }

        // Inject active Workbench context so Copilot knows exact connection/bucket/prefix/inspected/selected objects
        const wb = body.workbenchContext as
          | {
              conn?: string
              bucket?: string
              prefix?: string
              inspectedKey?: string | null
              selectedKeys?: string[]
              activeTab?: string
            }
          | undefined
        const ctxParts = wb?.bucket
          ? [
              `connection="${wb.conn || 'sandbox'}"`,
              `bucket="${wb.bucket}"`,
              `prefix="${wb.prefix || ''}"`,
              `tab="${wb.activeTab || 'objects'}"`,
              ...(wb.inspectedKey ? [`currentlyInspecting="${wb.inspectedKey}"`] : []),
              ...(wb.selectedKeys?.length
                ? [`selectedKeys=${JSON.stringify(wb.selectedKeys.slice(0, 10))}`]
                : []),
            ]
          : []
        const ctxNote =
          ctxParts.length > 0 ? `[Active Workbench Context: ${ctxParts.join(', ')}]\n\n` : ''
        const prompt = `${ctxNote}${rawPrompt}`

        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        const session =
          (sessionId ? loadSession(sessionId) : null) ??
          createSession(opts.cwd, rawPrompt.slice(0, 60), currentModel)

        if (activeTurns.has(session.meta.id)) {
          activeTurns.get(session.meta.id)!.steerQueue.push(prompt)
          sendJson(res, 202, { steered: true, sessionId: session.meta.id })
          return
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        const sendEvent = (event: string, data: unknown) => {
          if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        sendEvent('session', { sessionId: session.meta.id, title: session.meta.title })

        const ac = new AbortController()
        const steerQueue: string[] = []
        activeTurns.set(session.meta.id, { ac, steerQueue })
        // Node 22 destroys `req` once body is consumed; watch `res` for real client disconnect.
        res.on('close', () => {
          if (!res.writableEnded) ac.abort('Client disconnected')
        })

        const prompter = async (approvalReq: ApprovalRequest) => {
          const id = `ap_${randomUUID().slice(0, 8)}`
          sendEvent('approval_request', { ...approvalReq, id })
          return new Promise<ApprovalDecision>((resolveDecision) => {
            pendingApprovals.set(id, resolveDecision)
            ac.signal.addEventListener(
              'abort',
              () => {
                if (pendingApprovals.delete(id)) resolveDecision('deny')
              },
              { once: true },
            )
          })
        }
        const turnGate = new PermissionGate(currentMode, opts.cwd, prompter)

        try {
          await new Promise<void>((resolveWait) => {
            if (ac.signal.aborted) {
              resolveWait()
              return
            }
            const onAbort = () => resolveWait()
            ac.signal.addEventListener('abort', onAbort, { once: true })
            void mcpReady.then(() => {
              ac.signal.removeEventListener('abort', onAbort)
              resolveWait()
            })
          })
          if (ac.signal.aborted) return
          const result = await turnGateStore.run(turnGate, () =>
            runAgentTurn({
              session,
              prompt,
              cwd: opts.cwd,
              mode: currentMode,
              modelSpec: currentModel,
              signal: ac.signal,
              extraTools: mcp.tools,
              steerQueue,
              onEvent: (ev) => {
                if (ev.type === 'done' || ev.type === 'error') return
                sendEvent(ev.type, ev)
              },
              prompter,
            }),
          )
          sendEvent('done', { sessionId: session.meta.id, ...result })
        } catch (err) {
          sendEvent('error', { message: formatFriendlyError(err) })
        } finally {
          activeTurns.delete(session.meta.id)
          if (!res.writableEnded) res.end()
        }
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: formatFriendlyError(err) })
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 7420, host, () => resolveListen())
  })
  const addr = server.address() as { port: number }
  actualPort = addr.port
  const urlHost = host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '127.0.0.1' : host

  // Connect optional external MCP servers only after port bind succeeds (prevents orphan spawns on EADDRINUSE)
  try {
    mcp = await connectMcpServers(
      opts.cwd,
      () => turnGateStore.getStore() ?? new PermissionGate(currentMode, opts.cwd),
    )
  } finally {
    resolveMcpReady()
  }

  return {
    url: `http://${urlHost}:${actualPort}`,
    token,
    close: async () => {
      for (const closeStream of [...sseClosers]) closeStream()
      for (const { ac } of activeTurns.values()) ac.abort('shutdown')
      for (const [id, fn] of pendingApprovals) {
        pendingApprovals.delete(id)
        fn('deny')
      }
      await mcpReady
      await mcp.close().catch(() => {})
      server.closeAllConnections?.()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
    },
  }
}
