/**
 * Files-as-State persistence (zero SQLite!) + Zero-Config Ambient Cloud Probe.
 *
 * Everything is plain, inspectable files:
 * - Sessions : ~/.sagent/sessions/<id>.jsonl
 * - Memory   : ~/.sagent/MEMORY.md + ./STORAGE.md (project-scoped context)
 * - Config   : ~/.sagent/config.json (optional default model)
 * - Temp/Log : ~/.sagent/tmp/ (large command output spillover)
 */
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelMessage } from 'ai'
import { registerRuntimeSecret } from '../safety/redact.js'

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
  messages: ModelMessage[]
}

export interface AmbientEnv {
  cwd: string
  shell: 'bash' | 'powershell'
  tools: string[]
  awsProfiles: string[]
  awsEnvActive: boolean
  gcpAdc: boolean
  gcpProject?: string
  azureCli: boolean
  rcloneRemotes: string[]
  minioAliases: string[]
  sagentProfiles: Array<{ name: string; provider: string; region: string; defaultBucket?: string }>
}

export function getHomeDir(): string {
  return process.env.SAGENT_HOME || join(homedir(), '.sagent')
}

export function getSessionsDir(): string {
  const dir = join(getHomeDir(), 'sessions')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function getTmpDir(): string {
  const dir = join(getHomeDir(), 'tmp')
  mkdirSync(dir, { recursive: true })
  return dir
}

function sessionPath(id: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(id)) {
    throw new Error(`Invalid session ID: "${id}"`)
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

export function appendSessionMessage(id: string, message: ModelMessage): void {
  const file = sessionPath(id)
  if (!existsSync(file)) return
  appendFileSync(
    file,
    `${JSON.stringify({ type: 'msg', ts: new Date().toISOString(), message })}\n`,
    'utf8',
  )
}

export function rewriteSession(data: SessionData): void {
  data.meta.updatedAt = new Date().toISOString()
  const lines = [
    JSON.stringify({ type: 'meta', ...data.meta }),
    ...data.messages.map((message) =>
      JSON.stringify({ type: 'msg', ts: data.meta.updatedAt, message }),
    ),
  ]
  writeFileSync(sessionPath(data.meta.id), `${lines.join('\n')}\n`, { mode: 0o600 })
}

export function loadSession(id: string): SessionData | null {
  const file = sessionPath(id)
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
  let meta: SessionMeta | null = null
  const messages: ModelMessage[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as {
        type?: string
        message?: ModelMessage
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
  return { meta, messages }
}

export function listSessions(limit = 25): SessionMeta[] {
  const dir = getSessionsDir()
  const metas: SessionMeta[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    const id = name.slice(0, -6)
    try {
      const loaded = loadSession(id)
      if (loaded) metas.push(loaded.meta)
    } catch {
      // ignore invalid files
    }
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
  const projectPath = join(cwd, 'STORAGE.md')
  return {
    globalMemory: existsSync(globalPath) ? readFileSync(globalPath, 'utf8').slice(0, 6000) : '',
    projectContext: existsSync(projectPath) ? readFileSync(projectPath, 'utf8').slice(0, 8000) : '',
  }
}

export function appendMemory(note: string): string {
  const dir = getHomeDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'MEMORY.md')
  const line = `- [${new Date().toISOString().slice(0, 10)}] ${note.trim()}\n`
  appendFileSync(file, line, 'utf8')
  return file
}

export interface StorageProfile {
  name: string
  provider: 'aws' | 'r2' | 'oss' | 'cos' | 'minio' | 's3-compatible'
  region: string
  endpoint?: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  forcePathStyle?: boolean
  defaultBucket?: string
}

export interface UserConfig {
  provider?: 'anthropic' | 'openai' | 'gemini' | 'compatible'
  model?: string
  baseUrl?: string
  baseUrls?: Partial<Record<'anthropic' | 'openai' | 'gemini' | 'compatible', string>>
  apiKeys?: Partial<Record<'anthropic' | 'openai' | 'gemini' | 'compatible', string>>
  storageProfiles?: StorageProfile[]
  defaultStorageProfile?: string
}

export function getConfigPath(): string {
  return join(getHomeDir(), 'config.json')
}

export function getSecretsPath(): string {
  return join(getHomeDir(), 'secrets.json')
}

interface StoredSecrets {
  apiKeys?: Partial<Record<'anthropic' | 'openai' | 'gemini' | 'compatible', string>>
  storageSecrets?: Record<string, { secretAccessKey: string; sessionToken?: string }>
}

function readStoredSecrets(): StoredSecrets {
  const p = getSecretsPath()
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as StoredSecrets
  } catch {
    return {}
  }
}

function registerConfigSecrets(cfg: UserConfig): void {
  if (cfg.apiKeys) {
    for (const v of Object.values(cfg.apiKeys)) registerRuntimeSecret(v)
  }
  for (const sp of cfg.storageProfiles || []) {
    registerRuntimeSecret(sp.secretAccessKey)
    registerRuntimeSecret(sp.sessionToken)
  }
}

export function readUserConfig(): UserConfig {
  const p = getConfigPath()
  let base: UserConfig = {}
  if (existsSync(p)) {
    try {
      base = JSON.parse(readFileSync(p, 'utf8')) as UserConfig
    } catch {
      base = {}
    }
  }
  const sec = readStoredSecrets()
  const merged: UserConfig = {
    ...base,
    apiKeys: {
      ...(base.apiKeys || {}),
      ...(sec.apiKeys || {}),
    },
    storageProfiles: (base.storageProfiles || []).map((sp) => {
      const s = sec.storageSecrets?.[sp.name]
      return {
        ...sp,
        secretAccessKey: s?.secretAccessKey || sp.secretAccessKey || '',
        ...(s?.sessionToken || sp.sessionToken
          ? { sessionToken: s?.sessionToken || sp.sessionToken }
          : {}),
      }
    }),
  }
  registerConfigSecrets(merged)
  return merged
}

export function writeUserConfig(cfg: UserConfig): void {
  const dir = getHomeDir()
  mkdirSync(dir, { recursive: true })

  // Split secrets strictly into ~/.sagent/secrets.json (0600); keep config.json secret-free
  const storageSecrets: Record<string, { secretAccessKey: string; sessionToken?: string }> = {}
  const cleanProfiles = (cfg.storageProfiles || []).map((sp) => {
    if (sp.secretAccessKey || sp.sessionToken) {
      storageSecrets[sp.name] = {
        secretAccessKey: sp.secretAccessKey,
        ...(sp.sessionToken ? { sessionToken: sp.sessionToken } : {}),
      }
    }
    const { secretAccessKey: _sk, sessionToken: _st, ...rest } = sp
    return { ...rest, secretAccessKey: '' }
  })

  const { apiKeys, ...restCfg } = cfg
  const nonSecretCfg = { ...restCfg, storageProfiles: cleanProfiles }
  writeFileSync(getConfigPath(), `${JSON.stringify(nonSecretCfg, null, 2)}\n`, { mode: 0o600 })

  const secretsPayload: StoredSecrets = {
    ...(apiKeys && Object.keys(apiKeys).length > 0 ? { apiKeys } : {}),
    ...(Object.keys(storageSecrets).length > 0 ? { storageSecrets } : {}),
  }
  const secretsPath = getSecretsPath()
  if (Object.keys(secretsPayload).length > 0) {
    writeFileSync(secretsPath, `${JSON.stringify(secretsPayload, null, 2)}\n`, { mode: 0o600 })
  } else if (existsSync(secretsPath)) {
    writeFileSync(secretsPath, '{}\n', { mode: 0o600 })
  }
  registerConfigSecrets(cfg)
}

export function updateUserConfig(patch: Partial<UserConfig>): UserConfig {
  const cur = readUserConfig()
  const targetProvider = patch.provider ?? cur.provider
  const providerSwitched = Boolean(
    patch.provider && cur.provider && patch.provider !== cur.provider,
  )
  const nextBaseUrls = {
    ...(cur.baseUrls || {}),
    ...(patch.baseUrls || {}),
  }
  if (patch.baseUrl !== undefined && targetProvider) {
    if (patch.baseUrl.trim()) nextBaseUrls[targetProvider] = patch.baseUrl.trim()
    else delete nextBaseUrls[targetProvider]
  }
  const next: UserConfig = {
    ...cur,
    ...patch,
    ...(Object.keys(nextBaseUrls).length > 0
      ? { baseUrls: nextBaseUrls }
      : { baseUrls: undefined }),
    apiKeys: {
      ...(cur.apiKeys || {}),
      ...(patch.apiKeys || {}),
    },
  }
  // Never let a legacy top-level baseUrl leak into a newly selected provider or survive explicit clearing
  if (providerSwitched && patch.baseUrl === undefined) {
    delete next.baseUrl
  } else if (patch.baseUrl !== undefined && !patch.baseUrl.trim()) {
    delete next.baseUrl
  }
  writeUserConfig(next)
  return next
}

export function upsertStorageProfile(profile: StorageProfile, makeDefault = true): UserConfig {
  const cur = readUserConfig()
  const list = (cur.storageProfiles || []).filter(
    (p) => p.name.toLowerCase() !== profile.name.toLowerCase(),
  )
  list.push(profile)
  return updateUserConfig({
    storageProfiles: list,
    ...(makeDefault || !cur.defaultStorageProfile ? { defaultStorageProfile: profile.name } : {}),
  })
}

export function removeStorageProfile(name: string): boolean {
  const cur = readUserConfig()
  const before = cur.storageProfiles || []
  const after = before.filter((p) => p.name.toLowerCase() !== name.toLowerCase())
  if (after.length === before.length) return false
  updateUserConfig({
    storageProfiles: after,
    defaultStorageProfile:
      cur.defaultStorageProfile?.toLowerCase() === name.toLowerCase()
        ? after[0]?.name
        : cur.defaultStorageProfile,
  })
  return true
}

/** Persistent per-user loopback Web UI token (chmod 600) so browser refreshes survive restarts. */
export function getOrCreateWebSecret(): string {
  const dir = getHomeDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'web.secret')
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing.length >= 24) {
      registerRuntimeSecret(existing)
      return existing
    }
  }
  const secret = randomBytes(24).toString('hex')
  writeFileSync(file, `${secret}\n`, { mode: 0o600 })
  registerRuntimeSecret(secret)
  return secret
}

