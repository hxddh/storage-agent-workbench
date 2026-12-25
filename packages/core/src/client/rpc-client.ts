/**
 * Shared Zero-Dependency Typed HTTP + SSE RPC Client (`@storage-agent/core/client`).
 *
 * Pure Web Standards (`fetch`, `TextDecoder`, `AbortController`) — zero Node.js imports,
 * so it runs identically in Browser/Vite (`@storage-agent/web`), NSH QuickJS (`@storage-agent/desktop`),
 * and Node.js tests. Single source of truth for all `/v1/*` RPC contracts and core types.
 */
import type {
  AccountInput,
  AccountSummary,
  AgentEvent,
  AuthKind,
  BatchJob,
  ChangePlan,
  EnvironmentTier,
  GenerativeViewSpec,
  ProviderKind,
} from '../types.js'

export type {
  AccountInput,
  AccountSummary,
  AgentEvent,
  AuthKind,
  BatchJob,
  ChangePlan,
  EnvironmentTier,
  GenerativeViewSpec,
  ProviderKind,
}

export interface RpcConnection {
  baseUrl: string
  token: string
}

export interface RpcHealth {
  ok: boolean
  version: string
  hasModel: boolean
  accountsCount?: number
  skillsCount?: number
}

export interface RpcSessionSummary {
  id: string
  title: string
  createdAt?: string
  updatedAt: string
}

export interface RpcLlmSettings {
  configured: boolean
  source: 'vault' | 'env' | 'none'
  provider?: 'anthropic' | 'openai' | 'gemini' | 'compatible'
  modelId?: string
  fastModelId?: string | null
  baseUrl?: string | null
  fallbackModels?: Array<{ provider: string; modelId: string }> | string[]
  hasApiKey: boolean
}

export interface RpcPlanSimulation {
  planId: string
  overallRisk: 'safe' | 'caution' | 'danger'
  warnings: string[]
  steps: Array<{
    stepId: string
    action: string
    bucket: string
    publicBefore?: boolean
    publicAfter?: boolean
    regressionWarnings?: string[]
    summary: string
  }>
}

export interface RpcSkillSummary {
  name: string
  description: string
  source?: string
}

export interface RpcMcpServer {
  id: string
  name: string
  transport: string
}

export interface RpcDiscovery {
  awsProfiles: Array<{ name: string; region?: string; sso?: boolean }>
  hasGcpAdc: boolean
  gcpProjectId?: string
  hasAzureCli: boolean
  ollama?: { reachable: boolean; models: string[]; baseUrl?: string }
  localMinio?: { reachable: boolean; endpoint?: string }
  envKeys?: string[]
}

export class RpcHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'RpcHttpError'
    this.status = status
  }
}

export function parseSseFrame(frame: string): Record<string, unknown> | null {
  const dataLine = frame
    .split('\n')
    .find((l) => l.startsWith('data:'))
    ?.slice(5)
    .trim()
  if (!dataLine) return null
  try {
    return JSON.parse(dataLine) as Record<string, unknown>
  } catch {
    return null
  }
}

export class StorageRpcClient {
  private readonly baseUrl: string

