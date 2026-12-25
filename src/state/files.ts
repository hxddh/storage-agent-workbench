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
import { randomUUID } from 'node:crypto'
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
  tools: string[]
  awsProfiles: string[]
  awsEnvActive: boolean
  gcpAdc: boolean
  gcpProject?: string
  azureCli: boolean
  rcloneRemotes: string[]
  minioAliases: string[]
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

export function readUserConfig(): { model?: string; baseUrl?: string } {
  const p = join(getHomeDir(), 'config.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as { model?: string; baseUrl?: string }
  } catch {
    return {}
  }
}

export function writeUserConfig(cfg: { model?: string; baseUrl?: string }): void {
  const dir = getHomeDir()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 })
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

  return {
    cwd,
    tools,
    awsProfiles: [...awsProfiles],
    awsEnvActive,
    gcpAdc,
    gcpProject,
    azureCli,
    rcloneRemotes,
    minioAliases,
  }
}
