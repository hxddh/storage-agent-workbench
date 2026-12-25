/**
 * Ultra-Thin Agent-Native HTTP + SSE RPC Client (`v51.0.0`) for the NSH Native Shell.
 * Talks exclusively to the local 127.0.0.1 `sagent serve` Agent Runtime daemon.
 */

export interface DesktopConnection {
  baseUrl: string
  token: string
}

export interface DesktopHealth {
  ok: boolean
  version: string
  hasModel: boolean
  accountsCount?: number
  skillsCount?: number
}

export interface DesktopAccount {
  id: string
  name: string
  kind: string
  region: string
  env: string
}

export interface DesktopSession {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

export interface DesktopPlan {
  id: string
  title: string
  summary: string
  status: string
  steps: Array<{
    index: number
    service: string
    operation: string
    reason: string
    status: string
  }>
}

export interface DesktopJob {
  id: string
  kind: string
  title: string
  status: string
  succeeded: number
  failed: number
  manifest: { objectCount: number; totalBytes: number; irreversible: boolean }
}

export interface DesktopLlmSettings {
  configured: boolean
  source: 'vault' | 'env' | 'none'
  provider?: 'anthropic' | 'openai' | 'gemini' | 'compatible'
  modelId?: string
  fastModelId?: string | null
  baseUrl?: string | null
  hasApiKey: boolean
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

export class DesktopRpcClient {
  private readonly baseUrl: string

  constructor(private readonly conn: DesktopConnection) {
    this.baseUrl = conn.baseUrl.replace(/\/+$/, '')
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.conn.token}`,
    }
  }

  async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, { headers: this.headers() })
    const data = await res.json()
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`)
    return data as T
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : '{}',
    })
    const data = await res.json()
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`)
    return data as T
  }

  async del<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'DELETE',
      headers: this.headers(),
    })
    const data = await res.json()
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`)
    return data as T
  }

  health(): Promise<DesktopHealth> {
    return this.get('/v1/health')
  }

  discoverOnboarding(probe = false): Promise<{
    discovered: { awsProfiles: unknown[]; hasGcpAdc: boolean; hasAzureCli: boolean }
  }> {
    return this.get(`/v1/onboarding/discover?probe=${probe ? '1' : '0'}`)
  }

  listAccounts(): Promise<{ accounts: DesktopAccount[] }> {
    return this.get('/v1/accounts')
  }

  listSessions(): Promise<{ sessions: DesktopSession[] }> {
    return this.get('/v1/sessions')
  }

  createSession(title?: string): Promise<{ session: DesktopSession }> {
    return this.post('/v1/sessions', title ? { title } : {})
  }

  deleteSession(id: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/sessions/${encodeURIComponent(id)}`)
  }

  forkSession(id: string, title?: string): Promise<{ session: DesktopSession }> {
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

  cancelTurn(sessionId: string): Promise<{ cancelled: boolean }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/cancel`)
  }

  async runTurnSse(
    sessionId: string,
    prompt: string,
    onEvent: (event: Record<string, unknown>) => void,
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ prompt }),
    })
    if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`)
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

  listPlans(): Promise<{ plans: DesktopPlan[] }> {
    return this.get('/v1/plans')
  }

  approvePlan(id: string): Promise<{ plan: DesktopPlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/approve`)
  }

  rejectPlan(id: string): Promise<{ plan: DesktopPlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/reject`)
  }

  simulatePlan(id: string): Promise<{
    simulation: { overallRisk: string; warnings: string[]; steps: unknown[] }
  }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/simulate`)
  }

  listJobs(): Promise<{ jobs: DesktopJob[] }> {
    return this.get('/v1/jobs')
  }

  approveJob(id: string): Promise<{ job: DesktopJob }> {
    return this.post(`/v1/jobs/${encodeURIComponent(id)}/approve`)
  }

  cancelJob(id: string): Promise<{ job: DesktopJob }> {
    return this.post(`/v1/jobs/${encodeURIComponent(id)}/cancel`)
  }

  saveLlmSettings(input: {
    provider: 'anthropic' | 'openai' | 'gemini' | 'compatible'
    modelId: string
    apiKey?: string
    fastModelId?: string
    baseUrl?: string
  }): Promise<{ settings: DesktopLlmSettings }> {
    return this.post('/v1/settings/llm', input)
  }

  listSkills(): Promise<{ skills: Array<{ name: string; description: string; source: string }> }> {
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
      try {
        const res = await fetch(`${this.baseUrl}/v1/events`, {
          headers: { authorization: `Bearer ${this.conn.token}` },
          signal: ac.signal,
        })
        if (!res.ok || !res.body) return
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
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
      } catch {
        // closed or aborted
      }
    }
    void run()
    return () => ac.abort()
  }
}