  constructor(private readonly conn: RpcConnection) {
    this.baseUrl = conn.baseUrl.replace(/\/+$/, '')
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.conn.token}`,
    }
  }

  private async parseJsonResponse<T>(res: Response): Promise<T> {
    const raw = await res.text()
    let data: unknown = null
    if (raw.trim()) {
      try {
        data = JSON.parse(raw)
      } catch {
        if (!res.ok) {
          throw new RpcHttpError(res.status, raw.slice(0, 300) || `HTTP ${res.status}`)
        }
        throw new Error(`Invalid JSON response (HTTP ${res.status}): ${raw.slice(0, 120)}`)
      }
    }
    if (!res.ok) {
      const errMsg =
        data && typeof data === 'object' && 'error' in data
          ? String((data as { error?: unknown }).error ?? '')
          : raw.slice(0, 300)
      throw new RpcHttpError(res.status, errMsg || `HTTP ${res.status}`)
    }
    return (data ?? {}) as T
  }

  async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, { headers: this.headers() })
    return this.parseJsonResponse<T>(res)
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : '{}',
    })
    return this.parseJsonResponse<T>(res)
  }

  async del<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'DELETE',
      headers: this.headers(),
    })
    return this.parseJsonResponse<T>(res)
  }

  health(): Promise<RpcHealth> {
    return this.get('/v1/health')
  }

  discoverOnboarding(probe = false): Promise<{ discovered: RpcDiscovery }> {
    return this.get(`/v1/onboarding/discover?probe=${probe ? '1' : '0'}`)
  }

  listAccounts(): Promise<{ accounts: AccountSummary[] }> {
    return this.get('/v1/accounts')
  }

  saveAccount(input: Partial<AccountInput> & { name: string; auth: AuthKind }): Promise<{
    account: AccountSummary
  }> {
    return this.post('/v1/accounts', input)
  }

  deleteAccount(id: string): Promise<{ deleted?: boolean }> {
    return this.del(`/v1/accounts/${encodeURIComponent(id)}`)
  }

  listSessions(): Promise<{ sessions: RpcSessionSummary[] }> {
    return this.get('/v1/sessions')
  }

  createSession(title?: string): Promise<{ session: RpcSessionSummary }> {
    return this.post('/v1/sessions', title ? { title } : {})
  }

  getSessionMessages(id: string): Promise<{
    messages: Array<{ role: string; content: unknown }>
    views?: Array<GenerativeViewSpec & { messageIndex?: number }>
  }> {
    return this.get(`/v1/sessions/${encodeURIComponent(id)}/messages`)
  }

  deleteSession(id: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/sessions/${encodeURIComponent(id)}`)
  }

  forkSession(id: string, title?: string): Promise<{ session: RpcSessionSummary }> {
    return this.post(`/v1/sessions/${encodeURIComponent(id)}/fork`, title ? { title } : {})
  }

  getPostmortem(id: string): Promise<{ sessionId: string; title: string; markdown: string }> {
    return this.get(`/v1/sessions/${encodeURIComponent(id)}/postmortem`)
  }

  learnSession(
    sessionId: string,
    name?: string,
  ): Promise<{ skill: { name: string; description: string; path: string; evolved?: boolean } }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/learn`, name ? { name } : {})
  }

  steerSession(sessionId: string, note: string): Promise<{ queued?: boolean; steered?: boolean }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/steer`, { note })
  }

  cancelTurn(sessionId: string): Promise<{ cancelled: boolean }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/cancel`)
  }

  getEvidence(sessionId: string, callId: string): Promise<{ text?: string }> {
    return this.get(`/v1/evidence/${encodeURIComponent(sessionId)}/${encodeURIComponent(callId)}`)
  }

  async streamTurn(
    sessionId: string,
    prompt: string,
    onEvent: (event: Record<string, unknown>) => void,
    model?: Record<string, unknown>,
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ prompt, ...(model ? { model } : {}) }),
    })
    if (!res.ok) throw new RpcHttpError(res.status, (await res.text()) || `HTTP ${res.status}`)
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const frames = buf.split('\n\n')
        buf = frames.pop() ?? ''
        for (const frame of frames) {
          const parsed = parseSseFrame(frame)
          if (parsed) onEvent(parsed)
        }
      }
      if (buf.trim()) {
        const parsed = parseSseFrame(buf)
        if (parsed) onEvent(parsed)
      }
      return
    }
    for (const frame of (await res.text()).split('\n\n')) {
      const parsed = parseSseFrame(frame)
      if (parsed) onEvent(parsed)
    }
  }

  listPlans(): Promise<{ plans: ChangePlan[] }> {
    return this.get('/v1/plans')
  }

  approvePlan(id: string, approver?: string): Promise<{ plan: ChangePlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/approve`, approver ? { approver } : {})
  }

  rejectPlan(id: string): Promise<{ plan: ChangePlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/reject`)
  }

  rollbackPlan(id: string): Promise<{ plan: ChangePlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/rollback`)
  }

  simulatePlan(id: string): Promise<{ simulation: RpcPlanSimulation }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/simulate`)
  }

  verifyPlan(id: string): Promise<{ verification: Record<string, unknown> }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/verify`)
  }

  exportPlanIac(
    id: string,
    format: 'terraform' | 'cloudformation' = 'terraform',
  ): Promise<{ content: string }> {
    return this.get(`/v1/plans/${encodeURIComponent(id)}/iac?format=${format}`)
  }

  listJobs(): Promise<{ jobs: BatchJob[] }> {
    return this.get('/v1/jobs')
  }

  approveJob(id: string): Promise<{ job: BatchJob }> {
    return this.post(`/v1/jobs/${encodeURIComponent(id)}/approve`)
  }

  cancelJob(id: string): Promise<{ job: BatchJob }> {
    return this.post(`/v1/jobs/${encodeURIComponent(id)}/cancel`)
  }

  getLlmSettings(): Promise<{ settings?: RpcLlmSettings }> {
    return this.get('/v1/settings/llm')
  }

  saveLlmSettings(input: {
    provider: 'anthropic' | 'openai' | 'gemini' | 'compatible'
    modelId: string
    apiKey?: string
    fastModelId?: string
    baseUrl?: string
    fallbackModels?: Array<{ provider: string; modelId: string }>
  }): Promise<{ settings: RpcLlmSettings }> {
    return this.post('/v1/settings/llm', input)
  }

  listSkills(): Promise<{ skills: RpcSkillSummary[] }> {
    return this.get('/v1/skills')
  }

  saveSkill(input: {
    name: string
    description: string
    body: string
  }): Promise<{ skill: { name: string } }> {
    return this.post('/v1/skills', input)
  }

  deleteSkill(name: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/skills/${encodeURIComponent(name)}`)
  }

  listMcpServers(): Promise<{ servers: RpcMcpServer[] }> {
    return this.get('/v1/mcp/servers')
  }

  addMcpServer(input: {
    name: string
    transport: 'stdio' | 'http'
    command?: string
    args?: string[]
    url?: string
    autoSync?: boolean
  }): Promise<{ server: RpcMcpServer }> {
    return this.post('/v1/mcp/servers', input)
  }

  deleteMcpServer(id: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/mcp/servers/${encodeURIComponent(id)}`)
  }

  reviewIac(
    content: string,
    filename = 'main.tf',
  ): Promise<{
    report: { summary: { critical: number; high: number; score: number; passed: boolean } }
    markdown: string
  }> {
    return this.post('/v1/ci/review', { content, filename })
  }

  rotateVaultKey(): Promise<{
    rotation: { rotatedAt: string; reencryptedCount: number; keyFingerprint: string }
  }> {
    return this.post('/v1/vault/rotate')
  }

  verifyAudit(): Promise<{ valid: boolean; count: number }> {
    return this.get('/v1/audit/verify')
  }

  subscribeEvents(onEvent: (type: string, data: Record<string, unknown>) => void): () => void {
    const ac = new AbortController()
    const run = async () => {
      let delayMs = 500
      while (!ac.signal.aborted) {
        try {
          const res = await fetch(`${this.baseUrl}/v1/events`, {
            headers: { authorization: `Bearer ${this.conn.token}` },
            signal: ac.signal,
          })
          if (!res.ok) {
            if (res.status === 401 || res.status === 403) return
          } else if (res.body && typeof res.body.getReader === 'function') {
            delayMs = 500
            const reader = res.body.getReader()
            const decoder = new TextDecoder()
            let buf = ''
            try {
              while (!ac.signal.aborted) {
                const { value, done } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                const frames = buf.split('\n\n')
                buf = frames.pop() ?? ''
                for (const frame of frames) {
                  const parsed = parseSseFrame(frame)
                  if (!parsed) continue
                  const evLine = frame
                    .split('\n')
                    .find((l) => l.startsWith('event:'))
                    ?.slice(6)
                    .trim()
                  onEvent(evLine || String(parsed.type ?? 'message'), parsed)
                }
              }
            } finally {
              reader.releaseLock()
            }
          }
        } catch {
          if (ac.signal.aborted) return
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, delayMs)
          ac.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t)
              resolve()
            },
            { once: true },
          )
        })
        delayMs = Math.min(10_000, delayMs * 2)
      }
    }
    void run()
    return () => ac.abort()
  }
}
