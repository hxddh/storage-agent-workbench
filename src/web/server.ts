/** The workbench: serves the UI and the local HTTP API behind one access token. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { generateText } from 'ai'
import { type AgentActionCard, cardsFromToolResult } from '../agent/cards.js'
import { runAgentTurn } from '../agent/loop.js'
import {
  explainModelError,
  hasConfiguredModel,
  modelAccess,
  type ProviderName,
  parseModelSpec,
  type ResolvedModel,
  resolveLanguageModel,
  verifyModelConnection,
  WORKBENCH_MODEL_PRESETS,
} from '../agent/model.js'
import { resumeOf, resumePrompt } from '../agent/task.js'
import { readBucket } from '../change/config.js'
import { parseIntent } from '../change/intent.js'
import { jobs, type TransferJob } from '../change/jobs.js'
import {
  applyChange,
  changeEvents,
  changeView,
  proposeChange,
  proposeGoal,
  proposePlan,
  proposeUndo,
  rejectChange,
} from '../change/kernel.js'
import { type Found, select } from '../change/select.js'
import { externalWriteCounter, getChange, listChanges, runningHere } from '../change/store.js'
import type { Change, ChangeOp } from '../change/types.js'
import { withScheme } from '../drivers/identify.js'
import { DOMAIN_NEEDS_BUCKET, isOssDomain } from '../drivers/oss.js'
import {
  ambientConnection,
  clearDriverCache,
  createDriverFromProfile,
  discoverAmbientConnections,
  getDriver,
  importDiscoveredConnection,
  listConnections,
  PROVIDER_CATALOG,
} from '../drivers/registry.js'
import {
  AUDIT_REPORT_SCRIPT_HASH,
  type AuditReport,
  renderAuditHtml,
  runAudit,
  runDemoAudit,
} from '../engine/audit.js'
import { checkConnection } from '../engine/checkup.js'
import { probeCors } from '../engine/cors.js'
import { scanDeletedObjects } from '../engine/deleted.js'
import { analyzeBucketInventory, discoverBucketInventories } from '../engine/inventory.js'
import { inspectCloudLakehouseDetailed } from '../engine/lakehouse.js'
import { previewObject } from '../engine/preview.js'
import { searchBucketObjects } from '../engine/search.js'
import { MAX_FOLDER_REQUESTS, readSpace } from '../engine/space.js'
import { queryCloudObjectSql } from '../engine/sql.js'
import { APP_VERSION } from '../generated/assets.js'
import { goalInput, parseGoal } from '../goals/input.js'
import { acceptNews, effectsOf, news } from '../goals/news.js'
import { affected, noteConnections, overview, refreshOverview } from '../goals/overview.js'
import { exceptionsFor, goalText } from '../goals/scope.js'
import { dismiss, getGoal, listGoals, placeOf } from '../goals/store.js'
import { dismissCode, findUnmanaged, unmanaged } from '../goals/unmanaged.js'
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  bucketFilter,
  learnAccounts,
  loadDenyRules,
  PermissionGate,
  SAFETY_MODES,
  type SafetyMode,
} from '../safety/policy.js'
import { registerRuntimeSecret } from '../safety/redact.js'
import {
  assertSafeCosEndpoint,
  assertSafeExternalUrl,
  isMetadataOrLinkLocalHost,
} from '../safety/url.js'
import { findLegacyHome } from '../state/db.js'
import {
  apiKeySlot,
  createSession,
  deleteSession,
  getMaxUploadBytes,
  listSessions,
  loadSession,
  probeEnvironment,
  readUserConfig,
  removeStorageProfile,
  type SessionData,
  type StorageProfile,
  setAmbientByDefault,
  setDefaultStorageProfile,
  updateUserConfig,
  upsertStorageProfile,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'
import { explainPresignedUrl } from '../storage/presigned.js'
import { writeZip } from '../storage/zip.js'
import { type ConnectedMcp, connectMcpServers } from '../tools/mcp.js'
import { queryKnown } from '../tools/query.js'
import {
  errorResponse,
  HttpError,
  openEvents,
  parseCookies,
  protect,
  readJson,
  sendJson,
  serveAsset,
  withIdleLimit,
} from './http.js'
import { ScanCache } from './scan-cache.js'
import {
  autoUpdateCheckEnabled,
  checkLatestRelease,
  updateCheckDisabledByEnv,
} from './update-check.js'

export interface WebServerOptions {
  cwd: string
  mode: SafetyMode
  modelSpec?: string
  host?: string
  port?: number
  token?: string
  /** Used only by tests. */
  testModel?: ResolvedModel
  uploadIdleMs?: number
}

/** An upload that receives nothing for this long is given up. A slow one may take as long as it needs. */
const UPLOAD_IDLE_MS = 120_000
/** As many rows as a table in the conversation shows. */
const TABLE_ROWS = 5_000
const MODEL_PROVIDERS = ['anthropic', 'openai', 'gemini', 'compatible'] as const
const STORAGE_PROVIDERS = ['aws', 'r2', 'oss', 'cos', 'bos', 'minio', 's3-compatible'] as const
const DEFAULT_REGION: Record<StorageProfile['provider'], string> = {
  aws: 'us-east-1',
  r2: 'auto',
  oss: 'oss-cn-hangzhou',
  cos: 'ap-guangzhou',
  bos: 'bj',
  minio: 'us-east-1',
  's3-compatible': 'us-east-1',
}

/**
 * Browsers share cookies between ports, so the name holds the port the browser uses. Otherwise a
 * second workbench would log out the first.
 */
const cookieName = (req: IncomingMessage) =>
  `sagent_auth_${/:(\d+)$/.exec(req.headers.host ?? '')?.[1] ?? '80'}`

/** Returned by a route that wrote the response itself. */
const DONE = Symbol('done')

interface Ctx {
  req: IncomingMessage
  res: ServerResponse
  query: URLSearchParams
  /** Decoded `:name` parts of the path. */
  params: string[]
  json: () => Promise<Record<string, unknown>>
}
type Handler = (c: Ctx) => unknown

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const optional = (v: unknown) => text(v) || undefined

/** Saves under this name. Old clients read the plain form, all others the one in UTF-8. */
const disposition = (name: string) =>
  `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`

function required(source: URLSearchParams | Record<string, unknown>, name: string): string {
  const raw = source instanceof URLSearchParams ? source.get(name) : source[name]
  // Object keys can start or end with spaces, so only emptiness is checked.
  if (typeof raw !== 'string' || !raw) throw new HttpError(400, `${name} is required`)
  return raw
}

