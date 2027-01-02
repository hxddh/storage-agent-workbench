/**
 * Settings and connections (stored in state.db), chat sessions (JSONL), project notes, and a passive
 * look at which cloud credentials already exist on this machine.
 */
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelMessage } from 'ai'
import type { AgentTask } from '../agent/task.js'
import { readProjectMarkdown, redactSecrets, registerRuntimeSecret } from '../safety/redact.js'
import { readAmbientAwsProfile, readReferredKeys } from './ambient.js'
import { getDb, getHomeDir, transact } from './db.js'

export { getHomeDir } from './db.js'

export interface SessionMeta {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  cwd: string
  model?: string
}

export interface SessionData {
  meta: SessionMeta
  /** The full transcript. Summarising never removes anything from it. */
  messages: ModelMessage[]
  /** What the model gets in place of `messages[0..upTo)`. */
  summary?: { text: string; upTo: number }
  /** What the agent is working on. */
  task?: AgentTask
  /** Changes proposed here whose end the agent has not seen. */
  waiting?: string[]
}

export interface AmbientEnv {
  cwd: string
  connections: Array<{
    name: string
    provider: string
    region: string
    defaultBucket?: string
    isDefault?: boolean
  }>
  awsProfiles: string[]
  awsEnvActive: boolean
  rcloneRemotes: string[]
  minioAliases: string[]
}

export function getSessionsDir(): string {
  const dir = join(getHomeDir(), 'sessions')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export class InvalidSessionError extends Error {}

function sessionPath(id: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(id)) {
    throw new InvalidSessionError(`Invalid session ID: "${id}"`)
  }
  return join(getSessionsDir(), `${id}.jsonl`)
}

