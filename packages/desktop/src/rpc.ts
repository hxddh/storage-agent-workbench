/**
 * Ultra-thin HTTP + SSE RPC client shared by the NSH Native Shell desktop app
 * and desktop integration tests. Talks exclusively to `sagent serve` on 127.0.0.1.
 */

export interface DesktopConnection {
  baseUrl: string
  token: string
}

export interface DesktopHealth {
  ok: boolean
  version: string
  hasModel: boolean
}

export interface DesktopAccount {
  id: string
  name: string
  kind: string
  endpoint: string
  region: string
  env: string
  scope: { buckets: string[] }
  allowControlPlaneChanges: boolean
  allowDataPlaneJobs: boolean
}

export interface DesktopSession {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  inputTokens: number
  outputTokens: number
}

export interface DesktopMessage {
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
}

export interface DesktopPlan {
  id: string
  title: string
  summary: string
  accountName: string
  status: string
  steps: Array<{
    index: number
    service: string
    operation: string
    reason: string
    status: string
    input: unknown
    snapshot: unknown
  }>
}

export interface DesktopJob {
  id: string
  kind: string
  title: string
  status: string
  succeeded: number
  failed: number
  manifest: {
    objectCount: number
    totalBytes: number
    estimatedApiCostUsd: number
    irreversible: boolean
    warnings: string[]
    sampleKeys: string[]
  }
}

export interface DesktopWatch {
  id: string
  name: string
  accountId: string
  kind: string
  intervalMinutes: number
  enabled: boolean
  lastStatus: string
  lastSummary: string | null
}

export interface DesktopAlert {
  id: string
  watchId: string
  watchName: string
  severity: 'critical' | 'high' | 'medium' | 'info'
  title: string
  body: string
  bucket?: string | null
  acknowledged: boolean
  createdAt: string
}

export interface DesktopChannel {
  id: string
  name: string
  kind: 'webhook' | 'slack' | 'discord'
  url: string
  minSeverity: string
  hasSigningSecret: boolean
  lastDeliveryStatus: string
  lastError: string | null
}

export interface DesktopFleetAudit {
  report: {
    generatedAt: string
    elapsedMs: number
    postureScore: number
    grade: string
    summary: {
      accountsAudited: number
      bucketsAudited: number
      criticalCount: number
      highCount: number
      mediumCount: number
      lowCount: number
    }
    accounts: Array<{
      accountName: string
      provider: string
      env: string
      bucketsScanned: number
      findingsCount: number
      status: string
    }>
    findings: Array<{
      severity: string
      category: string
      accountName: string
      provider: string
      bucket: string
      title: string
      recommendation: string
    }>
  }
  markdown: string
  savedPath?: string
}

export interface DesktopAuditState {
  valid: boolean
  count: number
}

/** Parse one Server-Sent Events frame into a JSON object if it carries `data:`. */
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
  constructor(private readonly conn: DesktopConnection) {}

  get baseUrl(): string {
    return this.conn.baseUrl.replace(/\/+$/, '')
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.conn.token}`,
    }
  }

  async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, { headers: this.headers() })
    const data = (await res.json()) as T & { error?: string }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : '{}',
    })
    const data = (await res.json()) as T & { error?: string }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  async del<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'DELETE',
      headers: this.headers(),
    })
    const data = (await res.json()) as T & { error?: string }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  health(): Promise<DesktopHealth> {
    return this.get<DesktopHealth>('/v1/health')
  }

  listAccounts(): Promise<{ accounts: DesktopAccount[] }> {
    return this.get('/v1/accounts')
  }

  saveAccount(input: {
    name: string
    kind?: string
    endpoint?: string
    region?: string
    env?: string
    auth: 'keys' | 'profile'
    profile?: string
    accessKeyId?: string
    secretAccessKey?: string
    scope?: { buckets: string[] }
    allowControlPlaneChanges?: boolean
    allowDataPlaneJobs?: boolean
    requireDualApproval?: boolean
  }): Promise<{ account: DesktopAccount }> {
    return this.post('/v1/accounts', input)
  }

  probeAccount(id: string): Promise<{ capabilities: Record<string, unknown> }> {
    return this.post(`/v1/accounts/${encodeURIComponent(id)}/probe`)
  }

  listSessions(): Promise<{ sessions: DesktopSession[] }> {
    return this.get('/v1/sessions')
  }

  createSession(title?: string): Promise<{ session: DesktopSession }> {
    return this.post('/v1/sessions', { title })
  }

  deleteSession(id: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/sessions/${encodeURIComponent(id)}`)
  }

  getMessages(sessionId: string): Promise<{ messages: DesktopMessage[] }> {
    return this.get(`/v1/sessions/${encodeURIComponent(sessionId)}/messages`)
  }

  /**
   * Stream a live agent turn over SSE.
   * Uses `res.body.getReader()` when available, or falls back to parsing `res.text()`
   * cleanly on runtimes without incremental ReadableStream chunks.
   */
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
    if (!res.ok) {
      throw new Error((await res.text()) || `HTTP ${res.status}`)
    }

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

    const fullText = await res.text()
    for (const frame of fullText.split('\n\n')) {
      const parsed = parseSseFrame(frame)
      if (parsed) onEvent(parsed)
    }
  }

  listPlans(): Promise<{ plans: DesktopPlan[] }> {
    return this.get('/v1/plans')
  }

  approvePlan(id: string, approver?: string): Promise<{ plan: DesktopPlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/approve`, approver ? { approver } : {})
  }

  exportPlanIac(
    id: string,
    format: 'terraform' | 'cloudformation' = 'terraform',
  ): Promise<{ planId: string; format: string; filename: string; content: string }> {
    return this.get(`/v1/plans/${encodeURIComponent(id)}/iac?format=${format}`)
  }

  rejectPlan(id: string): Promise<{ plan: DesktopPlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/reject`)
  }

  rollbackPlan(id: string): Promise<{ plan: DesktopPlan }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/rollback`)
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

  runSql(params: {
    sql: string
    mode: 'sql' | 'bucket_listing'
    bucket?: string
    accountId?: string
  }): Promise<{ columns: string[]; rows: Record<string, unknown>[]; elapsedMs: number }> {
    return this.post('/v1/sql', params)
  }

  runFleetAudit(saveMarkdown = true): Promise<DesktopFleetAudit> {
    return this.post('/v1/fleet/audit', { saveMarkdown })
  }

  listWatches(): Promise<{ watches: DesktopWatch[] }> {
    return this.get('/v1/watches')
  }

  runWatch(id: string): Promise<{ report: { status: string; summary: string } }> {
    return this.post(`/v1/watches/${encodeURIComponent(id)}/run`)
  }

  listAlerts(unreadOnly = false): Promise<{ alerts: DesktopAlert[] }> {
    return this.get(unreadOnly ? '/v1/alerts?unread=1' : '/v1/alerts')
  }

  ackAlert(id: string): Promise<{ acknowledged: boolean }> {
    return this.post(`/v1/alerts/${encodeURIComponent(id)}/ack`)
  }

  ackAllAlerts(): Promise<{ acknowledged: boolean }> {
    return this.post('/v1/alerts/ack-all')
  }

  listChannels(): Promise<{ channels: DesktopChannel[] }> {
    return this.get('/v1/watch-channels')
  }

  testChannel(id: string): Promise<{ delivery: { ok: boolean; error?: string } }> {
    return this.post(`/v1/watch-channels/${encodeURIComponent(id)}/test`)
  }

  verifyAudit(): Promise<DesktopAuditState> {
    return this.get('/v1/audit/verify')
  }
}
