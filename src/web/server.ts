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
import { generateText } from 'ai'
import { type AgentActionCard, extractActionCardsFromToolResult } from '../agent/cards.js'
import { runAgentTurn } from '../agent/loop.js'
import {
  formatFriendlyError,
  hasConfiguredModel,
  type ProviderName,
  parseModelSpec,
  type ResolvedModel,
  resolveLanguageModel,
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
import { analyzeBucketSpace, type SpaceAnalyticsReport } from '../engine/analytics.js'
import {
  analyzeBucketInventory,
  discoverBucketInventories,
  InventoryValidationError,
} from '../engine/inventory.js'
import {
  inspectCloudLakehouseDetailed,
  type LakehouseInspectionResult,
} from '../engine/lakehouse.js'
import {
  applySafeFix,
  listOpsSnapshots,
  loadOpsSnapshot,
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
import { getMaxUploadBytes, type TransferJob, transferManager } from '../engine/transfers.js'
import { APP_VERSION, EMBEDDED_WEB_ASSETS } from '../generated/assets.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
  type SafetyMode,
} from '../safety/policy.js'
import { registerRuntimeSecret } from '../safety/redact.js'
import {
  assertSafeCosEndpoint,
  assertSafeExternalUrl,
  parseStrictBpaConfig,
  validateBucketName,
} from '../safety/url.js'
import {
  createSession,
  deleteSession,
  listSessions,
  loadSession,
  probeEnvironment,
  readUserConfig,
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

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

function safeDecodeURIComponent(raw: string, label = 'parameter'): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, `Malformed URL-encoded ${label}.`)
  }
}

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
  const rawLen =
    typeof req.headers['content-length'] === 'string' ? req.headers['content-length'].trim() : ''
  if (/^\d+$/.test(rawLen) && Number(rawLen) > maxBytes) {
    throw new HttpError(413, 'Request body too large')
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += b.length
    if (total > maxBytes) throw new HttpError(413, 'Request body too large')
    chunks.push(b)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'Invalid JSON request body')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object')
  }
  return parsed as Record<string, any>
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
  enabled: boolean
  checked: boolean
}

const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000
let updateCheckCache: { expiresAt: number; data: UpdateCheckResult } | null = null

export function resetUpdateCheckCache(): void {
  updateCheckCache = null
}

function isUpdateCheckDisabledByEnv(): boolean {
  return process.env.SAGENT_NO_UPDATE_CHECK === '1'
}