export function createSession(cwd: string, title = 'New Session', model?: string): SessionData {
  const now = new Date().toISOString()
  const meta: SessionMeta = {
    id: `s_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    title,
    createdAt: now,
    updatedAt: now,
    cwd,
    model,
  }
  writeFileSync(sessionPath(meta.id), `${JSON.stringify({ type: 'meta', ...meta })}\n`, {
    mode: 0o600,
  })
  return { meta, messages: [] }
}

function appendLine(id: string, line: object): void {
  const file = sessionPath(id)
  if (!existsSync(file)) return
  appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8')
}

export function appendSessionMessage(id: string, message: ModelMessage): void {
  appendLine(id, { type: 'msg', ts: new Date().toISOString(), message })
}

export function setSessionSummary(data: SessionData, summary: { text: string; upTo: number }) {
  data.summary = summary
  appendLine(data.meta.id, { type: 'summary', ...summary })
}

export function setSessionTask(data: SessionData, task: AgentTask): void {
  data.task = task
  appendLine(data.meta.id, { type: 'task', task })
}

export function setSessionWaiting(data: SessionData, changeId: string, waits: boolean): void {
  const before = data.waiting ?? []
  if (before.includes(changeId) === waits) return
  data.waiting = waits ? [...before, changeId] : before.filter((id) => id !== changeId)
  appendLine(data.meta.id, { type: 'waiting', changeIds: data.waiting })
}

/** Replace the whole transcript atomically: a crash leaves either the old file or the new one. */
export function rewriteSession(data: SessionData): void {
  data.meta.updatedAt = new Date().toISOString()
  const lines = [
    JSON.stringify({ type: 'meta', ...data.meta }),
    ...data.messages.map((message) =>
      JSON.stringify({ type: 'msg', ts: data.meta.updatedAt, message }),
    ),
    ...(data.summary ? [JSON.stringify({ type: 'summary', ...data.summary })] : []),
    ...(data.task ? [JSON.stringify({ type: 'task', task: data.task })] : []),
    ...(data.waiting?.length ? [JSON.stringify({ type: 'waiting', changeIds: data.waiting })] : []),
  ]
  const file = sessionPath(data.meta.id)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${lines.join('\n')}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}

export function loadSession(id: string): SessionData | null {
  const file = sessionPath(id)
  if (!existsSync(file)) return null
  const raw = readFileSync(file, 'utf8')
  // A crash can cut the last line short. End it, so the next message starts on a line of its own.
  if (raw && !raw.endsWith('\n')) appendFileSync(file, '\n')
  const lines = raw.split('\n').filter((l) => l.trim())
  let meta: SessionMeta | null = null
  const messages: ModelMessage[] = []
  let summary: SessionData['summary']
  let task: AgentTask | undefined
  let waiting: string[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as {
        type?: string
        message?: ModelMessage
        text?: string
        upTo?: number
        task?: AgentTask
        changeIds?: string[]
      } & Partial<SessionMeta>
      if (parsed.type === 'meta' && parsed.id) {
        meta = {
          id: parsed.id,
          title: parsed.title ?? 'Session',
          createdAt: parsed.createdAt ?? new Date().toISOString(),
          updatedAt: parsed.updatedAt ?? new Date().toISOString(),
          cwd: parsed.cwd ?? process.cwd(),
          model: parsed.model,
        }
      } else if (parsed.type === 'msg' && parsed.message) {
        messages.push(parsed.message)
      } else if (parsed.type === 'summary' && parsed.text && parsed.upTo) {
        summary = { text: parsed.text, upTo: parsed.upTo }
      } else if (parsed.type === 'task' && Array.isArray(parsed.task?.steps)) {
        task = parsed.task
      } else if (parsed.type === 'waiting') {
        waiting = parsed.changeIds ?? []
      }
    } catch {
      // skip corrupt tail line gracefully
    }
  }
  if (!meta) return null
  try {
    meta.updatedAt = statSync(file).mtime.toISOString()
  } catch {
    // ignore
  }
  return {
    meta,
    messages: answerCalls(messages),
    ...(summary ? { summary } : {}),
    ...(task ? { task } : {}),
    ...(waiting.length > 0 ? { waiting } : {}),
  }
}

/**
 * A crash can lose the results of the last tool calls, and no model takes a call without one. The
 * same file always gives the same messages, because a summary counts them.
 */
function answerCalls(messages: ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = []
  messages.forEach((message, i) => {
    out.push(message)
    if (message.role !== 'assistant' || typeof message.content === 'string') return
    const next = messages[i + 1]
    const answered = new Set(
      next?.role === 'tool'
        ? next.content.map((p) => ('toolCallId' in p ? p.toolCallId : undefined))
        : [],
    )
    const lost = message.content.flatMap((p) =>
      p.type === 'tool-call' && !p.providerExecuted && !answered.has(p.toolCallId)
        ? [
            {
              type: 'tool-result' as const,
              toolCallId: p.toolCallId,
              toolName: p.toolName,
              output: {
                type: 'error-text' as const,
                value:
                  'The program stopped before this returned, so the result is unknown. For a change, look it up under changes.',
              },
            },
          ]
        : [],
    )
    if (lost.length === 0) return
    if (next?.role === 'tool') next.content = [...next.content, ...lost]
    else out.push({ role: 'tool', content: lost })
  })
  return out
}

function readSessionMetaFast(file: string): SessionMeta | null {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(4096)
    const bytesRead = readSync(fd, buf, 0, buf.length, 0)
    if (bytesRead <= 0) return null
    const chunk = buf.subarray(0, bytesRead).toString('utf8')
    const nl = chunk.indexOf('\n')
    const firstLine = (nl >= 0 ? chunk.slice(0, nl) : chunk).trim()
    if (!firstLine) return null
    const parsed = JSON.parse(firstLine) as { type?: string } & Partial<SessionMeta>
    if (parsed.type !== 'meta' || !parsed.id) return null
    let updatedAt = parsed.updatedAt ?? new Date().toISOString()
    try {
      updatedAt = statSync(file).mtime.toISOString()
    } catch {
      // ignore
    }
    return {
      id: parsed.id,
      title: parsed.title ?? 'Session',
      createdAt: parsed.createdAt ?? updatedAt,
      updatedAt,
      cwd: parsed.cwd ?? process.cwd(),
      model: parsed.model,
    }
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

export function listSessions(limit = 25): SessionMeta[] {
  const dir = getSessionsDir()
  const metas: SessionMeta[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    const file = join(dir, name)
    const meta = readSessionMetaFast(file)
    if (meta) metas.push(meta)
  }
  metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return metas.slice(0, limit)
}

export function deleteSession(id: string): boolean {
  const file = sessionPath(id)
  if (!existsSync(file)) return false
  rmSync(file, { force: true })
  return true
}

export function loadMemory(cwd: string): { globalMemory: string; projectContext: string } {
  const globalPath = join(getHomeDir(), 'MEMORY.md')
  return {
    globalMemory: existsSync(globalPath)
      ? redactSecrets(readFileSync(globalPath, 'utf8')).slice(0, 6000)
      : '',
    projectContext: (readProjectMarkdown(cwd, join(cwd, 'STORAGE.md')) ?? '').slice(0, 8000),
  }
}

export interface StorageProfile {
  name: string
  provider: 'aws' | 'r2' | 'oss' | 'cos' | 'bos' | 'minio' | 's3-compatible'
  region: string
  endpoint?: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  /**
   * `aws-env` or `aws:<profile>`: AWS credentials of this computer. Nothing of them is saved, so they
   * can be renewed there. The keys above are empty then.
   */
  credentialsFrom?: string
  forcePathStyle?: boolean
  defaultBucket?: string
}

export interface UserConfig {
  provider?: 'anthropic' | 'openai' | 'gemini' | 'compatible'
  model?: string
  baseUrls?: Partial<Record<'anthropic' | 'openai' | 'gemini' | 'compatible', string>>
  /** By `apiKeySlot`, so that a key is only ever sent to the host it was entered for. */
  apiKeys?: Record<string, string>
  storageProfiles?: StorageProfile[]
  defaultStorageProfile?: string
  /** Privacy-first opt-in for automatic GitHub Releases update checks (default: false). */
  autoUpdateCheck?: boolean
  /** Optional custom per-upload streaming ceiling in bytes (overridden by SAGENT_MAX_UPLOAD_BYTES). */
  maxUploadBytes?: number
  /** When which server said that it has no keys to encrypt with. */
  serversWithoutKms?: Record<string, number>
}

function registerConfigSecrets(cfg: UserConfig): void {
  for (const v of Object.values(cfg.apiKeys || {})) registerRuntimeSecret(v)
  for (const sp of cfg.storageProfiles || []) {
    registerRuntimeSecret(sp.secretAccessKey)
    registerRuntimeSecret(sp.sessionToken)
  }
}

type Settings = Omit<UserConfig, 'storageProfiles'>

/** Where the key for a provider at this base URL is kept. */
export function apiKeySlot(provider: string, baseUrl?: string): string {
  if (!baseUrl?.trim()) return provider
  try {
    return `${provider} ${new URL(baseUrl.trim()).origin}`
  } catch {
    return `${provider} ${baseUrl.trim()}`
  }
}

export function readUserConfig(): UserConfig {
  const db = getDb()
  const cfg: Record<string, unknown> = {}
  for (const row of db.prepare('SELECT key, value FROM setting').all()) {
    cfg[String(row.key)] = JSON.parse(String(row.value))
  }
  cfg.storageProfiles = db
    .prepare('SELECT profile FROM connection ORDER BY position, name')
    .all()
    .map((row) => JSON.parse(String(row.profile)) as StorageProfile)
  const out = cfg as UserConfig
  registerConfigSecrets(out)
  return out
}

function writeSettings(next: Settings): void {
  transact((db) => {
    const put = db.prepare(
      'INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    )
    const drop = db.prepare('DELETE FROM setting WHERE key = ?')
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) drop.run(key)
      else put.run(key, JSON.stringify(value))
    }
  })
}

/**
 * Update settings. `baseUrl` is the one of the provider in effect; empty means the standard one.
 * Connections are changed only by upsertStorageProfile / removeStorageProfile.
 */
export function updateUserConfig({
  baseUrl,
  ...patch
}: Settings & { baseUrl?: string }): UserConfig {
  return transact(() => {
    const cur = readUserConfig()
    const provider = patch.provider ?? cur.provider
    const baseUrls = { ...cur.baseUrls, ...patch.baseUrls }
    const next: Settings = { ...patch }
    if (baseUrl !== undefined && provider) {
      if (baseUrl.trim()) baseUrls[provider] = baseUrl.trim()
      else delete baseUrls[provider]
    }
    next.baseUrls = Object.keys(baseUrls).length > 0 ? baseUrls : undefined
    if (patch.apiKeys) next.apiKeys = { ...cur.apiKeys, ...patch.apiKeys }
    writeSettings(next)
    return readUserConfig()
  })
}

/** The first connection becomes the default one. Later ones only when a person says so. */
export function upsertStorageProfile(profile: StorageProfile): UserConfig {
  return transact((db) => {
    db.prepare(
      `INSERT INTO connection (name, position, profile)
       VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM connection), ?)
       ON CONFLICT (name) DO UPDATE SET name = excluded.name, profile = excluded.profile`,
    ).run(profile.name, JSON.stringify(profile))
    if (!readUserConfig().defaultStorageProfile) {
      writeSettings({ defaultStorageProfile: profile.name })
    }
    return readUserConfig()
  })
}

/** Returns the name as it was saved, or undefined when there is no such connection. */
export function setDefaultStorageProfile(name: string): string | undefined {
  return transact(() => {
    const saved = readUserConfig().storageProfiles?.find(
      (p) => p.name.toLowerCase() === name.trim().toLowerCase(),
    )
    if (saved) writeSettings({ defaultStorageProfile: saved.name })
    return saved?.name
  })
}

export function removeStorageProfile(name: string): boolean {
  return transact((db) => {
    if (db.prepare('DELETE FROM connection WHERE name = ?').run(name).changes === 0) return false
    const cfg = readUserConfig()
    if (cfg.defaultStorageProfile?.toLowerCase() === name.toLowerCase()) {
      writeSettings({ defaultStorageProfile: cfg.storageProfiles?.[0]?.name })
    }
    return true
  })
}

export class NoConnectionError extends Error {}

let ambientByDefault = true
/**
 * Whether AWS credentials of this computer are used when nothing is saved and nothing is named. The
 * commands do that like every AWS tool. The workbench only offers them.
 */
export function setAmbientByDefault(on: boolean): void {
  ambientByDefault = on
}

/**
 * Gives a connection that refers to credentials its keys, read each time they are used. A copy of the
 * result has no keys, and needs this again.
 */
export function withKeys(profile: StorageProfile): StorageProfile {
  const ref = profile.credentialsFrom
  if (!ref) return profile
  const read = (name: 'accessKeyId' | 'secretAccessKey' | 'sessionToken') => ({
    get: () => readReferredKeys(ref)[name],
    enumerable: false,
  })
  return Object.defineProperties(
    { ...profile },
    {
      accessKeyId: read('accessKeyId'),
      secretAccessKey: read('secretAccessKey'),
      sessionToken: read('sessionToken'),
    },
  )
}

/** Named connection, else the default one, else ambient AWS credentials. */
export function resolveStorageProfile(name?: string): StorageProfile {
  const cfg = readUserConfig()
  const profiles = cfg.storageProfiles || []
  const wanted = name || cfg.defaultStorageProfile
  const saved = wanted && profiles.find((p) => p.name.toLowerCase() === wanted.toLowerCase())
  if (saved) return withKeys(saved)
  if (!name && profiles[0]) return withKeys(profiles[0])
  // The workbench uses keys of this computer only when they are named as such, never for a name that
  // is merely not saved any more.
  const allowed = ambientByDefault || name?.startsWith('aws:')
  const ambient = allowed ? readAmbientAwsProfile(name) : null
  if (ambient) return ambient
  throw new NoConnectionError(
    name
      ? `Storage connection "${name}" not found.`
      : 'No storage connection or AWS credentials found. Run "sagent storage" to add one.',
  )
}

/** Passive and offline: which storage credentials are already configured on this machine. */
export function probeEnvironment(cwd: string): AmbientEnv {
  const home = homedir()
  const awsProfiles = new Set<string>()
  for (const f of [join(home, '.aws', 'config'), join(home, '.aws', 'credentials')]) {
    if (!existsSync(f)) continue
    try {
      for (const m of readFileSync(f, 'utf8').matchAll(/^\[(?:profile\s+)?([^\]]+)\]/gm)) {
        if (m[1]?.trim()) awsProfiles.add(m[1].trim())
      }
    } catch {
      // ignore
    }
  }
  if (process.env.AWS_PROFILE) awsProfiles.add(process.env.AWS_PROFILE)
  const awsEnvActive = Boolean(
    process.env.AWS_ACCESS_KEY_ID || process.env.AWS_SESSION_TOKEN || process.env.AWS_PROFILE,
  )

  const rcloneRemotes: string[] = []
  const rcloneConf = process.env.RCLONE_CONFIG || join(home, '.config', 'rclone', 'rclone.conf')
  if (existsSync(rcloneConf)) {
    try {
      for (const m of readFileSync(rcloneConf, 'utf8').matchAll(/^\[([^\]]+)\]/gm)) {
        if (m[1]?.trim()) rcloneRemotes.push(m[1].trim())
      }
    } catch {
      // ignore
    }
  }

  const minioAliases: string[] = []
  const mcConf = join(home, '.mc', 'config.json')
  if (existsSync(mcConf)) {
    try {
      const parsed = JSON.parse(readFileSync(mcConf, 'utf8')) as {
        aliases?: Record<string, unknown>
      }
      if (parsed.aliases) minioAliases.push(...Object.keys(parsed.aliases))
    } catch {
      // ignore
    }
  }

  const cfg = readUserConfig()
  return {
    cwd,
    connections: (cfg.storageProfiles || []).map((p) => ({
      name: p.name,
      provider: p.provider,
      region: p.region,
      defaultBucket: p.defaultBucket,
      isDefault: p.name === cfg.defaultStorageProfile,
    })),
    awsProfiles: [...awsProfiles],
    awsEnvActive,
    rcloneRemotes,
    minioAliases,
  }
}

const MIB = 1024 * 1024

/** The sandbox keeps objects in memory, so its limit is much lower. */
export function getMaxUploadBytes(connectionId?: string): number {
  const positive = (raw: unknown) => {
    const n = Number(raw)
    return Number.isSafeInteger(n) && n > 0 ? n : undefined
  }
  const general =
    positive(process.env.SAGENT_MAX_UPLOAD_BYTES) ?? readUserConfig().maxUploadBytes ?? 512 * MIB
  if (connectionId !== 'sandbox') return general
  return Math.min(general, positive(process.env.SAGENT_SANDBOX_MAX_UPLOAD_BYTES) ?? 64 * MIB)
}

const KMS_KNOWN_MS = 86_400_000
/**
 * What a server said about its keys for encryption, kept because it only says so when asked to. For a
 * day, because somebody may set up a key service.
 */
export const serverLacksKms = (address: string): boolean =>
  Date.now() - (readUserConfig().serversWithoutKms?.[address] ?? 0) < KMS_KNOWN_MS

export function rememberKms(address: string, lacks: boolean): void {
  transact(() => {
    const { [address]: known, ...rest } = readUserConfig().serversWithoutKms ?? {}
    if (!lacks && known === undefined) return
    writeSettings({ serversWithoutKms: lacks ? { ...rest, [address]: Date.now() } : rest })
  })
}