function intParam(q: URLSearchParams, name: string, fallback: number, min: number, max: number) {
  const raw = q.get(name)
  if (raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`)
  }
  return n
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  const found = allowed.find((a) => a === value)
  if (!found) throw new HttpError(400, `${name} must be one of: ${allowed.join(', ')}`)
  return found
}

/** Indexes of plan steps to leave out. */
function stepIndexes(raw: unknown, name = 'drop'): number[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new HttpError(400, `${name} must be a list of step indexes`)
  }
  return raw as number[]
}

/** Goals in the flat form, which is what the form of the page fills in. */
function overviewView() {
  const { goals, ...rest } = overview()
  return {
    ...rest,
    goals: goals.map(({ goal, ...g }) => ({ id: goal.id, input: goalInput(goal), ...g })),
    unmanaged: unmanaged(),
    news: news(),
  }
}

/** Every bucket a change can write to, so that open pages reload the right ones. */
function placesOf(
  conn: string,
  bucket: string,
  op: ChangeOp,
): Array<{ conn: string; bucket: string }> {
  const all =
    op.kind === 'plan'
      ? op.steps.flatMap((s) => placesOf(s.connectionId, s.bucket, s.op))
      : op.kind === 'goal'
        ? []
        : [
            { conn, bucket },
            ...(op.kind === 'copy' || op.kind === 'move'
              ? [{ conn: op.destConnectionId, bucket: op.destBucket }]
              : []),
          ]
  return [...new Map(all.map((p) => [JSON.stringify(p), p])).values()]
}

function profileFrom(body: Record<string, unknown>): StorageProfile {
  const provider = oneOf(body.provider, STORAGE_PROVIDERS, 'provider')
  const name = text(body.name)
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(name)) {
    throw new HttpError(
      400,
      'The connection name must start with a letter or digit and use only letters, digits, spaces, dots, dashes or underscores (64 at most).',
    )
  }
  if (name.toLowerCase() === 'sandbox') {
    throw new HttpError(400, 'The name "sandbox" is reserved for the built-in demo.')
  }
  const profile: StorageProfile = {
    name,
    provider,
    region: text(body.region) || DEFAULT_REGION[provider],
    endpoint: withScheme(optional(body.endpoint)),
    accessKeyId: text(body.accessKeyId),
    secretAccessKey: text(body.secretAccessKey),
    sessionToken: optional(body.sessionToken),
    defaultBucket: optional(body.defaultBucket),
    forcePathStyle: typeof body.forcePathStyle === 'boolean' ? body.forcePathStyle : undefined,
  }
  if (!profile.endpoint && PROVIDER_CATALOG.some((p) => p.id === provider && p.requiresEndpoint)) {
    throw new HttpError(400, 'Enter the address of the server, for example http://127.0.0.1:9000.')
  }
  if (!profile.accessKeyId || !profile.secretAccessKey) {
    throw new HttpError(400, 'Access Key ID and Secret Access Key are required.')
  }
  if (profile.endpoint) {
    try {
      if (provider === 'cos') {
        assertSafeCosEndpoint(profile.endpoint, profile.region, profile.defaultBucket)
      } else {
        assertSafeExternalUrl(profile.endpoint, 'storage endpoint')
      }
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err))
    }
    if (provider === 'oss' && !profile.defaultBucket) {
      const host = URL.parse(profile.endpoint)?.hostname ?? ''
      if (isOssDomain(host)) throw new HttpError(400, DOMAIN_NEEDS_BUCKET)
    }
  }
  return profile
}

/** The view the person has open, as plain lines for the system prompt. */
function describeWorkbench(raw: unknown): { connection?: string; view?: string } {
  if (!raw || typeof raw !== 'object') return {}
  const wb = raw as Record<string, unknown>
  const quoted = (v: unknown) => JSON.stringify(String(v).slice(0, 1024))
  const named = text(wb.conn).toLowerCase()
  // It may have been removed in another window.
  const connection = listConnections().find((x) => x.id.toLowerCase() === named)?.id
  if (!connection) return {}
  const selected = Array.isArray(wb.selectedKeys) ? wb.selectedKeys : []
  const view = [
    `connection: ${quoted(connection)}`,
    `view: ${quoted(wb.activeTab || 'home')}`,
    ...(text(wb.bucket)
      ? [`bucket: ${quoted(wb.bucket)}`, `prefix: ${quoted(wb.prefix || '')}`]
      : ['bucket: none is open']),
    ...(text(wb.inspectedKey) ? [`open object: ${quoted(wb.inspectedKey)}`] : []),
    ...(selected.length > 0
      ? [
          `selected: ${selected.length} object(s)${selected.length > 10 ? ', first 10' : ''}: ${selected.slice(0, 10).map(quoted).join(', ')}`,
        ]
      : []),
  ].join('\n')
  return { connection, view }
}

/** Rows chosen in a table come before what the person wrote. */
const titleOf = (prompt: string) =>
  prompt.split('[End of the chosen rows]').at(-1)!.trim().slice(0, 60)

/** Rebuilds the cards of past tool calls so a reopened session looks like it did live. */
function sessionCards(data: SessionData): Record<string, AgentActionCard[]> {
  const inputs = new Map<string, unknown>()
  const cards: Record<string, AgentActionCard[]> = {}
  for (const m of data.messages) {
    if (typeof m.content === 'string') continue
    for (const part of m.content) {
      if (part.type === 'tool-call') inputs.set(part.toolCallId, part.input)
      if (part.type !== 'tool-result' || part.output.type !== 'text') continue
      const found = cardsFromToolResult(
        part.toolName,
        inputs.get(part.toolCallId),
        part.output.value,
      )
      if (found.length > 0) cards[part.toolCallId] = found
    }
  }
  return cards
}

export async function startWebServer(opts: WebServerOptions): Promise<{
  url: string
  token: string
  close: () => Promise<void>
}> {
  const host = opts.host ?? '127.0.0.1'
  const token = opts.token || randomBytes(24).toString('hex')
  registerRuntimeSecret(token)
  const tokenHash = createHash('sha256').update(token).digest()
  noteConnections()
  let port = opts.port ?? 7420

  let mode: SafetyMode = opts.mode
  let modelSpec = opts.modelSpec
  // Fail at startup, not in the middle of a conversation, if the user's deny rules are broken.
  new PermissionGate(mode)

  const matches = (candidate: string) =>
    timingSafeEqual(createHash('sha256').update(candidate).digest(), tokenHash)

  /** The page's own address, which behind a forwarded port differs from the one we listen on. */
  const sameOrigin = (req: IncomingMessage): boolean => {
    const { origin } = req.headers
    if (!origin) return true
    try {
      const u = new URL(origin)
      if (u.protocol === 'tauri:') return u.hostname === 'localhost'
      if (u.host !== req.headers.host) return false
      const normalizedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
      return (
        host === '0.0.0.0' ||
        host === '::' ||
        ['127.0.0.1', 'localhost', '[::1]', host, normalizedHost].includes(u.hostname)
      )
    } catch {
      return false
    }
  }

  const authorised = (req: IncomingMessage): boolean => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
    if (bearer && matches(bearer[1]!.trim())) return true
    const cookie = parseCookies(req.headers.cookie)[cookieName(req)]
    if (!cookie || !matches(cookie)) return false
    return req.method === 'GET' || req.method === 'HEAD' || sameOrigin(req)
  }
  const authCookie = (req: IncomingMessage) =>
    `${cookieName(req)}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`

  const scans = new ScanCache()
  const audits = new Map<string, AuditReport>()
  const approvals = new Map<string, (answer: ApprovalAnswer) => void>()
  const turns = new Map<
    string,
    { abort: AbortController; steerQueue: string[]; context?: string; connection?: string }
  >()
  const grants = new Map<string, Set<string>>()
  const streams = new Set<() => void>()
  const turnGate = new AsyncLocalStorage<PermissionGate>()

  let mcp: ConnectedMcp = { tools: {}, names: [], problems: [], close: async () => {} }
  let mcpReady: Promise<void> = Promise.resolve()

  const onChange = (change: Change) => {
    if (change.status !== 'pending' && change.status !== 'rejected') scans.clear()
  }
  changeEvents.on('change', onChange)
  // The page says which AWS credentials it found, and uses them only after a person added them.
  setAmbientByDefault(false)

  const modelState = () => {
    const parsed = parseModelSpec(modelSpec)
    const access = parsed && modelAccess(parsed.provider)
    return {
      mode,
      /** What is really in effect, for the settings form. Never the key itself. */
      modelSettings: parsed && {
        provider: parsed.provider,
        model: parsed.modelId,
        baseUrl: access!.baseUrl,
        keySource: access!.keySource,
      },
      /** `<provider>` or `<provider> <origin>` for every saved key. */
      savedKeys: Object.keys(readUserConfig().apiKeys ?? {}),
      model: parsed ? `${parsed.provider}/${parsed.modelId}` : null,
      configured: Boolean(opts.testModel) || hasConfiguredModel(modelSpec),
      autoUpdateCheck: autoUpdateCheckEnabled(),
      updateCheckDisabledByEnv: updateCheckDisabledByEnv(),
    }
  }

  /** Stops the read when the browser goes away. */
  const untilClosed = (res: ServerResponse): AbortSignal => {
    const abort = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) abort.abort(new Error('The client went away'))
    })
    return abort.signal
  }

  const scan = async <T extends object>(
    c: Ctx,
    key: string[],
    work: (signal: AbortSignal) => Promise<T>,
  ) => {
    const { value, readAt } = await scans.get(
      JSON.stringify(key),
      { force: c.query.get('force') === '1', res: c.res },
      work,
    )
    return { ...value, readAt }
  }

  const apply = async (id: string, confirmed: boolean, drop?: number[]) =>
    changeView(await applyChange(id, { confirmed, background: true, drop }))

  const chat: Handler = async (c) => {
    const body = await c.json()
    const wantedId = text(body.sessionId)
    const running = turns.get(wantedId)
    if (body.resume === true && running) throw new HttpError(409, 'The task is already going on.')
    const loaded = wantedId ? loadSession(wantedId) : null
    if (wantedId && !loaded) throw new HttpError(404, 'Session not found')
    if (body.resume === true && !(loaded && resumeOf(loaded)?.ready)) {
      throw new HttpError(409, 'There is nothing to go on with.')
    }
    const prompt = body.resume === true ? resumePrompt(loaded!) : text(body.prompt)
    if (!prompt) throw new HttpError(400, 'prompt is required')
    if (running) {
      // The person may have moved to another bucket since the turn began.
      const { view, connection } = describeWorkbench(body.workbenchContext)
      const moved =
        connection === running.connection
          ? ''
          : `\nTools that name no connection still use ${JSON.stringify(running.connection ?? 'the default one')} until this answer is finished. Name the one you mean.`
      running.steerQueue.push(
        view && view !== running.context
          ? `[The workbench now shows]\n${view}${moved}\n\n${prompt}`
          : prompt,
      )
      sendJson(c.res, 202, { steered: true, sessionId: wantedId })
      return DONE
    }
    if (body.steerOnly) throw new HttpError(409, 'No active turn to steer', { steered: false })
    // What Settings show, even if the session was started with another model.
    const spec = modelState().model ?? undefined
    const session = loaded ?? createSession(opts.cwd, titleOf(prompt), spec)
    const { id } = session.meta

    const abort = new AbortController()
    const steerQueue: string[] = []
    const { connection, view: context } = describeWorkbench(body.workbenchContext)
    turns.set(id, { abort, steerQueue, context, connection })
    const send = openEvents(c.res)
    send('session', { sessionId: id, title: session.meta.title })
    c.res.on('close', () => {
      if (!c.res.writableEnded) abort.abort(new Error('The client went away'))
    })

    const prompter = (req: ApprovalRequest) =>
      new Promise<ApprovalAnswer>((resolve) => {
        const settle = (answer: ApprovalAnswer) => {
          approvals.delete(req.id)
          abort.signal.removeEventListener('abort', cancel)
          changeEvents.off('change', decidedElsewhere)
          resolve(answer)
        }
        const cancel = () => settle('dismissed')
        const decidedElsewhere = (change: Change) => {
          if (change.id === req.change?.id && change.status !== 'pending') settle('deny')
        }
        if (abort.signal.aborted) return resolve('dismissed')
        approvals.set(req.id, settle)
        abort.signal.addEventListener('abort', cancel, { once: true })
        changeEvents.on('change', decidedElsewhere)
        send('approval_request', req)
      })
    if (!grants.has(id)) grants.set(id, new Set())

    try {
      const gate = new PermissionGate(mode, prompter, grants.get(id))
      await mcpReady
      const result = await turnGate.run(gate, () =>
        runAgentTurn({
          session,
          prompt,
          workbenchContext: context,
          connection,
          showsTables: true,
          cwd: opts.cwd,
          mode,
          model: opts.testModel,
          modelSpec: spec,
          gate,
          signal: abort.signal,
          extraTools: mcp.tools,
          steerQueue,
          onEvent: (ev) => send(ev.type, ev),
        }),
      )
      // The page resends these with the context each was typed in.
      send('done', {
        sessionId: id,
        ...result,
        resume: resumeOf(session),
        unconsumedSteers: steerQueue.splice(0).length,
      })
    } catch (err) {
      const why = new Error(await explainModelError(err, spec))
      send('error', { message: errorResponse(why).body.error, resume: resumeOf(session) })
    } finally {
      turns.delete(id)
      if (!c.res.writableEnded) c.res.end()
    }
    return DONE
  }

  /** What was chosen for a download, for the address the browser then opens. */
  const zips = new Map<
    string,
    {
      conn?: string
      bucket: string
      base: string
      name: string
      found: Found[]
      zh: boolean
      until: number
    }
  >()

  const routes: Array<[method: string, path: string, handler: Handler]> = [
    // ── State and connections ───────────────────────────────────────────────────────────
    [
      'GET',
      '/api/state',
      async () => {
        await mcpReady
        const connections = listConnections()
        const legacyHome = connections.length === 1 ? findLegacyHome() : undefined
        return {
          version: APP_VERSION,
          cwd: opts.cwd,
          ...modelState(),
          maxUploadBytes: getMaxUploadBytes(),
          sandboxMaxUploadBytes: getMaxUploadBytes('sandbox'),
          connections,
          ambient: ambientConnection(),
          /** Data of an older version exists and is not read. Tell the person to connect again. */
          ...(legacyHome ? { legacyHome } : {}),
          providerCatalog: PROVIDER_CATALOG,
          modelPresets: WORKBENCH_MODEL_PRESETS,
          env: probeEnvironment(opts.cwd),
          skills: listSkillSummaries(opts.cwd),
          sessions: listSessions(30),
          pendingChanges: listChanges({ limit: 200 }).filter((x) => x.status === 'pending').length,
          transfers: jobs.list(30),
          mcpServers: mcp.names,
          mcpProblems: mcp.problems,
        }
      },
    ],
    ['GET', '/api/update-check', (c) => checkLatestRelease(c.query.get('manual') === '1')],
    [
      'GET',
      '/api/connections/discover',
      () => ({
        discovered: discoverAmbientConnections().map(
          ({ source, suggestedName, provider, region, endpoint, detail }) => ({
            source,
            suggestedName,
            provider,
            region,
            endpoint,
            detail,
          }),
        ),
      }),
    ],
    [
      'POST',
      '/api/connections/import',
      async (c) => {
        const name = required(await c.json(), 'suggestedName')
        const match = discoverAmbientConnections().find((d) => d.suggestedName === name)
        if (!match) throw new HttpError(404, `No credentials named "${name}" were found.`)
        importDiscoveredConnection(match)
        scans.clear()
        return { ok: true, connections: listConnections() }
      },
    ],
    [
      'POST',
      '/api/connections/test',
      async (c) => createDriverFromProfile(profileFrom(await c.json())).testConnection(),
    ],
    [
      'POST',
      '/api/connections',
      async (c) => {
        const body = await c.json()
        const profile = profileFrom(body)
        const exists = listConnections().some(
          (x) => x.name.toLowerCase() === profile.name.toLowerCase(),
        )
        if (exists && body.replace !== true) {
          throw new HttpError(409, `A connection named "${profile.name}" already exists.`, {
            code: 'exists',
          })
        }
        upsertStorageProfile(profile)
        clearDriverCache(profile.name)
        scans.clear()
        return { ok: true, id: profile.name, connections: listConnections() }
      },
    ],
    [
      'POST',
      '/api/connections/:id/default',
      ({ params: [id] }) => {
        if (!setDefaultStorageProfile(id!)) {
          throw new HttpError(404, `Connection "${id}" not found.`)
        }
        return { ok: true, connections: listConnections() }
      },
    ],
    [
      'DELETE',
      '/api/connections/:id',
      ({ params: [id] }) => {
        if (!removeStorageProfile(id!)) throw new HttpError(404, `Connection "${id}" not found.`)
        clearDriverCache(id)
        scans.clear()
        return { deleted: true, connections: listConnections() }
      },
    ],

    [
      'GET',
      '/api/connections/:id/checkup',
      ({ params: [id], query }) => checkConnection(getDriver(id), query.get('bucket') ?? undefined),
    ],

    // ── Reads ───────────────────────────────────────────────────────────────────────────
    [
      'GET',
      '/api/buckets',
      async ({ query }) => {
        const driver = getDriver(query.get('conn') ?? undefined)
        const buckets = await driver.listBuckets()
        return { connectionId: driver.id, provider: driver.provider, buckets }
      },
    ],
    [
      'GET',
      '/api/governance',
      ({ query }) =>
        readBucket(getDriver(query.get('conn') ?? undefined), required(query, 'bucket')),
    ],
    [
      'GET',
      '/api/objects',
      ({ query }) =>
        getDriver(query.get('conn') ?? undefined).listObjects(required(query, 'bucket'), {
          prefix: query.get('prefix') ?? '',
          delimiter: '/',
          cursor: query.get('cursor') || undefined,
          maxKeys: intParam(query, 'maxKeys', 500, 1, 1000),
        }),
    ],
    [
      'GET',
      '/api/objects/search',
      async (c) => {
        const prefix = c.query.get('prefix') ?? ''
        const query = required(c.query, 'q').trim()
        const found = await searchBucketObjects(
          getDriver(c.query.get('conn') ?? undefined),
          required(c.query, 'bucket'),
          {
            prefix,
            query,
            limit: intParam(c.query, 'limit', 500, 1, 1000),
            maxScan: intParam(c.query, 'maxScan', 20_000, 100, 50_000),
            signal: untilClosed(c.res),
          },
        )
        return {
          ...found,
          objects: found.objects.map((o) => ({ ...o, name: o.key.slice(prefix.length) || o.key })),
        }
      },
    ],
    [
      'GET',
      '/api/objects/stat',
      async ({ query }) => {
        const driver = getDriver(query.get('conn') ?? undefined)
        const bucket = required(query, 'bucket')
        const key = required(query, 'key')
        const [stat, page] = await Promise.all([
          driver.statObject(bucket, key),
          driver
            .listObjectVersions(bucket, { prefix: key, maxKeys: 50 })
            .catch((err) => ({ unreadable: String(errorResponse(err).body.error) })),
        ])
        if ('unreadable' in page) {
          return { stat, versions: [], versionsUnreadable: page.unreadable }
        }
        return {
          stat,
          versions: page.versions.filter((v) => v.key === key),
          versionsTruncated: page.truncated && page.versions.at(-1)?.key === key,
        }
      },
    ],
    [
      'GET',
      '/api/objects/preview',
      ({ query }) =>
        previewObject(
          getDriver(query.get('conn') ?? undefined),
          required(query, 'bucket'),
          required(query, 'key'),
          { maxRows: intParam(query, 'maxRows', 100, 1, 1000) },
        ),
    ],
    [
      'GET',
      '/api/objects/download',
      async ({ query, req, res }) => {
        const driver = getDriver(query.get('conn') ?? undefined)
        const bucket = required(query, 'bucket')
        const key = required(query, 'key')
        const name = (key.split('/').pop() || 'download').replace(/[\r\n]/g, '')
        // Stored compressed under a name that does not say so, such as app.js: the browser unpacks it.
        const encodingOf = (encoding: string | undefined) => {
          const one = encoding?.trim().toLowerCase() ?? ''
          const takes = String(req.headers['accept-encoding'] ?? '').toLowerCase()
          return /^(gzip|br|zstd|deflate)$/.test(one) &&
            takes.includes(one) &&
            !/\.(gz|gzip|tgz|br|zst|zz)$/i.test(name)
            ? { 'content-encoding': one }
            : {}
        }
        const headers = (type: string | undefined, size: number, encoding?: string) => ({
          ...encodingOf(encoding),
          'content-type': type || 'application/octet-stream',
          ...(size >= 0 ? { 'content-length': String(size) } : {}),
          'content-disposition': disposition(name),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        if (req.method === 'HEAD') {
          const stat = await driver.statObject(bucket, key)
          res.writeHead(200, headers(stat.contentType, stat.size, stat.contentEncoding))
          res.end()
          return DONE
        }
        const { stream, size, contentType, contentEncoding } = await driver.getObjectStream(
          bucket,
          key,
        )
        res.writeHead(200, headers(contentType, size, contentEncoding))
        stream.on('error', () => res.destroy())
        res.on('close', () => stream.destroy())
        stream.pipe(res)
        return DONE
      },
    ],
    [
      'POST',
      '/api/objects/zip',
      async (c) => {
        const body = await c.json()
        const conn = optional(body.conn)
        const bucket = required(body, 'bucket')
        const strings = (v: unknown) =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
        const notes: string[] = []
        const found = await select(
          getDriver(conn),
          bucket,
          { keys: strings(body.keys), prefixes: strings(body.prefixes) },
          notes,
          untilClosed(c.res),
        )
        const now = Date.now()
        for (const [id, z] of zips) if (z.until < now) zips.delete(id)
        while (zips.size >= 32) {
          const oldest = zips.keys().next().value
          if (oldest === undefined) break
          zips.delete(oldest)
        }
        const id = randomBytes(16).toString('hex')
        const name = text(body.name).replace(/[\r\n/]/g, '') || bucket
        zips.set(id, {
          conn,
          bucket,
          base: text(body.base),
          name: `${name}.zip`,
          found,
          zh: body.lang === 'zh',
          until: now + 10 * 60_000,
        })
        return { id, objects: found.length, bytes: found.reduce((n, o) => n + o.size, 0), notes }
      },
    ],
    [
      'GET',
      '/api/objects/zip',
      async ({ query, req, res }) => {
        const id = required(query, 'id')
        const zip = zips.get(id)
        if (!zip || zip.until < Date.now()) {
          if (zip) zips.delete(id)
          throw new HttpError(404, 'This download is no longer there. Start it again.')
        }
        const driver = getDriver(zip.conn)
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': disposition(zip.name),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        if (req.method === 'HEAD') {
          res.end()
          return DONE
        }
        await writeZip(
          res,
          zip.found.map((o) => ({
            name: o.key.startsWith(zip.base) ? o.key.slice(zip.base.length) || o.key : o.key,
            size: o.size,
            modified: o.lastModified,
            open: () => driver.getObjectStream(zip.bucket, o.key),
          })),
          zip.zh
            ? { name: '没有下载的文件.txt', intro: '下面的对象没有下载：' }
            : { name: 'not-downloaded.txt', intro: 'These objects were not downloaded:' },
          untilClosed(res),
          // Ending the connection is the only way to say that the archive is not whole.
        ).catch(() => res.destroy())
        return DONE
      },
    ],
    [
      'POST',
      '/api/objects/query',
      async (c) => {
        const body = await c.json()
        return queryCloudObjectSql(
          getDriver(optional(body.conn)),
          required(body, 'bucket'),
          required(body, 'key'),
          required(body, 'sql'),
          { signal: untilClosed(c.res) },
        )
      },
    ],
    [
      'POST',
      '/api/objects/sql-assist',
      async (c) => {
        const body = await c.json()
        const instruction = text(body.instruction).slice(0, 1000)
        const lastError = text(body.lastError).slice(0, 600)
        if (!instruction && !lastError) throw new HttpError(400, 'instruction is required')
        if (!opts.testModel && !hasConfiguredModel(modelSpec)) {
          throw new HttpError(409, 'Connect an AI model in Settings to write SQL from text.', {
            code: 'no_model',
          })
        }
        const columns = (Array.isArray(body.columns) ? body.columns : [])
          .filter((x): x is string => typeof x === 'string')
          .slice(0, 100)
        let answer: string
        try {
          const model = opts.testModel ?? resolveLanguageModel(modelSpec)
          const res = await generateText({
            model: model.model,
            providerOptions: model.providerOptions,
            abortSignal: AbortSignal.any([AbortSignal.timeout(30_000), untilClosed(c.res)]),
            prompt: `Write one SQLite SELECT statement over the table "data". Reply with the SQL only.
Quote column names with double quotes when they are not plain words.
Columns: ${JSON.stringify(columns)}
Current SQL: ${text(body.currentSql).slice(0, 4000) || '(none)'}
${lastError ? `It failed with: ${lastError}\n` : ''}Request: ${instruction || 'Fix the error.'}`,
          })
          answer = res.text
        } catch (err) {
          throw new HttpError(502, await explainModelError(err, modelSpec))
        }
        const sql = answer.replace(/^\s*```\w*\s*|\s*```\s*$/g, '').trim()
        if (!sql) throw new HttpError(502, 'The model did not return any SQL.')
        return { sql }
      },
    ],
    [
      'GET',
      '/api/analytics/space',
      (c) => {
        const driver = getDriver(c.query.get('conn') ?? undefined)
        const bucket = required(c.query, 'bucket')
        const prefix = c.query.get('prefix') ?? ''
        const folder = c.query.get('folder') === '1'
        const requestBudget = intParam(
          c.query,
          'budget',
          MAX_FOLDER_REQUESTS,
          1,
          MAX_FOLDER_REQUESTS,
        )
        const key = folder ? ['folder', prefix, String(requestBudget)] : ['totals']
        return scan(c, ['space', driver.id, bucket, ...key], (signal) =>
          readSpace(driver, bucket, { prefix, folder, requestBudget, signal }),
        )
      },
    ],
    [
      'GET',
      '/api/analytics/inventories',
      async (c) => {
        const bucket = required(c.query, 'bucket')
        const driver = getDriver(c.query.get('conn') ?? undefined)
        const problems: string[] = []
        const inventories = await discoverBucketInventories(
          driver,
          bucket,
          untilClosed(c.res),
          problems,
        )
        return { bucket, inventories, problems }
      },
    ],
    [
      'GET',
      '/api/analytics/inventory',
      (c) => {
        const driver = getDriver(c.query.get('conn') ?? undefined)
        const bucket = required(c.query, 'bucket')
        const key = required(c.query, 'key')
        const inventoryBucket = c.query.get('inventoryBucket') || undefined
        const prefix = c.query.get('prefix') ?? ''
        return scan(
          c,
          ['inventory', driver.id, bucket, inventoryBucket ?? '', key, prefix],
          (signal) =>
            analyzeBucketInventory(driver, bucket, key, { inventoryBucket, prefix, signal }),
        )
      },
    ],
    [
      'GET',
      '/api/lakehouse/inspect',
      (c) => {
        const driver = getDriver(c.query.get('conn') ?? undefined)
        const bucket = required(c.query, 'bucket')
        const prefix = c.query.get('prefix') ?? ''
        return scan(c, ['lakehouse', driver.id, bucket, prefix], async (signal) => ({
          bucket,
          prefix,
          ...(await inspectCloudLakehouseDetailed(driver, bucket, prefix, { signal })),
        }))
      },
    ],
    [
      'POST',
      '/api/audit',
      async (c) => {
        const body = await c.json()
        if (body.demo === true) {
          const report = await runDemoAudit()
          audits.set('demo', report)
          return { ...report, reportId: 'demo' }
        }
        const driver = getDriver(optional(body.conn))
        const bucket = optional(body.bucket)
        const report = await runAudit(driver, { bucket, signal: untilClosed(c.res) })
        // Keyed by what was audited, so one tab never downloads another tab's report.
        const reportId = createHash('sha256')
          .update(JSON.stringify([driver.id, bucket ?? null]))
          .digest('hex')
          .slice(0, 16)
        audits.set(reportId, report)
        return { ...report, reportId }
      },
    ],
    [
      'GET',
      '/api/audit/:id/report.html',
      ({ params: [id], res }) => {
        const report = audits.get(id!)
        if (!report) throw new HttpError(404, 'Run the audit again to export it.')
        const html = renderAuditHtml(report)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': `default-src 'none'; script-src ${AUDIT_REPORT_SCRIPT_HASH}; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'`,
          'content-disposition': `inline; filename="storage-audit-${report.generatedAt.slice(0, 10)}.html"`,
        })
        res.end(html)
        return DONE
      },
    ],
    [
      'GET',
      '/api/deleted',
      (c) =>
        scanDeletedObjects(
          getDriver(c.query.get('conn') ?? undefined),
          required(c.query, 'bucket'),
          c.query.get('prefix') ?? '',
          untilClosed(c.res),
        ),
    ],
    [
      'POST',
      '/api/cors-probe',
      async (c) => {
        const body = await c.json()
        const url = optional(body.url)
        if (url) {
          try {
            assertSafeExternalUrl(url, 'CORS probe URL')
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : String(err))
          }
        }
        return probeCors(getDriver(optional(body.conn)), required(body, 'bucket'), {
          url,
          key: optional(body.key),
          origin: required(body, 'origin'),
          method: optional(body.method),
          requestHeaders: Array.isArray(body.requestHeaders)
            ? body.requestHeaders.map(String)
            : undefined,
        })
      },
    ],
    [
      'POST',
      '/api/explain-url',
      async (c) => explainPresignedUrl(required(await c.json(), 'url').trim()),
    ],

    // ── Goals and all buckets ───────────────────────────────────────────────────────────
    ['GET', '/api/overview', () => overviewView()],
    [
      'POST',
      '/api/overview/refresh',
      async (c) => {
        const { force } = await c.json()
        void refreshOverview({ force: force === true, everything: true })
        return overviewView()
      },
    ],
    [
      'POST',
      '/api/unmanaged/find',
      async (c) => {
        const { buckets } = await c.json()
        const which = Array.isArray(buckets)
          ? {
              buckets: buckets.map((b) => ({
                connection: required(b, 'connection'),
                bucket: required(b, 'bucket'),
              })),
            }
          : {}
        void findUnmanaged(which).catch(() => undefined)
        return overviewView()
      },
    ],
    [
      'POST',
      '/api/unmanaged/dismiss',
      async (c) => {
        const { conn, prefix, buckets } = await c.json()
        if (typeof prefix !== 'string') throw new HttpError(400, 'prefix must be text')
        if (!Array.isArray(buckets)) throw new HttpError(400, 'buckets must be a list')
        const place = placeOf(getDriver(optional(conn)).id)
        for (const bucket of buckets) {
          dismiss({ place, bucket: String(bucket), code: dismissCode(prefix) }, true)
        }
        return overviewView()
      },
    ],
    [
      'POST',
      '/api/news/accept',
      async (c) => {
        const { buckets } = await c.json()
        if (!Array.isArray(buckets)) throw new HttpError(400, 'buckets must be a list')
        acceptNews(
          buckets.map((b) => ({
            connection: required(b, 'connection'),
            bucket: required(b, 'bucket'),
            id: required(b, 'id'),
          })),
        )
        return overviewView()
      },
    ],
    [
      'POST',
      '/api/goals/preview',
      async (c) => {
        const { goal, id, read } = await c.json()
        const spec = parseGoal(goal)
        const others = listGoals().filter((g) => g.id !== id)
        // Reads what is not known about these buckets. The page asks again, without this, until that
        // has ended.
        if (read === true) void refreshOverview({ goals: [...others, spec] })
        const buckets = affected(spec)
        const unused = spec.exceptions
          .filter(
            (e) =>
              !buckets.some(
                (b) =>
                  exceptionsFor({ ...spec, exceptions: [e] }, b.connection, b.bucket).length > 0,
              ),
          )
          .map((e) => e.bucket)
        return { text: goalText(spec), buckets, unused, running: overview([]).progress.running }
      },
    ],
    [
      'POST',
      '/api/goals',
      async (c) => {
        const { goal, id, remove, from } = await c.json()
        const change = proposeGoal({
          id: optional(id),
          spec: remove === true ? null : parseGoal(goal),
          from: from ? parseGoal(from) : undefined,
          actor: 'human',
        })
        return change.needsConfirm ? changeView(change) : apply(change.id, false)
      },
    ],
    [
      'POST',
      '/api/goals/:id/fix',
      async (c) => {
        const goal = getGoal(c.params[0]!)
        if (!goal) throw new HttpError(404, 'This goal does not exist any more.')
        const { buckets } = await c.json()
        if (!Array.isArray(buckets)) throw new HttpError(400, 'buckets must be a list')
        const plan = await proposePlan({
          goal: goalText(goal),
          steps: buckets.map((b: Record<string, unknown>) => ({
            connectionId: required(b, 'conn'),
            bucket: required(b, 'bucket'),
            intent: { type: 'goal' as const, goal: goal.id },
          })),
          actor: 'human',
          signal: untilClosed(c.res),
        })
        return changeView(plan)
      },
    ],
    [
      'POST',
      '/api/suggestions/dismiss',
      async (c) => {
        const body = await c.json()
        dismiss(
          {
            place: placeOf(getDriver(optional(body.conn)).id),
            bucket: required(body, 'bucket'),
            code: required(body, 'code'),
          },
          body.on !== false,
        )
        scans.clear()
        return { ok: true }
      },
    ],

    // ── Changes: the only way to write ──────────────────────────────────────────────────
    [
      'GET',
      '/api/changes',
      ({ query }) => ({
        changes: listChanges({
          limit: intParam(query, 'limit', 100, 1, 500),
          connectionId: query.get('conn') || undefined,
          bucket: query.get('bucket') || undefined,
        }).map((x) => changeView(x)),
      }),
    ],
    [
      'POST',
      '/api/changes',
      async (c) => {
        // A copy of a thousand selected keys can be large.
        const body = await readJson(c.req, 8 * 1024 * 1024)
        if (body.steps !== undefined) {
          if (!Array.isArray(body.steps)) throw new HttpError(400, 'steps must be a list')
          const plan = await proposePlan({
            goal: required(body, 'goal'),
            reason: optional(body.reason),
            steps: body.steps.map((raw: unknown, i) => {
              if (!raw || typeof raw !== 'object') {
                throw new HttpError(400, `steps[${i}] must be an object`)
              }
              const step = raw as Record<string, unknown>
              const intent = parseIntent(step.intent)
              return {
                connectionId: optional(step.conn),
                // What a goal left behind is looked for in every bucket.
                bucket:
                  intent.type === 'goal_leftovers'
                    ? (optional(step.bucket) ?? '')
                    : required(step, 'bucket'),
                intent,
                solves: Array.isArray(step.solves) ? step.solves.map(String) : undefined,
              }
            }),
            actor: 'human',
            signal: untilClosed(c.res),
          })
          return changeView(plan)
        }
        const change = await proposeChange({
          connectionId: optional(body.conn),
          bucket: required(body, 'bucket'),
          intent: parseIntent(body.intent),
          actor: 'human',
          signal: untilClosed(c.res),
        })
        // `apply` means: do it at once if there is nothing to confirm. Otherwise the UI shows the diff.
        if (body.apply === true && !change.needsConfirm && change.op.kind !== 'put') {
          return apply(change.id, false)
        }
        return changeView(change)
      },
    ],
    [
      'GET',
      '/api/changes/:id',
      ({ params: [id] }) => {
        const change = getChange(id!)
        if (!change) throw new HttpError(404, `Change "${id}" not found.`)
        return { ...changeView(change, true), sizes: effectsOf(change) }
      },
    ],
    [
      'POST',
      '/api/changes/:id/apply',
      async (c) => {
        const { confirm, drop } = await c.json()
        return apply(c.params[0]!, confirm === true, stepIndexes(drop))
      },
    ],
    [
      'PUT',
      '/api/changes/:id/content',
      async (c) => {
        const id = c.params[0]!
        const change = getChange(id)
        if (!change) throw new HttpError(404, `Change "${id}" not found.`)
        const raw = c.req.headers['content-length']
        const length = raw === undefined ? undefined : Number(raw)
        const maxBytes = getMaxUploadBytes(change.connectionId)
        if (length !== undefined && length > maxBytes) {
          c.res.once('finish', () => c.req.destroy())
          c.res.setHeader('connection', 'close')
          throw new HttpError(
            413,
            `The upload is larger than the limit of ${Math.floor(maxBytes / 1024 / 1024)} MiB. Set SAGENT_MAX_UPLOAD_BYTES to raise it.`,
            { code: 'too_large', maxUploadBytes: maxBytes },
          )
        }
        try {
          const applied = await applyChange(id, {
            confirmed: c.query.get('confirm') === '1',
            body: {
              data:
                length === 0
                  ? Buffer.alloc(0)
                  : withIdleLimit(c.req, opts.uploadIdleMs ?? UPLOAD_IDLE_MS),
              length,
              maxBytes,
            },
          })
          return changeView(applied)
        } finally {
          if (!c.req.readableEnded) {
            if (!c.res.headersSent) c.res.setHeader('connection', 'close')
            c.res.once('finish', () => c.req.destroy())
          }
        }
      },
    ],
    ['POST', '/api/changes/:id/reject', ({ params: [id] }) => changeView(rejectChange(id!))],
    [
      'POST',
      '/api/changes/:id/undo',
      async (c) => {
        const body = await readJson(c.req)
        return changeView(
          await proposeUndo(c.params[0]!, {
            actor: 'human',
            steps: stepIndexes(body.steps, 'steps'),
            exception: optional(body.exception),
            removeGoals: body.removeGoals === true,
          }),
        )
      },
    ],
    // The desktop shell asks this before it quits. Every transfer belongs to a change.
    ['GET', '/api/running', () => ({ changes: runningHere() })],
    ['GET', '/api/transfers', () => ({ jobs: jobs.list(50) })],
    [
      'POST',
      '/api/transfers/:id/cancel',
      ({ params: [id] }) => {
        if (!jobs.cancel(id!)) throw new HttpError(404, 'This transfer is not running.')
        return { ok: true }
      },
    ],
    ['POST', '/api/transfers/clear', () => ({ cleared: jobs.clearFinished() })],
    [
      'GET',
      '/api/events',
      ({ res }) => {
        const send = openEvents(res)
        send('transfers', { jobs: jobs.list(50) })
        const onJob = (job: TransferJob) => send('transfer', job)
        const onCleared = () => send('transfers', { jobs: jobs.list(50) })
        const onUpdate = ({ id, status, title, connectionId: conn, bucket, op }: Change) =>
          send('change', {
            id,
            status,
            title,
            kind: op.kind,
            places: placesOf(conn, bucket, op),
          })
        jobs.on('update', onJob)
        jobs.on('cleared', onCleared)
        changeEvents.on('change', onUpdate)
        let seen = externalWriteCounter()
        const poll = setInterval(() => {
          const now = externalWriteCounter()
          if (now === seen) return
          seen = now
          scans.clear()
          // Another process wrote to the queue; the page reloads its list.
          send('change', {})
        }, 2000)
        const ping = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n')
        }, 20_000)
        const close = () => {
          clearInterval(poll)
          clearInterval(ping)
          jobs.off('update', onJob)
          jobs.off('cleared', onCleared)
          changeEvents.off('change', onUpdate)
          streams.delete(close)
          if (!res.writableEnded) res.end()
        }
        streams.add(close)
        res.on('close', close)
        return DONE
      },
    ],

    // ── Model and agent ─────────────────────────────────────────────────────────────────
    [
      'POST',
      '/api/test-model',
      async (c) => {
        const body = await c.json()
        const provider = oneOf(body.provider, MODEL_PROVIDERS, 'provider')
        const baseUrl = optional(body.baseUrl)
        return verifyModelConnection({
          provider,
          // Without a typed key, test the one that would be used at this address.
          apiKey: optional(body.apiKey) ?? modelAccess(provider, baseUrl ?? '').apiKey,
          baseUrl,
        })
      },
    ],
    [
      'POST',
      '/api/config',
      async (c) => {
        const body = await c.json()
        const nextMode =
          body.mode === undefined ? undefined : oneOf(body.mode, SAFETY_MODES, 'mode')
        const provider: ProviderName | undefined =
          body.provider === undefined
            ? undefined
            : oneOf(body.provider, MODEL_PROVIDERS, 'provider')
        const model = optional(body.model)
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : undefined
        if (baseUrl) {
          try {
            const { hostname } = assertSafeExternalUrl(baseUrl, 'model base URL')
            if (isMetadataOrLinkLocalHost(hostname)) throw new Error('Blocked model base URL.')
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : String(err))
          }
        }
        const patch: Parameters<typeof updateUserConfig>[0] = {}
        if (provider) patch.provider = provider
        if (model) {
          patch.model =
            provider && !model.toLowerCase().startsWith(`${provider}/`)
              ? `${provider}/${model}`
              : model
        }
        const apiKey = optional(body.apiKey)
        if (provider && baseUrl !== undefined) patch.baseUrl = baseUrl
        if (provider && apiKey) {
          const at = modelAccess(provider, baseUrl ?? readUserConfig().baseUrls?.[provider] ?? '')
          patch.apiKeys = { [apiKeySlot(provider, at.baseUrl)]: apiKey }
        }
        if (typeof body.autoUpdateCheck === 'boolean') patch.autoUpdateCheck = body.autoUpdateCheck
        if (Object.keys(patch).length > 0) updateUserConfig(patch)
        if (nextMode) mode = nextMode
        if (model) modelSpec = patch.model
        else if (provider) modelSpec = undefined
        return { ok: true, ...modelState() }
      },
    ],
    [
      'POST',
      '/api/query',
      async (c) => {
        // The rules for the agent hold here too: what is chosen in the table goes to it.
        const rules = loadDenyRules()
        await learnAccounts(rules)
        const sql = required(await c.json(), 'sql')
        return queryKnown(sql, {
          maxRows: TABLE_ROWS,
          filter: (...ops) => bucketFilter(rules, ...ops),
        })
      },
    ],
    ['GET', '/api/sessions', () => ({ sessions: listSessions(30) })],
    [
      'GET',
      '/api/sessions/:id',
      ({ params: [id] }) => {
        const data = loadSession(id!)
        if (!data) throw new HttpError(404, 'Session not found')
        return { ...data, cardsByCallId: sessionCards(data), resume: resumeOf(data) }
      },
    ],
    [
      'DELETE',
      '/api/sessions/:id',
      ({ params: [id] }) => {
        turns.get(id!)?.abort.abort(new Error('Session deleted'))
        grants.delete(id!)
        return { deleted: deleteSession(id!) }
      },
    ],
    [
      'POST',
      '/api/approve',
      async (c) => {
        const body = await c.json()
        const decision = oneOf(
          body.decision,
          ['allow-once', 'allow-session', 'deny'] as const,
          'decision',
        )
        const drop = stepIndexes(body.drop)
        const settle = approvals.get(required(body, 'id'))
        if (!settle) throw new HttpError(404, 'This question was already answered.')
        settle({ decision, drop })
        return { ok: true }
      },
    ],
    [
      'POST',
      '/api/cancel',
      async (c) => {
        const turn = turns.get(required(await c.json(), 'sessionId'))
        turn?.abort.abort(new Error('Cancelled by user'))
        return { ok: true, cancelled: Boolean(turn) }
      },
    ],
    ['POST', '/api/chat', chat],
  ]

  const table = routes.map(([method, path, handler]) => ({
    method,
    handler,
    pattern: new RegExp(`^${path.replaceAll('.', '\\.').replace(/:\w+/g, '([^/]+)')}$`),
  }))

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.pathname
    const { method = 'GET' } = req

    if (!path.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed')
      const offered = url.searchParams.get('token')
      if (path === '/' && offered && matches(offered)) {
        const desktop = url.searchParams.get('desktop') ?? ''
        res.writeHead(302, {
          location: '/',
          'referrer-policy': 'no-referrer',
          'set-cookie': ['macos', 'windows', 'linux'].includes(desktop)
            ? [authCookie(req), `sagent_desktop=${desktop}; SameSite=Strict; Path=/`]
            : [authCookie(req)],
        })
        res.end()
        return
      }
      if (serveAsset(path, res) || serveAsset('/index.html', res)) return
      throw new HttpError(404, 'Not found')
    }

    if (method === 'GET' && path === '/api/health') {
      const nonce = process.env.SAGENT_INSTANCE_NONCE
      sendJson(res, 200, {
        ok: true,
        version: APP_VERSION,
        // Lets the desktop shell check that this is the server it started.
        ...(nonce ? { instance: createHash('sha256').update(nonce).digest('hex') } : {}),
      })
      return
    }
    if (method === 'POST' && path === '/api/auth') {
      if (!matches(text((await readJson(req)).token))) throw new HttpError(401, 'Invalid token')
      sendJson(res, 200, { ok: true }, { 'set-cookie': authCookie(req) })
      return
    }
    if (!authorised(req)) throw new HttpError(401, 'Unauthorized')

    let known = false
    for (const route of table) {
      const match = route.pattern.exec(path)
      if (!match) continue
      known = true
      if (route.method !== (method === 'HEAD' ? 'GET' : method)) continue
      let params: string[]
      try {
        params = match.slice(1).map(decodeURIComponent)
      } catch {
        throw new HttpError(400, 'Malformed URL')
      }
      const out = await route.handler({
        req,
        res,
        query: url.searchParams,
        params,
        json: () => readJson(req),
      })
      if (out !== DONE && !res.writableEnded && !res.destroyed) sendJson(res, 200, out)
      return
    }
    throw known ? new HttpError(405, 'Method not allowed') : new HttpError(404, 'Not found')
  }

  const server = createServer((req, res) => {
    protect(res)
    handle(req, res).catch((err) => {
      if (res.destroyed) return
      if (res.headersSent) {
        res.end()
        return
      }
      const { status, body } = errorResponse(err)
      sendJson(res, status, body)
    })
  })

  // It counts the whole request, so a large upload over a slow line would be cut off after 5 minutes.
  server.requestTimeout = 0

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  port = (server.address() as { port: number }).port
  const urlHost = host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '127.0.0.1' : host

  // Only after the port is ours, so a second start does not leave stray MCP processes behind.
  mcpReady = connectMcpServers(
    opts.cwd,
    () => turnGate.getStore() ?? new PermissionGate('plan'),
  ).then((connected) => {
    mcp = connected
  })
  await mcpReady

  return {
    url: `http://${urlHost}:${port}`,
    token,
    close: async () => {
      changeEvents.off('change', onChange)
      for (const close of [...streams]) close()
      for (const { abort } of turns.values()) abort.abort(new Error('Shutting down'))
      for (const settle of [...approvals.values()]) settle('dismissed')
      zips.clear()
      scans.close()
      setAmbientByDefault(true)
      await mcp.close().catch(() => {})
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