async function checkLatestRelease(opts?: {
  manual?: boolean
  force?: boolean
}): Promise<UpdateCheckResult> {
  const disabledByEnv = isUpdateCheckDisabledByEnv()
  const autoEnabled = !disabledByEnv && readUserConfig().autoUpdateCheck === true
  const fallback: UpdateCheckResult = {
    currentVersion: APP_VERSION,
    latestVersion: APP_VERSION,
    updateAvailable: false,
    releaseUrl: null,
    enabled: autoEnabled,
    checked: false,
  }
  if (disabledByEnv || (!opts?.manual && !autoEnabled)) {
    return fallback
  }
  const now = Date.now()
  if (!opts?.force && updateCheckCache && updateCheckCache.expiresAt > now) {
    return { ...updateCheckCache.data, enabled: autoEnabled }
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
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      return fallback
    }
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
      enabled: autoEnabled,
      checked: true,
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
  /** Optional programmatic language model override used exclusively by automated tests. */
  testModel?: ResolvedModel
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

  // Bounded 2-minute TTL cache + ref-counted single-flight for Space Lens & Lakehouse Insights
  const INSIGHTS_CACHE_TTL_MS = 120_000
  const INSIGHTS_CACHE_MAX = 64
  let insightsCacheEpoch = 0
  const insightsCache = new Map<string, { expiresAt: number; value: unknown }>()
  const insightsInFlight = new Map<
    string,
    { promise: Promise<unknown>; ac: AbortController; waiters: number }
  >()
  const invalidateInsightsCache = (connPrefix?: string) => {
    insightsCacheEpoch++
    if (!connPrefix) {
      insightsCache.clear()
      return
    }
    for (const k of insightsCache.keys()) {
      if (k.includes(`\0${connPrefix}\0`)) insightsCache.delete(k)
    }
  }
  const runCachedInsight = async <T>(
    cacheKey: string,
    force: boolean,
    res: ServerResponse,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ value: T; cached: boolean }> => {
    if (!force) {
      const hit = insightsCache.get(cacheKey)
      if (hit && hit.expiresAt > Date.now()) {
        return { value: hit.value as T, cached: true }
      }
      if (hit) insightsCache.delete(cacheKey)
    }

    let entry = !force ? insightsInFlight.get(cacheKey) : undefined
    if (entry?.ac.signal.aborted) {
      insightsInFlight.delete(cacheKey)
      entry = undefined
    }
    const isShared = Boolean(entry)
    if (!entry) {
      const ac = new AbortController()
      const startEpoch = insightsCacheEpoch
      const promise = fn(ac.signal).then((val) => {
        if (insightsCacheEpoch === startEpoch) {
          if (insightsCache.size >= INSIGHTS_CACHE_MAX) {
            const oldestKey = insightsCache.keys().next().value
            if (oldestKey !== undefined) insightsCache.delete(oldestKey)
          }
          insightsCache.set(cacheKey, {
            expiresAt: Date.now() + INSIGHTS_CACHE_TTL_MS,
            value: val,
          })
        }
        return val
      })
      entry = { promise, ac, waiters: 0 }
      if (!force) insightsInFlight.set(cacheKey, entry)
      // Attach .catch(() => {}) so rejected/aborted scans never trigger Node 22 ERR_UNHANDLED_REJECTION
      void promise
        .finally(() => {
          if (!force && insightsInFlight.get(cacheKey) === entry) {
            insightsInFlight.delete(cacheKey)
          }
        })
        .catch(() => {})
    }

    entry.waiters++
    const currentEntry = entry
    let released = false
    const onClose = () => {
      if (released || res.writableEnded) return
      released = true
      currentEntry.waiters = Math.max(0, currentEntry.waiters - 1)
      if (currentEntry.waiters === 0) {
        if (!force && insightsInFlight.get(cacheKey) === currentEntry) {
          insightsInFlight.delete(cacheKey)
        }
        currentEntry.ac.abort()
      }
    }
    res.once('close', onClose)
    try {
      const value = (await currentEntry.promise) as T
      return { value, cached: isShared }
    } finally {
      released = true
      res.off('close', onClose)
    }
  }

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
        const disabledByEnv = isUpdateCheckDisabledByEnv()
        sendJson(res, 200, {
          version: APP_VERSION,
          cwd: opts.cwd,
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          configured: hasConfiguredModel(currentModel),
          autoUpdateCheck: !disabledByEnv && readUserConfig().autoUpdateCheck === true,
          updateCheckDisabledByEnv: disabledByEnv,
          maxUploadBytes: getMaxUploadBytes(),
          sandboxMaxUploadBytes: getMaxUploadBytes('sandbox'),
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
        const manual =
          url.searchParams.get('manual') === '1' || url.searchParams.get('manual') === 'true'
        const force =
          manual ||
          url.searchParams.get('force') === '1' ||
          url.searchParams.get('force') === 'true'
        sendJson(res, 200, await checkLatestRelease({ manual, force }))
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
        if (profile.endpoint) {
          try {
            if (profile.provider === 'cos') {
              assertSafeCosEndpoint(profile.endpoint, profile.region, profile.defaultBucket)
            } else {
              assertSafeExternalUrl(
                profile.endpoint.includes('://') ? profile.endpoint : `https://${profile.endpoint}`,
                'storage endpoint',
              )
            }
          } catch (err) {
            sendJson(res, 400, { error: formatFriendlyError(err) })
            return
          }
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
        invalidateInsightsCache(profile.name)
        sendJson(res, 200, {
          ok: true,
          connections: buildConnectionsList(),
          profiles: listSafeStorageProfiles(),
        })
        return
      }

      const connDel = /^\/api\/(?:connections|storage)\/([^/]+)$/.exec(path)
      if (req.method === 'DELETE' && connDel) {
        const id = safeDecodeURIComponent(connDel[1]!, 'connection ID')
        const deleted = removeStorageProfile(id)
        clearDriverCache(id)
        invalidateInsightsCache(id)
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
        const checked = validateBucketName(body.name)
        if (!checked.ok) {
          sendJson(res, 400, { error: checked.error })
          return
        }
        const name = checked.name
        const driver = getDriver(body.conn)
        if (!driver.createBucket) {
          sendJson(res, 400, {
            error: `Driver "${driver.provider}" does not support creating buckets.`,
          })
          return
        }
        const beforeNames = new Set((await driver.listBuckets().catch(() => [])).map((b) => b.name))
        try {
          await driver.createBucket(name)
        } catch (err) {
          const msg = formatFriendlyError(err)
          if (/already exists/i.test(msg)) {
            sendJson(res, 409, { error: msg })
            return
          }
          if (/invalid bucket name|required|between 3 and 63/i.test(msg)) {
            sendJson(res, 400, { error: msg })
            return
          }
          throw err
        }
        const buckets = await driver.listBuckets().catch(() => [])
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
          if (!page.truncated) {
            truncated = false
            break
          }
          if (!page.nextCursor) {
            truncated = true
            break
          }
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

      if (req.method === 'POST' && path === '/api/objects/sql-assist') {
        const body = await readJsonBody(req)
        const instruction = String(body.instruction || '')
          .trim()
          .slice(0, 1000)
        const currentSql =
          typeof body.currentSql === 'string' ? body.currentSql.trim().slice(0, 2000) : ''
        const lastError =
          typeof body.lastError === 'string' ? body.lastError.trim().slice(0, 600) : ''
        const BLOCKED_COLS = new Set(['__proto__', 'constructor', 'prototype'])
        const SAFE_COL_RE = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/
        const columns = Array.isArray(body.columns)
          ? body.columns
              .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
              .map((c) => c.trim().slice(0, 128))
              .filter((c) => SAFE_COL_RE.test(c) && !BLOCKED_COLS.has(c))
              .slice(0, 60)
          : []
        const keyName = String(body.key || 'data').slice(0, 256)
        if (!instruction && !lastError) {
          sendJson(res, 400, { error: 'instruction or lastError is required.' })
          return
        }

        const sanitizeSql = (raw: string): string => {
          const cleaned = raw
            .replace(/^```(?:sql)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim()
            .replace(/;+\s*$/, '')
          // Allow only a single SELECT statement
          if (!/^SELECT\b/i.test(cleaned) || cleaned.includes(';')) {
            return ''
          }
          return cleaned
        }

        const buildHeuristicSql = (): { sql: string; explanation: string } => {
          const lower = instruction.toLowerCase()
          const matchedCols = columns.filter((c) => lower.includes(c.toLowerCase()))
          const firstCol = matchedCols[0] || columns[0]
          const limitMatch = /(?:\b(?:top|limit)|前)\s*(\d{1,3})\b/i.exec(instruction)
          const lim = limitMatch ? Math.max(1, Math.min(200, Number(limitMatch[1]))) : 50

          if (/(?:count|总数|行数|多少条|条数)/i.test(instruction)) {
            if (/(?:group|按|每个|分布|分组)/i.test(instruction) && firstCol) {
              return {
                sql: `SELECT ${firstCol}, COUNT(*) AS cnt FROM data GROUP BY ${firstCol} ORDER BY cnt DESC LIMIT ${lim}`,
                explanation: `Grouped count by "${firstCol}"`,
              }
            }
            return {
              sql: 'SELECT COUNT(*) AS total_rows FROM data',
              explanation: 'Count total scanned rows',
            }
          }
          if (/(?:group|按|分组|汇总|分布)/i.test(instruction) && firstCol) {
            return {
              sql: `SELECT ${firstCol}, COUNT(*) AS cnt FROM data GROUP BY ${firstCol} ORDER BY cnt DESC LIMIT ${lim}`,
              explanation: `Aggregated by "${firstCol}"`,
            }
          }
          if (/(?:order|sort|最大|最高|排序|top|前)/i.test(instruction) && firstCol) {
            const dir = /(?:asc|最小|最低|升序)/i.test(instruction) ? 'ASC' : 'DESC'
            return {
              sql: `SELECT * FROM data ORDER BY ${firstCol} ${dir} LIMIT ${lim}`,
              explanation: `Sorted by "${firstCol}" ${dir}`,
            }
          }
          return {
            sql: `SELECT * FROM data LIMIT ${lim}`,
            explanation: 'Preview top rows (configure an AI model for arbitrary NL-to-SQL)',
          }
        }

        if (!hasConfiguredModel(currentModel)) {
          const h = buildHeuristicSql()
          sendJson(res, 200, { ...h, mode: 'heuristic', configured: false })
          return
        }

        try {
          const resolved = resolveLanguageModel(currentModel)
          const promptLines = [
            'You are a SQL generator for an in-process single-table SQL engine querying a cloud object.',
            'STRICT DIALECT RULES:',
            '- Output ONLY a single valid SELECT statement (no markdown fences, no commentary, no semicolon).',
            '- The table name is ALWAYS `data`.',
            '- Supported clauses: SELECT (columns, *, COUNT(*), SUM(col), AVG(col), MIN(col), MAX(col), AS alias), FROM data, WHERE (=, !=, <>, >, >=, <, <=, LIKE, IN, IS NULL, IS NOT NULL, AND, OR), GROUP BY, ORDER BY (ASC/DESC), LIMIT.',
            '- NO JOINs, NO CTEs (WITH), NO subqueries, NO window functions.',
            `Object key: ${keyName}`,
            `Available columns: ${columns.length > 0 ? columns.join(', ') : '(unknown — use *)'}`,
            ...(currentSql ? [`Current SQL: ${currentSql}`] : []),
            ...(lastError ? [`Last execution error to fix: ${lastError}`] : []),
            `User request: ${instruction || 'Fix the SQL syntax/column error above.'}`,
          ]
          const resAi = await generateText({
            model: resolved.model,
            prompt: promptLines.join('\n'),
            abortSignal: AbortSignal.timeout(30_000),
          })
          const sqlOut = sanitizeSql(resAi.text)
          if (!sqlOut) {
            const fallback = buildHeuristicSql()
            sendJson(res, 200, {
              ...fallback,
              mode: 'heuristic',
              configured: true,
              explanation: 'Model output was not a single SELECT query; applied safe template.',
            })
            return
          }
          sendJson(res, 200, {
            sql: sqlOut,
            mode: 'ai',
            configured: true,
            explanation: lastError ? 'Fixed SQL query' : 'Generated SQL from natural language',
          })
        } catch (err) {
          sendJson(res, 502, { error: formatFriendlyError(err) })
        }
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
          let strictBpa: PublicAccessBlockConfig
          try {
            strictBpa = parseStrictBpaConfig(body.publicAccessBlock)
          } catch (err) {
            sendJson(res, 400, { error: formatFriendlyError(err) })
            return
          }
          await driver.putBucketPublicAccessBlock(bucket, strictBpa)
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

      if ((req.method === 'HEAD' || req.method === 'GET') && path === '/api/objects/download') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const key = url.searchParams.get('key') || ''
        if (!bucket || !key) {
          if (req.method === 'HEAD') {
            res.writeHead(400, { 'cache-control': 'no-store' })
            res.end()
          } else {
            sendJson(res, 400, { error: 'bucket and key are required' })
          }
          return
        }
        const driver = getDriver(conn)
        const rawBase = (key.split('/').pop() || 'download').replace(/[\r\n]/g, '')
        const asciiBase = rawBase.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
        const encodedName = encodeURIComponent(rawBase)
        if (req.method === 'HEAD') {
          try {
            const stat = await driver.statObject(bucket, key)
            res.writeHead(200, {
              'content-type': stat.contentType || 'application/octet-stream',
              ...(stat.size >= 0 ? { 'content-length': String(stat.size) } : {}),
              'content-disposition': `attachment; filename="${asciiBase}"; filename*=UTF-8''${encodedName}`,
              'cache-control': 'no-store',
            })
            res.end()
          } catch (err) {
            const msg = formatFriendlyError(err)
            const status = /not found|NoSuchKey|NoSuchBucket|404/i.test(msg)
              ? 404
              : /AccessDenied|Forbidden|403/i.test(msg)
                ? 403
                : 500
            res.writeHead(status, { 'cache-control': 'no-store' })
            res.end()
          }
          return
        }
        const { stream, size, contentType } = await driver.getObjectStream(bucket, key)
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
        const bucket = String(body.bucket || '').trim()
        const key = String(body.key || '')
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'bucket and key are required' })
          return
        }
        const driver = getDriver(body.conn)
        const expiresInSec = safeInt(body.expiresInSec, 3600, 60, 604800)
        const shareUrl = await driver.getPresignedUrl(
          bucket,
          key,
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
        invalidateInsightsCache(driver.id)
        sendJson(res, 201, { ok: true, prefix: rawPrefix })
        return
      }

      if (req.method === 'POST' && path === '/api/objects/upload') {
        const conn = String(req.headers['x-sagent-conn'] || 'sandbox')
        const bucket = safeDecodeURIComponent(
          String(req.headers['x-sagent-bucket'] || ''),
          'x-sagent-bucket',
        )
        const key = safeDecodeURIComponent(
          String(req.headers['x-sagent-key'] || ''),
          'x-sagent-key',
        )
        const storageClass = String(req.headers['x-sagent-storage-class'] || '') || undefined
        const contentType = String(req.headers['content-type'] || 'application/octet-stream')
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'x-sagent-bucket and x-sagent-key headers are required' })
          return
        }
        const rawLenHeader =
          typeof req.headers['content-length'] === 'string'
            ? req.headers['content-length'].trim()
            : ''
        if (rawLenHeader && !/^\d+$/.test(rawLenHeader)) {
          sendJson(res, 400, { error: 'Invalid Content-Length header' })
          return
        }
        const contentLength = rawLenHeader ? Number(rawLenHeader) : undefined
        const maxBytes = getMaxUploadBytes(conn)
        if (contentLength !== undefined && contentLength > maxBytes) {
          const limitMb = (maxBytes / (1024 * 1024)).toFixed(maxBytes % (1024 * 1024) === 0 ? 0 : 1)
          res.once('finish', () => req.destroy())
          sendJson(
            res,
            413,
            {
              ok: false,
              code: 'UPLOAD_TOO_LARGE',
              maxUploadBytes: maxBytes,
              error: `Upload exceeds maximum allowed size of ${limitMb} MiB (override with SAGENT_MAX_UPLOAD_MB).`,
            },
            { connection: 'close' },
          )
          return
        }
        const data = contentLength === 0 ? Buffer.alloc(0) : req
        const job = await transferManager.enqueueUpload({
          connectionId: conn,
          bucket,
          key,
          data,
          contentLength,
          contentType,
          storageClass,
          maxBytes,
        })
        if (job.status === 'completed') {
          invalidateInsightsCache(conn)
        }
        const isTooLarge = job.errorCode === 'UPLOAD_TOO_LARGE'
        if (isTooLarge) {
          res.once('finish', () => req.destroy())
        }
        sendJson(
          res,
          job.status === 'completed' ? 200 : isTooLarge ? 413 : 500,
          {
            ok: job.status === 'completed',
            ...(isTooLarge ? { code: 'UPLOAD_TOO_LARGE', maxUploadBytes: maxBytes } : {}),
            ...(job.status !== 'completed' ? { error: job.error || 'Upload failed' } : {}),
            job,
          },
          isTooLarge ? { connection: 'close' } : undefined,
        )
        return
      }

      if (req.method === 'POST' && path === '/api/objects/tags') {
        const body = await readJsonBody(req)
        const bucket = String(body.bucket || '').trim()
        const key = String(body.key || '')
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'bucket and key are required' })
          return
        }
        if (
          body.tags !== undefined &&
          (!body.tags || typeof body.tags !== 'object' || Array.isArray(body.tags))
        ) {
          sendJson(res, 400, { error: 'tags must be an object' })
          return
        }
        const driver = getDriver(body.conn)
        await driver.setObjectTags(bucket, key, (body.tags || {}) as Record<string, string>)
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
              .filter(
                (it: unknown) =>
                  it &&
                  typeof it === 'object' &&
                  typeof (it as any).key === 'string' &&
                  (it as any).key,
              )
              .map((it: any) => ({
                key: String(it.key),
                ...(typeof it.versionId === 'string' && it.versionId
                  ? { versionId: it.versionId }
                  : {}),
              }))
          : Array.isArray(body.keys)
            ? body.keys
                .map((k: unknown) => String(k || ''))
                .filter(Boolean)
                .map((key: string) => ({ key }))
            : []
        if (items.length === 0) {
          sendJson(res, 400, { error: 'At least one object key is required' })
          return
        }
        const result = await driver.deleteObjects(bucket, items)
        invalidateInsightsCache(driver.id)
        sendJson(res, 200, result)
        return
      }

      // ── Space & Cost Analytics, Offline Inventory & Cloud Lakehouse ───────────────────────
      if (req.method === 'GET' && path === '/api/analytics/space') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const prefix = url.searchParams.get('prefix') || ''
        const rawMode = (url.searchParams.get('mode') || 'quick').toLowerCase()
        const mode: 'quick' | 'standard' | 'deep' =
          rawMode === 'deep' ? 'deep' : rawMode === 'standard' ? 'standard' : 'quick'
        const defaultMax = mode === 'deep' ? 40_000 : mode === 'standard' ? 15_000 : 5_000
        const maxObjects = safeInt(url.searchParams.get('maxObjects'), defaultMax, 100, 50_000)
        const force = url.searchParams.get('force') === '1'
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        const cacheKey = `space\0${driver.id}\0${bucket}\0${prefix}\0${mode}\0${maxObjects}`
        try {
          const { value: report, cached } = await runCachedInsight<SpaceAnalyticsReport>(
            cacheKey,
            force,
            res,
            async (signal) => {
              const [rep, invs] = await Promise.all([
                analyzeBucketSpace(driver, bucket, { prefix, maxObjects, mode, signal }),
                discoverBucketInventories(driver, bucket, signal).catch(() => []),
              ])
              return invs.length > 0 ? { ...rep, discoveredInventories: invs } : rep
            },
          )
          if (!res.writableEnded && !res.destroyed) sendJson(res, 200, { ...report, cached })
        } catch (err) {
          if (
            res.writableEnded ||
            res.destroyed ||
            (err instanceof Error && err.message === 'Scan aborted')
          ) {
            return
          }
          throw err
        }
        return
      }

      if (req.method === 'GET' && path === '/api/analytics/inventories') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        const ac = new AbortController()
        res.once('close', () => {
          if (!res.writableEnded) ac.abort()
        })
        try {
          const inventories = await discoverBucketInventories(driver, bucket, ac.signal)
          if (!res.writableEnded && !res.destroyed) sendJson(res, 200, { bucket, inventories })
        } catch (err) {
          if (
            res.writableEnded ||
            res.destroyed ||
            (err instanceof Error && err.message === 'Scan aborted')
          ) {
            return
          }
          throw err
        }
        return
      }

      if (req.method === 'GET' && path === '/api/analytics/inventory') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const inventoryBucket = url.searchParams.get('inventoryBucket') || undefined
        const key = url.searchParams.get('key') || ''
        const prefix = url.searchParams.get('prefix') || ''
        const maxRows = safeInt(url.searchParams.get('maxRows'), 500_000, 1000, 2_000_000)
        const force = url.searchParams.get('force') === '1'
        if (!bucket || !key) {
          sendJson(res, 400, { error: 'bucket and key (manifest.json or data file) are required' })
          return
        }
        const driver = getDriver(conn)
        const cacheKey = `inv\0${driver.id}\0${bucket}\0${inventoryBucket || bucket}\0${key}\0${prefix}\0${maxRows}`
        try {
          const { value: report, cached } = await runCachedInsight<SpaceAnalyticsReport>(
            cacheKey,
            force,
            res,
            (signal) =>
              analyzeBucketInventory(driver, bucket, key, {
                inventoryBucket,
                prefix,
                maxRows,
                signal,
              }),
          )
          if (!res.writableEnded && !res.destroyed) sendJson(res, 200, { ...report, cached })
        } catch (err) {
          if (
            res.writableEnded ||
            res.destroyed ||
            (err instanceof Error && err.message === 'Scan aborted')
          ) {
            return
          }
          if (err instanceof InventoryValidationError) {
            sendJson(res, 400, { error: err.message })
            return
          }
          throw err
        }
        return
      }

      if (req.method === 'GET' && path === '/api/lakehouse/inspect') {
        const conn = url.searchParams.get('conn') || undefined
        const bucket = url.searchParams.get('bucket') || ''
        const prefix = url.searchParams.get('prefix') || ''
        const maxDepth = safeInt(url.searchParams.get('maxDepth'), 3, 1, 5)
        const maxListCalls = safeInt(url.searchParams.get('maxListCalls'), 40, 5, 120)
        const force = url.searchParams.get('force') === '1'
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(conn)
        const cacheKey = `lakehouse\0${driver.id}\0${bucket}\0${prefix}\0${maxDepth}\0${maxListCalls}`
        try {
          const { value: result, cached } = await runCachedInsight<LakehouseInspectionResult>(
            cacheKey,
            force,
            res,
            (signal) =>
              inspectCloudLakehouseDetailed(driver, bucket, prefix, {
                maxDepth,
                maxListCalls,
                signal,
              }),
          )
          if (!res.writableEnded && !res.destroyed) {
            sendJson(res, 200, {
              bucket,
              prefix,
              tables: result.tables,
              apiCost: result.apiCost,
              scannedDirs: result.scannedDirs,
              scanTruncated: result.scanTruncated,
              cached,
            })
          }
        } catch (err) {
          if (
            res.writableEnded ||
            res.destroyed ||
            (err instanceof Error && err.message === 'Scan aborted')
          ) {
            return
          }
          throw err
        }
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
        const bucket = String(body.bucket || '').trim()
        const actionId = String(body.actionId || '').trim() as SafeFixActionId
        if (!bucket || !actionId) {
          sendJson(res, 400, { error: 'bucket and actionId are required' })
          return
        }
        const driver = getDriver(body.conn)
        const snap = await previewSafeFix(
          driver,
          bucket,
          actionId,
          body.corsRule ? { corsRule: body.corsRule as CorsRule } : undefined,
        )
        sendJson(res, 200, snap)
        return
      }

      if (req.method === 'POST' && path === '/api/ops/fix/apply') {
        const body = await readJsonBody(req)
        const snapshotId = String(body.snapshotId || '').trim()
        if (!snapshotId) {
          sendJson(res, 400, { error: 'snapshotId is required' })
          return
        }
        const driver = getDriver(body.conn)
        try {
          const snap = await applySafeFix(driver, snapshotId)
          sendJson(res, 200, { ok: true, snapshot: snap })
        } catch (err) {
          const msg = formatFriendlyError(err)
          if (/not found/i.test(msg)) sendJson(res, 404, { error: msg })
          else if (/belongs to connection/i.test(msg)) sendJson(res, 403, { error: msg })
          else if (/already(?: been)? applied|already rolled back/i.test(msg))
            sendJson(res, 409, { error: msg })
          else throw err
        }
        return
      }

      if (req.method === 'GET' && (path === '/api/ops/snapshots' || path === '/api/snapshots')) {
        sendJson(res, 200, {
          opsSnapshots: listOpsSnapshots(50),
          snapshots: listSnapshots(50),
        })
        return
      }

      const opsSnapGet = /^\/api\/ops\/snapshots\/([^/]+)$/.exec(path)
      if (req.method === 'GET' && opsSnapGet) {
        const snapId = safeDecodeURIComponent(opsSnapGet[1]!, 'snapshot ID')
        const snap = loadOpsSnapshot(snapId)
        if (!snap) {
          sendJson(res, 404, { error: `Snapshot "${snapId}" not found` })
          return
        }
        sendJson(res, 200, { snapshot: snap })
        return
      }

      const opsRb = /^\/api\/ops\/snapshots\/([^/]+)\/rollback$/.exec(path)
      if (req.method === 'POST' && opsRb) {
        const snapId = safeDecodeURIComponent(opsRb[1]!, 'snapshot ID')
        const body = await readJsonBody(req)
        const driver = getDriver(body.conn)
        try {
          const snap = await rollbackSafeFix(driver, snapId)
          sendJson(res, 200, { ok: true, snapshot: snap })
        } catch (err) {
          const msg = formatFriendlyError(err)
          if (/not found/i.test(msg)) sendJson(res, 404, { error: msg })
          else if (/belongs to connection/i.test(msg)) sendJson(res, 403, { error: msg })
          else if (/(?:not|never) applied|already rolled back/i.test(msg))
            sendJson(res, 409, { error: msg })
          else throw err
        }
        return
      }

      const legacyRb = /^\/api\/snapshots\/([^/]+)\/rollback$/.exec(path)
      if (req.method === 'POST' && legacyRb) {
        const snapId = safeDecodeURIComponent(legacyRb[1]!, 'snapshot ID')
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
        const bucket = String(body.bucket || '').trim()
        const items = Array.isArray(body.items) ? body.items : []
        if (!bucket || items.length === 0) {
          sendJson(res, 400, { error: 'bucket and at least one item are required' })
          return
        }
        const driver = getDriver(body.conn)
        const result = await restoreDeletedObjects(driver, bucket, items)
        invalidateInsightsCache(driver.id)
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && path === '/api/ops/cors-probe') {
        const body = await readJsonBody(req)
        const bucket = String(body.bucket || '').trim()
        if (!bucket) {
          sendJson(res, 400, { error: 'bucket is required' })
          return
        }
        const driver = getDriver(body.conn)
        const origin = String(body.origin || 'https://app.example.com')
        const method = String(body.method || 'GET').toUpperCase()
        try {
          const result = await probeCors(driver, bucket, {
            url: typeof body.url === 'string' ? body.url : undefined,
            key: typeof body.key === 'string' ? body.key : undefined,
            origin,
            method,
            requestHeaders: Array.isArray(body.requestHeaders)
              ? body.requestHeaders.map(String)
              : undefined,
          })
          sendJson(res, 200, result)
        } catch (err) {
          const msg = formatFriendlyError(err)
          if (/Blocked|Invalid CORS probe URL|only http:\/\/ or https:\/\//i.test(msg)) {
            sendJson(res, 400, {
              error: msg,
              allowed: false,
              mode: 'live-http',
              targetUrl: typeof body.url === 'string' ? body.url : '',
              origin,
              method,
              responseHeaders: {},
              diagnosis: msg,
            })
            return
          }
          throw err
        }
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
        res.on('error', () => {})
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
        const sourceBucket = String(body.sourceBucket || '').trim()
        const destBucket = String(body.destBucket || '').trim()
        const sourceKeys = Array.isArray(body.sourceKeys)
          ? body.sourceKeys.map((k: unknown) => String(k || '')).filter(Boolean)
          : []
        if (!sourceBucket || !destBucket || sourceKeys.length === 0) {
          sendJson(res, 400, { error: 'sourceBucket, destBucket, and sourceKeys are required' })
          return
        }
        const destConn = String(body.destConn || body.sourceConn || 'sandbox')
        const job = transferManager.startCrossCloudCopy({
          sourceConnectionId: String(body.sourceConn || 'sandbox'),
          sourceBucket,
          sourceKeys,
          destConnectionId: destConn,
          destBucket,
          destPrefix: typeof body.destPrefix === 'string' ? body.destPrefix : '',
          storageClass:
            typeof body.storageClass === 'string' && body.storageClass
              ? body.storageClass
              : undefined,
        })
        invalidateInsightsCache(destConn)
        sendJson(res, 200, { ok: true, job })
        return
      }

      if (req.method === 'POST' && path === '/api/transfers/sync') {
        const body = await readJsonBody(req)
        const sourceBucket = String(body.sourceBucket || '').trim()
        const destBucket = String(body.destBucket || '').trim()
        if (!sourceBucket || !destBucket) {
          sendJson(res, 400, { error: 'sourceBucket and destBucket are required' })
          return
        }
        const destConn = String(body.destConn || body.sourceConn || 'sandbox')
        const job = transferManager.startPrefixSync({
          sourceConnectionId: String(body.sourceConn || 'sandbox'),
          sourceBucket,
          sourcePrefix: String(body.sourcePrefix || ''),
          destConnectionId: destConn,
          destBucket,
          destPrefix: String(body.destPrefix || ''),
          storageClass:
            typeof body.storageClass === 'string' && body.storageClass
              ? body.storageClass
              : undefined,
        })
        invalidateInsightsCache(destConn)
        sendJson(res, 200, { ok: true, job })
        return
      }

      if (req.method === 'POST' && path === '/api/transfers/storage-class') {
        const body = await readJsonBody(req)
        const bucket = String(body.bucket || '').trim()
        const keys = Array.isArray(body.keys)
          ? body.keys.map((k: unknown) => String(k || '')).filter(Boolean)
          : []
        if (!bucket || keys.length === 0) {
          sendJson(res, 400, { error: 'bucket and keys are required' })
          return
        }
        const connId = String(body.conn || 'sandbox')
        const job = transferManager.startBatchStorageClass({
          connectionId: connId,
          bucket,
          keys,
          storageClass: String(body.storageClass || 'STANDARD_IA'),
        })
        invalidateInsightsCache(connId)
        sendJson(res, 200, { ok: true, job })
        return
      }

      const txCancel = /^\/api\/transfers\/([^/]+)\/cancel$/.exec(path)
      if (req.method === 'POST' && txCancel) {
        sendJson(res, 200, {
          cancelled: transferManager.cancelJob(
            safeDecodeURIComponent(txCancel[1]!, 'transfer job ID'),
          ),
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
        const rawProvider = String(body.provider || 'compatible')
        if (!['anthropic', 'openai', 'gemini', 'compatible'].includes(rawProvider)) {
          sendJson(res, 400, { error: `Unsupported model provider "${rawProvider}"` })
          return
        }
        const provider = rawProvider as ProviderName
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
        const autoUpdateCheck =
          typeof body.autoUpdateCheck === 'boolean' ? body.autoUpdateCheck : undefined

        if (
          provider ||
          model ||
          apiKey !== undefined ||
          baseUrl !== undefined ||
          autoUpdateCheck !== undefined
        ) {
          const patch: Parameters<typeof updateUserConfig>[0] = {}
          if (provider) {
            patch.provider = provider
            if (!model) {
              currentModel = undefined
            }
          }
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
          if (autoUpdateCheck !== undefined) {
            patch.autoUpdateCheck = autoUpdateCheck
            if (!autoUpdateCheck) updateCheckCache = null
          }
          updateUserConfig(patch)
        }
        const parsed = parseModelSpec(currentModel)
        const disabledByEnv = isUpdateCheckDisabledByEnv()
        sendJson(res, 200, {
          ok: true,
          mode: currentMode,
          model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
          configured: hasConfiguredModel(currentModel),
          autoUpdateCheck: !disabledByEnv && readUserConfig().autoUpdateCheck === true,
          updateCheckDisabledByEnv: disabledByEnv,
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
        const id = safeDecodeURIComponent(sessMatch[1]!, 'session ID')
        if (req.method === 'GET') {
          const data = loadSession(id)
          if (!data) {
            sendJson(res, 404, { error: 'Session not found' })
            return
          }
          // Reconstruct structured Action Cards for persisted tool calls so session reload restores full UI
          const callInputs = new Map<string, { toolName: string; input: unknown }>()
          const cardsByCallId: Record<string, AgentActionCard[]> = {}
          for (const msg of data.messages) {
            if (!Array.isArray(msg.content)) continue
            for (const part of msg.content as Array<Record<string, unknown>>) {
              if (part.type === 'tool-call' && typeof part.toolCallId === 'string') {
                callInputs.set(part.toolCallId, {
                  toolName: String(part.toolName || ''),
                  input: part.input ?? part.args,
                })
              } else if (part.type === 'tool-result' && typeof part.toolCallId === 'string') {
                const outObj =
                  part.output && typeof part.output === 'object'
                    ? (part.output as Record<string, unknown>)
                    : null
                const outType = outObj ? String(outObj.type || '') : ''
                if (
                  outType === 'error-text' ||
                  outType === 'error-json' ||
                  outType === 'execution-denied'
                ) {
                  continue
                }
                const meta = callInputs.get(part.toolCallId)
                const toolName = String(part.toolName || meta?.toolName || '')
                const rawOut =
                  outObj && 'value' in outObj ? outObj.value : (part.output ?? part.result)
                const cards = extractActionCardsFromToolResult(
                  part.toolCallId,
                  toolName,
                  meta?.input,
                  rawOut,
                )
                if (cards.length > 0) cardsByCallId[part.toolCallId] = cards
              }
            }
          }
          sendJson(res, 200, { ...data, cardsByCallId })
          return
        }
        if (req.method === 'DELETE') {
          sendJson(res, 200, { deleted: deleteSession(id) })
          return
        }
      }

      if (req.method === 'POST' && path === '/api/approve') {
        const body = await readJsonBody(req)
        const id = String(body.id || '').trim()
        const rawDecision = String(body.decision || 'deny')
        if (!id) {
          sendJson(res, 400, { error: 'Approval id is required' })
          return
        }
        if (!['allow-once', 'allow-session', 'deny'].includes(rawDecision)) {
          sendJson(res, 400, { error: `Invalid approval decision "${rawDecision}"` })
          return
        }
        const decision = rawDecision as ApprovalDecision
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

        // Build ephemeral Workbench UI focus context (injected via system prompt, never polluting persisted user JSONL)
        const rawWb =
          body.workbenchContext &&
          typeof body.workbenchContext === 'object' &&
          !Array.isArray(body.workbenchContext)
            ? (body.workbenchContext as Record<string, unknown>)
            : undefined
        const cleanCtxStr = (v: unknown, maxLen = 512): string | undefined => {
          if (typeof v !== 'string') return undefined
          const cleaned = v
            .replace(/[\r\n\0]+/g, ' ')
            .replace(/[\]"]/g, '')
            .trim()
            .slice(0, maxLen)
          return cleaned || undefined
        }
        const wbBucket = cleanCtxStr(rawWb?.bucket, 128)
        const wbConn = cleanCtxStr(rawWb?.conn, 128) || 'sandbox'
        const wbPrefix = cleanCtxStr(rawWb?.prefix, 512) || ''
        const wbTab = cleanCtxStr(rawWb?.activeTab, 64) || 'objects'
        const wbInspectedKey = cleanCtxStr(rawWb?.inspectedKey, 1024)
        const wbSelectedKeys = Array.isArray(rawWb?.selectedKeys)
          ? rawWb.selectedKeys
              .filter((k): k is string => typeof k === 'string')
              .map((k) => cleanCtxStr(k, 1024))
              .filter((k): k is string => Boolean(k))
              .slice(0, 10)
          : []
        let wbProvider = ''
        try {
          wbProvider = getDriver(wbConn).provider
        } catch {
          // ignore unknown connection
        }
        const ctxLines = wbBucket
          ? [
              `- active_connection: ${wbConn}${wbProvider ? ` (${wbProvider})` : ''}`,
              `- active_bucket: ${wbBucket}`,
              `- active_prefix: ${wbPrefix || '(root)'}`,
              `- active_tab: ${wbTab}`,
              ...(wbInspectedKey ? [`- currently_inspecting_object: ${wbInspectedKey}`] : []),
              ...(wbSelectedKeys.length > 0
                ? [
                    `- selected_objects (${wbSelectedKeys.length}): ${JSON.stringify(wbSelectedKeys)}`,
                  ]
                : []),
            ]
          : []
        const workbenchContext = ctxLines.length > 0 ? ctxLines.join('\n') : undefined

        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        const steerOnly = Boolean(body.steerOnly)
        if (steerOnly) {
          if (!sessionId || !activeTurns.has(sessionId)) {
            sendJson(res, 409, { steered: false, error: 'No active turn to steer' })
            return
          }
          activeTurns.get(sessionId)!.steerQueue.push(rawPrompt)
          sendJson(res, 202, { steered: true, sessionId })
          return
        }

        const session =
          (sessionId ? loadSession(sessionId) : null) ??
          createSession(opts.cwd, rawPrompt.slice(0, 60), currentModel)

        if (activeTurns.has(session.meta.id)) {
          activeTurns.get(session.meta.id)!.steerQueue.push(rawPrompt)
          sendJson(res, 202, { steered: true, sessionId: session.meta.id })
          return
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        res.on('error', () => {})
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
              prompt: rawPrompt,
              workbenchContext,
              cwd: opts.cwd,
              mode: currentMode,
              model: opts.testModel,
              modelSpec: currentModel,
              gate: turnGate,
              signal: ac.signal,
              extraTools: mcp.tools,
              steerQueue,
              onMutationApplied: (info) => {
                invalidateInsightsCache(info.connectionId)
              },
              onEvent: (ev) => {
                if (ev.type === 'done' || ev.type === 'error') return
                sendEvent(ev.type, ev)
              },
              prompter,
            }),
          )
          const unconsumedSteers = steerQueue
            .splice(0, steerQueue.length)
            .map((s) => s.trim())
            .filter(Boolean)
          sendEvent('done', {
            sessionId: session.meta.id,
            ...result,
            ...(unconsumedSteers.length > 0 ? { unconsumedSteers } : {}),
          })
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
        const status = err instanceof HttpError ? err.status : 500
        sendJson(res, status, { error: formatFriendlyError(err) })
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 7420, host, () => {
      server.off('error', reject)
      resolveListen()
    })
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

  const onTransferSettled = (job: TransferJob) => {
    const isTerminal =
      job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'
    if (isTerminal && (job.status === 'completed' || job.itemsDone > 0)) {
      invalidateInsightsCache()
    }
  }
  transferManager.on('update', onTransferSettled)

  return {
    url: `http://${urlHost}:${actualPort}`,
    token,
    close: async () => {
      transferManager.off('update', onTransferSettled)
      for (const closeStream of [...sseClosers]) closeStream()
      for (const { ac } of activeTurns.values()) ac.abort('shutdown')
      for (const { ac } of insightsInFlight.values()) ac.abort('shutdown')
      insightsInFlight.clear()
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