export function loadPromptHistory(limit = 100): string[] {
  const file = join(getHomeDir(), 'history.txt')
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-limit)
  } catch {
    return []
  }
}

export function appendPromptHistory(prompt: string): void {
  const single = prompt.replace(/\s+/g, ' ').trim()
  if (!single) return
  const dir = getHomeDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'history.txt')
  appendFileSync(file, `${single}\n`, { encoding: 'utf8', mode: 0o600 })
}

function hasBinary(bin: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [bin], {
      stdio: 'ignore',
      timeout: 800,
    })
    return true
  } catch {
    return false
  }
}

/** Detect best available shell executable (prefers Git Bash on Windows for POSIX skill compatibility). */
export function detectPreferredShell(): { kind: 'bash' | 'powershell'; executable: string } {
  if (process.platform !== 'win32') {
    return { kind: 'bash', executable: 'bash' }
  }
  const gitBashCandidates = [
    process.env.SAGENT_BASH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ].filter(Boolean) as string[]
  for (const p of gitBashCandidates) {
    if (existsSync(p)) return { kind: 'bash', executable: p }
  }
  return { kind: 'powershell', executable: 'powershell.exe' }
}

/** Fast (<20ms), zero-network passive probe of installed storage CLIs & ambient cloud credentials. */
export function probeEnvironment(cwd: string): AmbientEnv {
  const home = homedir()
  const candidates = [
    'aws',
    'gcloud',
    'gsutil',
    'az',
    'rclone',
    'mc',
    'duckdb',
    'python3',
    'terraform',
    'jq',
    'rg',
  ]
  const tools = candidates.filter(hasBinary)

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

  const adcPath =
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    join(home, '.config', 'gcloud', 'application_default_credentials.json')
  let gcpAdc = false
  let gcpProject = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT
  if (existsSync(adcPath)) {
    gcpAdc = true
    try {
      const parsed = JSON.parse(readFileSync(adcPath, 'utf8')) as {
        project_id?: string
        quota_project_id?: string
      }
      gcpProject = gcpProject || parsed.project_id || parsed.quota_project_id
    } catch {
      // ignore
    }
  }

  const azureCli = existsSync(join(home, '.azure', 'azureProfile.json'))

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

  const userCfg = readUserConfig()
  const sagentProfiles = (userCfg.storageProfiles || []).map((p) => ({
    name: p.name,
    provider: p.provider,
    region: p.region,
    defaultBucket: p.defaultBucket,
  }))

  return {
    cwd,
    shell: detectPreferredShell().kind,
    tools,
    awsProfiles: [...awsProfiles],
    awsEnvActive,
    gcpAdc,
    gcpProject,
    azureCli,
    rcloneRemotes,
    minioAliases,
    sagentProfiles,
  }
}
