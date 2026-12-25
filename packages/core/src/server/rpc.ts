/**
 * Local Headless HTTP + SSE RPC Server.
 *
 * Binds strictly to 127.0.0.1 with bearer-token auth so thin clients
 * (Web Workbench, CLI remote mode, or a future Native Shell / NSH app)
 * can drive StorageAgentCore cleanly over a stable JSON/SSE contract.
 * Optionally serves static Web Workbench assets from `staticDir`.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import type { StorageAgentCore } from '../core.js'
import {
  type AccessRequestContext,
  type AccessStateSnapshot,
  diagnoseLiveAccess,
  evaluateAccess,
} from '../diagnose/access-graph.js'
import {
  analyzeCloudTrailEvents,
  type RawCloudTrailEvent,
  runLiveChangeForensics,
} from '../diagnose/change-forensics.js'
import { type LifecycleSimulationInput, simulateLifecycle } from '../diagnose/cost-sim.js'
import { renderFleetPostureMarkdown, runFleetPostureAudit } from '../diagnose/fleet-audit.js'
import { analyzeAccessLogAttribution } from '../diagnose/log-attribution.js'
import { diagnosePresignedUrl, runNetProbe } from '../diagnose/net-probe.js'
import type { LlmSettingsInput } from '../kernel/llm-settings.js'
import type { MemoryCategory, UpsertMemoryInput } from '../kernel/memory.js'
import { discoverLocalEnvironment } from '../kernel/onboarding.js'
import { createLlmClient, type LlmModelConfig } from '../kernel/providers.js'
import type { AddMcpServerInput } from '../mcp/client.js'
import { buildGitOpsPrBundle } from '../plans/iac-export.js'
import { assertBucketInScope, assertPrefixInScope } from '../security/scope.js'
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
        const llmSummary = core.llmSettings.getSummary()
        return sendJson(res, 200, {
          ok: true,
          version: '48.0.0',
          hasModel: Boolean(llmSummary.configured || options.defaultModel?.()),
          vaultBackend: core.vault.keyBackend,
          mcpServersCount: core.mcpClient.listServers().length,
          customSkillsCount: core.playbooks.list().filter((p) => p.source === 'user').length,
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

      // Day-0 Zero-Config Environment Discovery
      if (path === '/v1/onboarding/discover' && method === 'GET') {
        const probe = url.searchParams.get('probe') !== '0'
        return sendJson(res, 200, {
          discovered: await discoverLocalEnvironment({ probeNetwork: probe }),
        })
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
        if (body.kind === 'access_live') {
          const liveBody = body as unknown as {
            accountId?: string
            bucket?: string
            key?: string
            request?: Partial<AccessRequestContext>
          }
          if (!liveBody.bucket) return sendJson(res, 400, { error: 'bucket is required.' })
          return sendJson(
            res,
            200,
            await diagnoseLiveAccess(core.broker, {
              accountId: liveBody.accountId,
              bucket: liveBody.bucket,
              key: liveBody.key,
              request: liveBody.request ?? {},
              sessionId: 'rpc-access-live',
              actor: 'user',
            }),
          )
        }
        if (body.kind === 'change_forensics') {
          const cfBody = body as unknown as {
            accountId?: string
            bucket?: string
            lookbackHours?: number
            events?: RawCloudTrailEvent[]
          }
          const report = Array.isArray(cfBody.events)
            ? analyzeCloudTrailEvents(cfBody.events, {
                bucket: cfBody.bucket,
                lookbackHours: cfBody.lookbackHours,
              })
            : await runLiveChangeForensics(core.broker, {
                accountId: cfBody.accountId,
                bucket: cfBody.bucket,
                lookbackHours: cfBody.lookbackHours,
                sessionId: 'rpc-change-forensics',
                actor: 'user',
              })
          return sendJson(res, 200, report)
        }
        return sendJson(res, 400, { error: `Unknown diagnose kind "${String(body.kind)}".` })
      }

      // LLM Provider Config Center (Vault-sealed)
      if (path === '/v1/settings/llm' && method === 'GET') {
        return sendJson(res, 200, { settings: core.llmSettings.getSummary() })
      }
      if (path === '/v1/settings/llm' && method === 'POST') {
        const body = (await readJson(req)) as LlmSettingsInput
        return sendJson(res, 200, { settings: core.llmSettings.save(body) })
      }
      if (path === '/v1/settings/llm' && method === 'DELETE') {
        core.llmSettings.clear()
        return sendJson(res, 200, { settings: core.llmSettings.getSummary() })
      }
      if (path === '/v1/settings/llm/test' && method === 'POST') {
        const body = (await readJson(req)) as Partial<LlmSettingsInput>
        const override = body.provider && body.modelId ? (body as LlmSettingsInput) : undefined
        return sendJson(res, 200, await core.llmSettings.testConnection(override))
      }

      // Persistent Topology & Compliance Exemption Memory
      if (path === '/v1/memory' && method === 'GET') {
        const accountId = url.searchParams.get('accountId') ?? undefined
        const bucket = url.searchParams.get('bucket') ?? undefined
        const category = (url.searchParams.get('category') as MemoryCategory | null) ?? undefined
        return sendJson(res, 200, {
          items: core.memory.list({ accountId, bucket, category }),
        })
      }
      if (path === '/v1/memory' && method === 'POST') {
        const body = (await readJson(req)) as UpsertMemoryInput
        return sendJson(res, 201, { item: core.memory.upsert(body) })
      }
      const memDelMatch = /^\/v1\/memory\/([^/]+)$/.exec(path)
      if (memDelMatch && method === 'DELETE') {
        const deleted = core.memory.remove(decodeURIComponent(memDelMatch[1]!))
        return sendJson(res, 200, { deleted })
      }

      // Visual Bucket / Object / Parquet Browser Endpoints
      if (path === '/v1/browse/buckets' && method === 'GET') {
        const accountId = url.searchParams.get('accountId') ?? undefined
        const resBuckets = (await core.broker.read({
          accountId,
          service: 's3',
          operation: 'ListBuckets',
          input: {},
          sessionId: 'rpc-browse',
          actor: 'user',
        })) as { Buckets?: Array<{ Name?: string; CreationDate?: string }> }
        return sendJson(res, 200, { buckets: resBuckets.Buckets ?? [] })
      }
      if (path === '/v1/browse/objects' && method === 'GET') {
        const accountId = url.searchParams.get('accountId') ?? undefined
        const bucket = url.searchParams.get('bucket') ?? ''
        const prefix = url.searchParams.get('prefix') ?? ''
        const maxKeys = Math.min(Number(url.searchParams.get('maxKeys') ?? 200), 1000)
        if (!bucket) return sendJson(res, 400, { error: 'bucket query param is required.' })
        const resList = (await core.broker.read({
          accountId,
          service: 's3',
          operation: 'ListObjectsV2',
          input: { Bucket: bucket, Prefix: prefix, Delimiter: '/', MaxKeys: maxKeys },
          sessionId: 'rpc-browse',
          actor: 'user',
        })) as {
          CommonPrefixes?: Array<{ Prefix?: string }>
          Contents?: Array<{
            Key?: string
            Size?: number
            LastModified?: string
            StorageClass?: string
            ETag?: string
          }>
          IsTruncated?: boolean
        }
        return sendJson(res, 200, {
          bucket,
          prefix,
          folders: (resList.CommonPrefixes ?? []).map((p) => p.Prefix ?? '').filter(Boolean),
          objects: (resList.Contents ?? [])
            .filter((o) => o.Key && o.Key !== prefix)
            .map((o) => ({
              key: o.Key!,
              size: o.Size ?? 0,
              lastModified: o.LastModified ?? null,
              storageClass: o.StorageClass ?? 'STANDARD',
              etag: o.ETag ?? null,
            })),
          truncated: Boolean(resList.IsTruncated),
        })
      }
      if (path === '/v1/browse/object' && method === 'GET') {
        const accountId = url.searchParams.get('accountId') ?? undefined
        const bucket = url.searchParams.get('bucket') ?? ''
        const key = url.searchParams.get('key') ?? ''
        const preview = url.searchParams.get('preview') !== '0'
        if (!bucket || !key) {
          return sendJson(res, 400, { error: 'bucket and key query params are required.' })
        }
        const [head, acl, versions] = await Promise.all([
          core.broker
            .read({
              accountId,
              service: 's3',
              operation: 'HeadObject',
              input: { Bucket: bucket, Key: key },
              sessionId: 'rpc-browse',
              actor: 'user',
            })
            .catch(() => null),
          core.broker
            .read({
              accountId,
              service: 's3',
              operation: 'GetObjectAcl',
              input: { Bucket: bucket, Key: key },
              sessionId: 'rpc-browse',
              actor: 'user',
            })
            .catch(() => null),
          core.broker
            .read({
              accountId,
              service: 's3',
              operation: 'ListObjectVersions',
              input: { Bucket: bucket, Prefix: key, MaxKeys: 20 },
              sessionId: 'rpc-browse',
              actor: 'user',
            })
            .catch(() => null),
        ])

        let parquetPreview: {
          columns: string[]
          rows: Record<string, unknown>[]
          rowCount: number
        } | null = null
        let textPreview: string | null = null
        if (preview && /\.(parquet|pq)$/i.test(key)) {
          const tmpDir = mkdtempSync(join(core.artifacts.workspaceDir, 'pq-preview-'))
          try {
            const bytes = await core.broker.getObjectBytes({
              accountId,
              bucket,
              key,
              maxBytes: 16 * 1024 * 1024,
              sessionId: 'rpc-browse',
              actor: 'user',
            })
            const pqPath = join(tmpDir, 'preview.parquet')
            writeFileSync(pqPath, bytes)
            const escaped = pqPath.replaceAll("'", "''")
            const pqRes = await core.duckdb.query({
              sql: `SELECT * FROM read_parquet('${escaped}') LIMIT 25`,
              sessionId: 'rpc-browse',
              maxRows: 25,
            })
            parquetPreview = {
              columns: pqRes.columns,
              rows: pqRes.rows,
              rowCount: pqRes.rowCount,
            }
          } catch {
            parquetPreview = null
          } finally {
            rmSync(tmpDir, { recursive: true, force: true })
          }
        } else if (
          preview &&
          /\.(json|jsonl|ndjson|csv|tsv|txt|md|log|yaml|yml|xml|sql)$/i.test(key)
        ) {
          try {
            const bytes = await core.broker.getObjectBytes({
              accountId,
              bucket,
              key,
              maxBytes: 64 * 1024,
              sessionId: 'rpc-browse',
              actor: 'user',
            })
            textPreview = Buffer.from(bytes).toString('utf8').slice(0, 8000)
          } catch {
            textPreview = null
          }
        }

        return sendJson(res, 200, {
          bucket,
          key,
          head,
          acl,
          versions,
          parquetPreview,
          textPreview,
        })
      }

      // Controlled short-lived read-only S3 GetObject SigV4 Presigned URL generator (max 3600s)
      if (path === '/v1/browse/presign' && method === 'POST') {
        const body = (await readJson(req)) as {
          accountId?: string
          bucket?: string
          key?: string
          expiresInSeconds?: number
        }
        if (!body.bucket || !body.key) {
          return sendJson(res, 400, { error: 'bucket and key are required.' })
        }
        const acct = core.accounts.resolve(body.accountId)
        assertBucketInScope(acct.scope, body.bucket)
        assertPrefixInScope(acct.scope, body.key)
        const keys = await core.accounts.resolveEffectiveKeys(acct, false)
        if (!keys) {
          return sendJson(res, 400, {
            error: `Account "${acct.name}" does not have S3 signing keys available for SigV4 presigning.`,
          })
        }
        const expiresIn = Math.max(30, Math.min(Number(body.expiresInSeconds ?? 300), 3600))
        const signedUrl = buildSigV4PresignedGetUrl({
          endpoint: acct.endpoint || undefined,
          region: acct.region || 'us-east-1',
          forcePathStyle: acct.forcePathStyle,
          bucket: body.bucket,
          key: body.key,
          accessKeyId: keys.accessKeyId,
          secretAccessKey: keys.secretAccessKey,
          sessionToken: keys.sessionToken,
          expiresIn,
        })
        core.audit.record({
          sessionId: 'rpc-browse',
          accountId: acct.id,
          risk: 'L1',
          actor: 'user',
          action: 's3:PresignGetObject',
          target: `s3://${body.bucket}/${body.key}`,
          outcome: 'ok',
          detail: `expiresIn=${expiresIn}s`,
        })
        return sendJson(res, 200, {
          url: signedUrl,
          expiresInSeconds: expiresIn,
          diagnosis: diagnosePresignedUrl(signedUrl),
        })
      }

      // Clickable Evidence Drawer (`[1](#ev-<callId>)`)
      const evMatch = /^\/v1\/evidence\/([^/]+)\/([^/]+)$/.exec(path)
      if (evMatch && method === 'GET') {
        const sessionId = decodeURIComponent(evMatch[1]!)
        const callId = decodeURIComponent(evMatch[2]!)
        const offset = Number(url.searchParams.get('offset') ?? 0) || 0
        const length = Math.min(Number(url.searchParams.get('length') ?? 32_000) || 32_000, 128_000)
        const slice = core.artifacts.readEvidence(sessionId, callId, offset, length)
        return sendJson(res, 200, { sessionId, callId, ...slice })
      }

      // Playbooks, Dynamic Custom Skills & Workspace inspection
      if (path === '/v1/playbooks' && method === 'GET') {
        return sendJson(res, 200, {
          playbooks: core.playbooks
            .list()
            .map((p) => ({ name: p.name, description: p.description, source: p.source })),
        })
      }
      if (path === '/v1/skills' && method === 'GET') {
        return sendJson(res, 200, { skills: core.playbooks.list() })
      }
      if (path === '/v1/skills' && method === 'POST') {
        const body = (await readJson(req)) as { name: string; description?: string; body: string }
        const saved = core.playbooks.saveUserSkill(
          body.name,
          body.description ?? body.name,
          body.body ?? '',
        )
        return sendJson(res, 201, { skill: saved })
      }
      const skillDelMatch = /^\/v1\/skills\/([^/]+)$/.exec(path)
      if (skillDelMatch && method === 'DELETE') {
        const deleted = core.playbooks.deleteUserSkill(decodeURIComponent(skillDelMatch[1]!))
        return sendJson(res, 200, { deleted })
      }
      if (path === '/v1/workspace' && method === 'GET') {
        return sendJson(res, 200, { entries: core.artifacts.list('', 4) })
      }

      // Policy-Scoped External MCP Client Management
      if (path === '/v1/mcp/servers' && method === 'GET') {
        return sendJson(res, 200, {
          servers: core.mcpClient.listServers(),
          activeTools: core.mcpClient.getAgentTools().map((t) => ({
            name: t.name,
            description: t.schema.description,
            readOnly: t.readOnly,
          })),
        })
      }
      if (path === '/v1/mcp/servers' && method === 'POST') {
        const body = (await readJson(req)) as AddMcpServerInput & { autoSync?: boolean }
        const serverCfg = core.mcpClient.addServer(body)
        if (body.autoSync) {
          const synced = await core.mcpClient.syncServer(serverCfg.id)
          core.kernel.setExternalTools(core.mcpClient.getAgentTools())
          return sendJson(res, 201, { server: synced.server, tools: synced.tools })
        }
        return sendJson(res, 201, { server: serverCfg })
      }
      if (path === '/v1/mcp/sync' && method === 'POST') {
        return sendJson(res, 200, await core.syncExternalMcpTools())
      }
      const mcpSyncMatch = /^\/v1\/mcp\/servers\/([^/]+)\/sync$/.exec(path)
      if (mcpSyncMatch && method === 'POST') {
        const resSync = await core.mcpClient.syncServer(decodeURIComponent(mcpSyncMatch[1]!))
        core.kernel.setExternalTools(core.mcpClient.getAgentTools())
        return sendJson(res, 200, resSync)
      }
      const mcpDelMatch = /^\/v1\/mcp\/servers\/([^/]+)$/.exec(path)
      if (mcpDelMatch && method === 'DELETE') {
        const deleted = core.mcpClient.removeServer(decodeURIComponent(mcpDelMatch[1]!))
        core.kernel.setExternalTools(core.mcpClient.getAgentTools())
        return sendJson(res, 200, { deleted })
      }

      // Sessions, Mid-Turn Cancel/Steer, Fork, Traces & SSE Agent Turns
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
      const cancelMatch = /^\/v1\/sessions\/([^/]+)\/cancel$/.exec(path)
      if (cancelMatch && method === 'POST') {
        const sessionId = decodeURIComponent(cancelMatch[1]!)
        const body = (await readJson(req)) as { reason?: string }
        const cancelled = core.kernel.cancelTurn(sessionId, body.reason)
        return sendJson(res, 200, { cancelled })
      }
      const steerMatch = /^\/v1\/sessions\/([^/]+)\/steer$/.exec(path)
      if (steerMatch && method === 'POST') {
        const sessionId = decodeURIComponent(steerMatch[1]!)
        const body = (await readJson(req)) as { note?: string }
        if (!body.note?.trim()) return sendJson(res, 400, { error: 'note is required.' })
        const queued = core.kernel.steerTurn(sessionId, body.note)
        return sendJson(res, 200, { queued })
      }
      const forkMatch = /^\/v1\/sessions\/([^/]+)\/fork$/.exec(path)
      if (forkMatch && method === 'POST') {
        const sessionId = decodeURIComponent(forkMatch[1]!)
        const body = (await readJson(req)) as { upToMessageIndex?: number; title?: string }
        const session = core.kernel.forkSession(sessionId, body)
        return sendJson(res, 201, { session })
      }
      const tracesMatch = /^\/v1\/sessions\/([^/]+)\/traces$/.exec(path)
      if (tracesMatch && method === 'GET') {
        const sessionId = decodeURIComponent(tracesMatch[1]!)
        if (url.searchParams.get('format') === 'otel') {
          return sendJson(res, 200, core.telemetry.exportOtelJson(sessionId))
        }
        return sendJson(res, 200, { spans: core.telemetry.listBySession(sessionId) })
      }
      const turnMatch = /^\/v1\/sessions\/([^/]+)\/turns$/.exec(path)
      if (turnMatch && method === 'POST') {
        const sessionId = decodeURIComponent(turnMatch[1]!)
        const body = (await readJson(req)) as { prompt: string; model?: LlmModelConfig }
        const vaultClients = body.model ? null : core.llmSettings.resolveClients()
        const modelCfg = body.model ?? vaultClients?.config ?? options.defaultModel?.()
        if (!modelCfg) {
          return sendJson(res, 400, {
            error:
              'No LLM model configured. Configure one in Settings (LLM Config Center) or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY.',
          })
        }
        const primaryLlm = body.model
          ? createLlmClient(body.model)
          : (vaultClients?.primary ?? createLlmClient(modelCfg))
        const fastLlm = body.model ? undefined : vaultClients?.fast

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
            llm: primaryLlm,
            fastLlm,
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

      // L2 Change Plans (Out-of-Band Approval Surface + IaC Patch + GitOps PR + Read-After-Write Verify)
      if (path === '/v1/plans' && method === 'GET') {
        return sendJson(res, 200, { plans: core.plans.list() })
      }
      const planMatch =
        /^\/v1\/plans\/([^/]+)(?:\/(approve|reject|rollback|iac|gitops|verify))?$/.exec(path)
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
        if (action === 'gitops' && method === 'GET') {
          const plan = core.plans.get(id)
          if (!plan) return sendJson(res, 404, { error: 'Not found' })
          const format =
            url.searchParams.get('format') === 'cloudformation' ? 'cloudformation' : 'terraform'
          return sendJson(res, 200, buildGitOpsPrBundle(plan, format))
        }
        if (action === 'verify' && method === 'POST') {
          const plan = core.plans.get(id)
          if (!plan) return sendJson(res, 404, { error: 'Not found' })
          const checks: Array<{
            stepIndex: number
            operation: string
            bucket: string
            verified: boolean
            observed: unknown
            note: string
          }> = []
          for (const step of plan.steps) {
            const bucket = String(step.input.Bucket ?? '')
            const opKey = `${step.service}:${step.operation}`
            try {
              if (opKey === 's3:PutPublicAccessBlock' && bucket) {
                const live = (await core.broker.read({
                  accountId: plan.accountId,
                  service: 's3',
                  operation: 'GetPublicAccessBlock',
                  input: { Bucket: bucket },
                  sessionId: plan.sessionId,
                  actor: 'user',
                })) as { PublicAccessBlockConfiguration?: Record<string, unknown> }
                const desired = (step.input.PublicAccessBlockConfiguration ?? {}) as Record<
                  string,
                  unknown
                >
                const actual = live.PublicAccessBlockConfiguration ?? {}
                const verified = Object.entries(desired).every(([k, v]) => actual[k] === v)
                checks.push({
                  stepIndex: step.index,
                  operation: opKey,
                  bucket,
                  verified,
                  observed: actual,
                  note: verified
                    ? 'Live PublicAccessBlock matches applied plan.'
                    : 'Live PublicAccessBlock differs from applied plan.',
                })
              } else if (opKey === 's3:PutBucketVersioning' && bucket) {
                const live = (await core.broker.read({
                  accountId: plan.accountId,
                  service: 's3',
                  operation: 'GetBucketVersioning',
                  input: { Bucket: bucket },
                  sessionId: plan.sessionId,
                  actor: 'user',
                })) as { Status?: string }
                const want = (step.input.VersioningConfiguration as { Status?: string })?.Status
                const verified = !want || live.Status === want
                checks.push({
                  stepIndex: step.index,
                  operation: opKey,
                  bucket,
                  verified,
                  observed: live,
                  note: verified
                    ? `Versioning status is ${live.Status}.`
                    : `Expected ${want}, got ${live.Status}.`,
                })
              } else {
                checks.push({
                  stepIndex: step.index,
                  operation: opKey,
                  bucket,
                  verified: step.status === 'applied',
                  observed: step.result ?? null,
                  note: `Step status is ${step.status}.`,
                })
              }
            } catch (err) {
              checks.push({
                stepIndex: step.index,
                operation: opKey,
                bucket,
                verified: false,
                observed: null,
                note: err instanceof Error ? err.message : String(err),
              })
            }
          }
          const allVerified = checks.every((c) => c.verified)
          return sendJson(res, 200, { planId: plan.id, verified: allVerified, checks })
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

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function buildSigV4PresignedGetUrl(params: {
  endpoint?: string
  region: string
  forcePathStyle: boolean
  bucket: string
  key: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  expiresIn: number
}): string {
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`

  const encodedKey = params.key.replace(/^\/+/, '').split('/').map(encodeRfc3986).join('/')

  let origin: string
  let host: string
  let canonicalUri: string

  if (params.endpoint) {
    const parsed = new URL(params.endpoint)
    origin = `${parsed.protocol}//${parsed.host}`
    host = parsed.host
    const basePath = parsed.pathname.replace(/\/+$/, '')
    canonicalUri = `${basePath}/${encodeRfc3986(params.bucket)}/${encodedKey}`
  } else if (params.forcePathStyle) {
    host = `s3.${params.region}.amazonaws.com`
    origin = `https://${host}`
    canonicalUri = `/${encodeRfc3986(params.bucket)}/${encodedKey}`
  } else {
    host = `${params.bucket}.s3.${params.region}.amazonaws.com`
    origin = `https://${host}`
    canonicalUri = `/${encodedKey}`
  }

  const queryPairs: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${params.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(params.expiresIn)],
    ['X-Amz-SignedHeaders', 'host'],
  ]
  if (params.sessionToken) {
    queryPairs.push(['X-Amz-Security-Token', params.sessionToken])
  }
  queryPairs.sort((a, b) => a[0].localeCompare(b[0]))
  const canonicalQuery = queryPairs
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&')

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')

  const kDate = createHmac('sha256', `AWS4${params.secretAccessKey}`).update(dateStamp).digest()
  const kRegion = createHmac('sha256', kDate).update(params.region).digest()
  const kService = createHmac('sha256', kRegion).update('s3').digest()
  const kSigning = createHmac('sha256', kService).update('aws4_request').digest()
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  return `${origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`
}
