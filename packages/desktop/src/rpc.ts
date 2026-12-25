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

  exportPlanGitOps(
    id: string,
    format: 'terraform' | 'cloudformation' = 'terraform',
  ): Promise<{
    planId: string
    branchName: string
    commitMessage: string
    prTitle: string
    prBody: string
    files: Array<{ path: string; content: string }>
  }> {
    return this.get(`/v1/plans/${encodeURIComponent(id)}/gitops?format=${format}`)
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

  // LLM Config Center (Vault-sealed)
  getLlmSettings(): Promise<{ settings: DesktopLlmSettings }> {
    return this.get('/v1/settings/llm')
  }

  saveLlmSettings(input: {
    provider: 'anthropic' | 'openai' | 'gemini' | 'compatible'
    modelId: string
    apiKey?: string
    baseUrl?: string
    fastModelId?: string
  }): Promise<{ settings: DesktopLlmSettings }> {
    return this.post('/v1/settings/llm', input)
  }

  testLlmConnection(override?: {
    provider: 'anthropic' | 'openai' | 'gemini' | 'compatible'
    modelId: string
    apiKey?: string
    baseUrl?: string
  }): Promise<{
    ok: boolean
    provider: string
    modelId: string
    latencyMs: number
    reply?: string
    error?: string
  }> {
    return this.post('/v1/settings/llm/test', override ?? {})
  }

  // Topology & Exemption Memory
  listMemory(): Promise<{ items: DesktopMemoryItem[] }> {
    return this.get('/v1/memory')
  }

  upsertMemory(input: {
    accountId?: string
    bucket?: string
    category: 'bucket_profile' | 'cost_baseline' | 'exemption' | 'note'
    key: string
    value: string
    reason?: string
  }): Promise<{ item: DesktopMemoryItem }> {
    return this.post('/v1/memory', input)
  }

  deleteMemory(id: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/memory/${encodeURIComponent(id)}`)
  }

  // Visual Bucket / Object / Parquet Browser
  browseBuckets(
    accountId?: string,
  ): Promise<{ buckets: Array<{ Name?: string; CreationDate?: string }> }> {
    const q = accountId ? `?accountId=${encodeURIComponent(accountId)}` : ''
    return this.get(`/v1/browse/buckets${q}`)
  }

  browseObjects(
    bucket: string,
    prefix = '',
    accountId?: string,
  ): Promise<{
    bucket: string
    prefix: string
    folders: string[]
    objects: DesktopBrowseObject[]
    truncated: boolean
  }> {
    const parts = [`bucket=${encodeURIComponent(bucket)}`]
    if (prefix) parts.push(`prefix=${encodeURIComponent(prefix)}`)
    if (accountId) parts.push(`accountId=${encodeURIComponent(accountId)}`)
    return this.get(`/v1/browse/objects?${parts.join('&')}`)
  }

  inspectObject(bucket: string, key: string, accountId?: string): Promise<DesktopObjectDetail> {
    const parts = [`bucket=${encodeURIComponent(bucket)}`, `key=${encodeURIComponent(key)}`]
    if (accountId) parts.push(`accountId=${encodeURIComponent(accountId)}`)
    return this.get(`/v1/browse/object?${parts.join('&')}`)
  }

  presignObject(
    bucket: string,
    key: string,
    accountId?: string,
    expiresInSeconds = 300,
  ): Promise<{ url: string; expiresInSeconds: number }> {
    return this.post('/v1/browse/presign', { accountId, bucket, key, expiresInSeconds })
  }

  discoverOnboarding(): Promise<{ discovered: Record<string, unknown> }> {
    return this.get('/v1/onboarding/discover')
  }

  getEvidence(
    sessionId: string,
    callId: string,
  ): Promise<{ text: string; offset: number; end: number; total: number }> {
    return this.get(`/v1/evidence/${encodeURIComponent(sessionId)}/${encodeURIComponent(callId)}`)
  }

  cancelTurn(
    sessionId: string,
    reason = 'Cancelled from Desktop',
  ): Promise<{ cancelled: boolean }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, { reason })
  }

  steerTurn(sessionId: string, note: string): Promise<{ queued: boolean }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/steer`, { note })
  }

  forkSession(sessionId: string, title?: string): Promise<{ session: DesktopSession }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/fork`, { title })
  }

  getTraces(sessionId: string): Promise<{ spans: Array<Record<string, unknown>> }> {
    return this.get(`/v1/sessions/${encodeURIComponent(sessionId)}/traces`)
  }

  verifyPlan(id: string): Promise<{ planId: string; verified: boolean; checks: unknown[] }> {
    return this.post(`/v1/plans/${encodeURIComponent(id)}/verify`)
  }

  listMcpServers(): Promise<{
    servers: Array<{
      id: string
      name: string
      transport: string
      discoveredToolCount: number
      lastError?: string | null
    }>
    activeTools: Array<{ name: string; description: string; readOnly: boolean }>
  }> {
    return this.get('/v1/mcp/servers')
  }

  addMcpServer(input: {
    name: string
    transport: 'http' | 'stdio'
    url?: string
    command?: string
    args?: string[]
    allowLoopback?: boolean
    autoSync?: boolean
  }): Promise<{ server: Record<string, unknown>; tools?: string[] }> {
    return this.post('/v1/mcp/servers', input)
  }

  syncMcpAll(): Promise<{ synced: number; tools: string[]; errors: Record<string, string> }> {
    return this.post('/v1/mcp/sync')
  }

  removeMcpServer(id: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/mcp/servers/${encodeURIComponent(id)}`)
  }

  listSkills(): Promise<{
    skills: Array<{ name: string; description: string; source: string }>
  }> {
    return this.get('/v1/skills')
  }

  saveSkill(input: {
    name: string
    description?: string
    body: string
  }): Promise<{ skill: unknown }> {
    return this.post('/v1/skills', input)
  }

  deleteSkill(name: string): Promise<{ deleted: boolean }> {
    return this.del(`/v1/skills/${encodeURIComponent(name)}`)
  }

  simulatePlan(planId: string): Promise<{
    simulation: {
      planId: string
      overallRisk: 'safe' | 'caution' | 'danger'
      warnings: string[]
      steps: Array<{
        stepId: string
        action: string
        bucket: string
        publicBefore: boolean
        publicAfter: boolean
        summary: string
      }>
    }
  }> {
    return this.get(`/v1/plans/${encodeURIComponent(planId)}/simulate`)
  }

  searchSessions(query: string): Promise<{
    results: Array<{ sessionId: string; title: string; matchCount: number; snippet: string }>
  }> {
    return this.get(`/v1/sessions/search?q=${encodeURIComponent(query)}`)
  }

  getPostmortem(sessionId: string): Promise<{
    sessionId: string
    title: string
    markdown: string
    evidenceIds: string[]
  }> {
    return this.get(`/v1/sessions/${encodeURIComponent(sessionId)}/postmortem`)
  }

  reviewIac(
    content: string,
    filename = 'input.tf',
  ): Promise<{
    report: { summary: { critical: number; high: number; score: number; passed: boolean } }
    markdown: string
  }> {
    return this.post('/v1/ci/review', { content, filename })
  }

  rotateVaultKey(): Promise<{
    rotation: {
      rotatedAt: string
      backend: string
      reencryptedCount: number
      keyFingerprint: string
    }
  }> {
    return this.post('/v1/vault/rotate')
  }

  learnSession(
    sessionId: string,
    name?: string,
  ): Promise<{ skill: { name: string; description: string; path: string } }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/learn`, name ? { name } : {})
  }

  abortSession(sessionId: string): Promise<{ cancelled: boolean }> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/cancel`)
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

export interface DesktopLlmSettings {
  configured: boolean
  source: 'vault' | 'env' | 'none'
  provider?: 'anthropic' | 'openai' | 'gemini' | 'compatible'
  modelId?: string
  fastModelId?: string | null
  baseUrl?: string | null
  hasApiKey: boolean
  apiKeyMasked?: string
  updatedAt?: string | null
}

export interface DesktopMemoryItem {
  id: string
  accountId: string | null
  bucket: string | null
  category: 'bucket_profile' | 'cost_baseline' | 'exemption' | 'note'
  key: string
  value: string
  reason?: string | null
  updatedAt: string
}

export interface DesktopBrowseObject {
  key: string
  size: number
  lastModified: string | null
  storageClass: string
  etag: string | null
}

export interface DesktopObjectDetail {
  bucket: string
  key: string
  head: Record<string, unknown> | null
  acl: Record<string, unknown> | null
  versions: Record<string, unknown> | null
  parquetPreview: { columns: string[]; rows: Record<string, unknown>[]; rowCount: number } | null
  textPreview: string | null
}
