import { useCallback, useEffect, useMemo, useState } from 'react'
import { RpcClient } from './api'
import { type CommandAction, CommandPalette } from './components/CommandPalette'
import { MarkdownView } from './components/MarkdownView'
import { OnboardingWizard } from './components/OnboardingWizard'
import { SqlBarChart } from './components/SqlBarChart'

type Tab =
  | 'agent'
  | 'browser'
  | 'accounts'
  | 'sql'
  | 'diagnose'
  | 'governance'
  | 'watches'
  | 'settings'
  | 'audit'

interface AccountSummary {
  id: string
  name: string
  kind: string
  endpoint: string
  region: string
  env: string
  scope: { buckets: string[] }
  allowControlPlaneChanges: boolean
  allowDataPlaneJobs: boolean
  capabilities: Record<string, boolean | string | undefined>
}

interface ChangePlan {
  id: string
  title: string
  summary: string
  accountName: string
  status: string
  preflightNotes: string[]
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

interface BatchJob {
  id: string
  kind: string
  title: string
  status: string
  processed: number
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

interface WatchConfig {
  id: string
  name: string
  accountId: string
  kind: string
  intervalMinutes: number
  enabled: boolean
  buckets: string[]
  lastRunAt: string | null
  lastStatus: string
  lastSummary: string | null
}

interface WatchAlert {
  id: string
  watchId: string
  watchName: string
  accountId: string
  severity: 'critical' | 'high' | 'medium' | 'info'
  title: string
  body: string
  bucket?: string | null
  acknowledged: boolean
  createdAt: string
}

interface WatchChannel {
  id: string
  name: string
  kind: 'webhook' | 'slack' | 'discord'
  url: string
  minSeverity: 'critical' | 'high' | 'medium' | 'info'
  enabled: boolean
  hasSigningSecret: boolean
  lastDeliveryStatus: string
  lastError: string | null
}

interface AuditEntry {
  id: number
  timestamp: string
  risk: string
  actor: string
  action: string
  target: string
  outcome: string
  detail?: string | null
  hash: string
}

interface SessionSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  inputTokens: number
  outputTokens: number
}

interface SessionMessage {
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
}

function bootstrapToken(): string {
  const hash = window.location.hash
  const match = /token=([^&]+)/.exec(hash)
  if (match?.[1]) {
    const tok = decodeURIComponent(match[1])
    sessionStorage.setItem('sagent_token', tok)
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    return tok
  }
  return sessionStorage.getItem('sagent_token') ?? ''
}

export function App() {
  const [token, setToken] = useState<string>(bootstrapToken)
  const [tokenDraft, setTokenDraft] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [tab, setTab] = useState<Tab>('agent')
  const [error, setError] = useState<string | null>(null)

  const client = useMemo(() => (token ? new RpcClient({ baseUrl, token }) : null), [baseUrl, token])

  // Shared state
  const [accounts, setAccounts] = useState<AccountSummary[]>([])
  const [plans, setPlans] = useState<ChangePlan[]>([])
  const [jobs, setJobs] = useState<BatchJob[]>([])
  const [watches, setWatches] = useState<WatchConfig[]>([])
  const [alerts, setAlerts] = useState<WatchAlert[]>([])
  const [channels, setChannels] = useState<WatchChannel[]>([])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [auditChain, setAuditChain] = useState<{ valid: boolean; count: number } | null>(null)

  // Agent Console state (v48 Frontier Harness)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [sessionMessages, setSessionMessages] = useState<SessionMessage[]>([])
  const [prompt, setPrompt] = useState('')
  const [steerNote, setSteerNote] = useState('')
  const [running, setRunning] = useState(false)
  const [events, setEvents] = useState<Record<string, unknown>[]>([])
  const [answer, setAnswer] = useState('')
  const [liveCost, setLiveCost] = useState<{
    modelId: string
    estimatedCostUsd: number
    cacheHitRatioPct: number
  } | null>(null)
  const [livePlanSteps, setLivePlanSteps] = useState<
    Array<{ id: string; title: string; status: string; note?: string }>
  >([])
  const [liveAsk, setLiveAsk] = useState<{ question: string; options: string[] } | null>(null)
  const [evidenceDrawer, setEvidenceDrawer] = useState<{
    callId: string
    text: string
    total: number
  } | null>(null)

  // Account form
  const [accName, setAccName] = useState('')
  const [accKind, setAccKind] = useState('aws-s3')
  const [accEnv, setAccEnv] = useState('readonly')
  const [accEndpoint, setAccEndpoint] = useState('')
  const [accRegion, setAccRegion] = useState('us-east-1')
  const [accKey, setAccKey] = useState('')
  const [accSecret, setAccSecret] = useState('')
  const [accBuckets, setAccBuckets] = useState('')
  const [accAllowL2, setAccAllowL2] = useState(false)
  const [accAllowL3, setAccAllowL3] = useState(false)

  // DuckDB SQL Lab state
  const [sqlText, setSqlText] = useState(
    'SELECT prefix1, COUNT(*) AS files, SUM(size) AS total_bytes FROM objects GROUP BY 1 ORDER BY 3 DESC',
  )
  const [sqlMode, setSqlMode] = useState<'sql' | 'bucket_listing'>('bucket_listing')
  const [sqlBucket, setSqlBucket] = useState('')
  const [sqlAccount, setSqlAccount] = useState('')
  const [sqlResult, setSqlResult] = useState<{
    columns: string[]
    rows: Record<string, unknown>[]
    elapsedMs: number
  } | null>(null)

  // Truth Engines state
  const [presignedInput, setPresignedInput] = useState('')
  const [probeUrl, setProbeUrl] = useState('')
  const [costObjects, setCostObjects] = useState('5000000')
  const [costAvgKb, setCostAvgKb] = useState('16')
  const [costTarget, setCostTarget] = useState('STANDARD_IA')
  const [diagOutput, setDiagOutput] = useState<unknown>(null)

  // Watch Daemon form
  const [watchName, setWatchName] = useState('')
  const [watchKind, setWatchKind] = useState<
    'public_exposure' | 'multipart_leak' | 'version_bloat'
  >('public_exposure')
  const [watchAccount, setWatchAccount] = useState('')
  const [watchInterval, setWatchInterval] = useState('60')
  const [watchBuckets, setWatchBuckets] = useState('')

  // Notification Channel form
  const [chName, setChName] = useState('')
  const [chKind, setChKind] = useState<'webhook' | 'slack' | 'discord'>('slack')
  const [chUrl, setChUrl] = useState('')
  const [chMinSev, setChMinSev] = useState<'critical' | 'high' | 'medium' | 'info'>('medium')
  const [chSecret, setChSecret] = useState('')

  const refreshAll = useCallback(async () => {
    if (!client) return
    setError(null)
    try {
      const [a, p, j, w, al, ch, se, au, ver] = await Promise.all([
        client.get<{ accounts: AccountSummary[] }>('/v1/accounts'),
        client.get<{ plans: ChangePlan[] }>('/v1/plans'),
        client.get<{ jobs: BatchJob[] }>('/v1/jobs'),
        client.get<{ watches: WatchConfig[] }>('/v1/watches'),
        client.get<{ alerts: WatchAlert[] }>('/v1/alerts'),
        client.get<{ channels: WatchChannel[] }>('/v1/watch-channels'),
        client.get<{ sessions: SessionSummary[] }>('/v1/sessions'),
        client.get<{ entries: AuditEntry[] }>('/v1/audit'),
        client.get<{ valid: boolean; count: number }>('/v1/audit/verify'),
      ])
      setAccounts(a.accounts)
      setPlans(p.plans)
      setJobs(j.jobs)
      setWatches(w.watches)
      setAlerts(al.alerts)
      setChannels(ch.channels)
      setSessions(se.sessions)
      setAudit(au.entries)
      setAuditChain(ver)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [client])

  const [paletteOpen, setPaletteOpen] = useState(false)
  const [wizardOpen, setWizardOpen] = useState(false)
  const [liveSseConnected, setLiveSseConnected] = useState(false)
  const [sessionSearch, setSessionSearch] = useState('')
  const [planSimulations, setPlanSimulations] = useState<
    Record<string, { overallRisk: string; warnings: string[]; steps: Array<{ summary: string }> }>
  >({})

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  // Global Cmd+K / Ctrl+K Command Palette shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Subscribe to global `/v1/events` SSE hub for live Watch/Plan/Job updates
  useEffect(() => {
    if (!client) return
    const unsub = client.subscribeEvents((type) => {
      if (type === 'connected') {
        setLiveSseConnected(true)
        return
      }
      if (
        type === 'watch_alert' ||
        type === 'plan_status' ||
        type === 'job_progress' ||
        type === 'session_update' ||
        type === 'mcp_sync'
      ) {
        void refreshAll()
      }
    })
    return () => {
      setLiveSseConnected(false)
      unsub()
    }
  }, [client, refreshAll])

  if (!token) {
    return (
      <div className="auth-gate card">
        <h1>Storage Agent v2 Workbench</h1>
        <p style={{ color: 'var(--muted)', marginTop: 0 }}>
          Connect to your local <code>sagent serve</code> daemon using its Bearer token.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input
            placeholder="Daemon URL (blank = same origin)"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
          <input
            type="password"
            placeholder="Bearer token from `sagent serve`"
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
          />
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              const clean = tokenDraft.trim()
              if (!clean) return
              sessionStorage.setItem('sagent_token', clean)
              setToken(clean)
            }}
          >
            Connect
          </button>
        </div>
      </div>
    )
  }

  const pendingCount =
    plans.filter((p) => p.status === 'pending_approval').length +
    jobs.filter((j) => j.status === 'pending_approval').length
  const unreadAlerts = alerts.filter((a) => !a.acknowledged).length

  const createWatch = async () => {
    if (!client || !watchName.trim()) return
    setError(null)
    try {
      await client.post('/v1/watches', {
        name: watchName.trim(),
        kind: watchKind,
        accountId: watchAccount || undefined,
        intervalMinutes: Math.max(1, Number(watchInterval) || 60),
        buckets: watchBuckets
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      })
      setWatchName('')
      setWatchBuckets('')
      await refreshAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const addChannel = async () => {
    if (!client || !chName.trim() || !chUrl.trim()) return
    setError(null)
    try {
      await client.post('/v1/watch-channels', {
        name: chName.trim(),
        kind: chKind,
        url: chUrl.trim(),
        minSeverity: chMinSev,
        signingSecret: chSecret.trim() || undefined,
      })
      setChName('')
      setChUrl('')
      setChSecret('')
      await refreshAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const loadSession = async (sid: string) => {
    if (!client) return
    setSessionId(sid)
    setEvents([])
    setAnswer('')
    try {
      const res = await client.get<{ messages: SessionMessage[] }>(
        `/v1/sessions/${encodeURIComponent(sid)}/messages`,
      )
      setSessionMessages(res.messages)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const openEvidence = async (callId: string) => {
    if (!client || !sessionId) return
    try {
      const res = await client.get<{ text: string; total: number }>(
        `/v1/evidence/${encodeURIComponent(sessionId)}/${encodeURIComponent(callId)}`,
      )
      setEvidenceDrawer({ callId, text: res.text, total: res.total })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const sendPrompt = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? prompt).trim()
    if (!client || !text || running) return
    setRunning(true)
    setError(null)
    setEvents([])
    setAnswer('')
    setLiveAsk(null)
    try {
      let sid = sessionId
      if (!sid) {
        const created = await client.post<{ session: { id: string } }>('/v1/sessions', {
          title: text.slice(0, 60),
        })
        sid = created.session.id
        setSessionId(sid)
      }
      await client.streamTurn(sid, text, (ev) => {
        setEvents((prev) => [...prev, ev])
        if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
          setAnswer((prev) => prev + ev.delta)
        }
        if (ev.type === 'plan_progress' && Array.isArray(ev.steps)) {
          setLivePlanSteps(
            ev.steps as Array<{ id: string; title: string; status: string; note?: string }>,
          )
        }
        if (ev.type === 'cost_update') {
          setLiveCost({
            modelId: String(ev.modelId ?? ''),
            estimatedCostUsd: Number(ev.estimatedCostUsd ?? 0),
            cacheHitRatioPct: Number(ev.cacheHitRatioPct ?? 0),
          })
        }
        if (ev.type === 'ask' && typeof ev.question === 'string') {
          setLiveAsk({
            question: ev.question,
            options: Array.isArray(ev.options) ? (ev.options as string[]) : [],
          })
        }
        if (typeof ev.answer === 'string' && ev.answer) {
          setAnswer(ev.answer)
        }
        if (ev.error && typeof ev.error === 'string') {
          setError(ev.error)
        }
      })
      if (!overridePrompt) setPrompt('')
      await Promise.all([refreshAll(), loadSession(sid)])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunning(false)
    }
  }

  const saveAccount = async () => {
    if (!client || !accName.trim()) return
    setError(null)
    try {
      await client.post('/v1/accounts', {
        name: accName.trim(),
        kind: accKind,
        env: accEnv,
        endpoint: accEndpoint.trim(),
        region: accRegion.trim() || 'us-east-1',
        auth: 'keys',
        accessKeyId: accKey.trim(),
        secretAccessKey: accSecret.trim(),
        scope: {
          buckets: accBuckets
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        allowControlPlaneChanges: accAllowL2,
        allowDataPlaneJobs: accAllowL3,
      })
      setAccName('')
      setAccKey('')
      setAccSecret('')
      await refreshAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const runSql = async () => {
    if (!client) return
    setError(null)
    try {
      const res = await client.post<{
        columns: string[]
        rows: Record<string, unknown>[]
        elapsedMs: number
      }>('/v1/sql', {
        sql: sqlText,
        mode: sqlMode,
        bucket: sqlBucket || undefined,
        accountId: sqlAccount || undefined,
      })
      setSqlResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          Storage Agent v2
          <span>Zero-Trust Object Storage Core</span>
        </div>
        <button
          type="button"
          className={`nav-btn ${tab === 'agent' ? 'active' : ''}`}
          onClick={() => setTab('agent')}
        >
          Agent Console
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'browser' ? 'active' : ''}`}
          onClick={() => setTab('browser')}
        >
          Object Browser
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'accounts' ? 'active' : ''}`}
          onClick={() => setTab('accounts')}
        >
          Accounts <span className="pill">{accounts.length}</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'sql' ? 'active' : ''}`}
          onClick={() => setTab('sql')}
        >
          DuckDB SQL Lab
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'diagnose' ? 'active' : ''}`}
          onClick={() => setTab('diagnose')}
        >
          Truth Engines
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'governance' ? 'active' : ''}`}
          onClick={() => setTab('governance')}
        >
          Plans & Jobs
          {pendingCount > 0 && <span className="pill warn">{pendingCount}</span>}
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'watches' ? 'active' : ''}`}
          onClick={() => setTab('watches')}
        >
          Watch & Alerts
          {unreadAlerts > 0 && <span className="pill danger">{unreadAlerts}</span>}
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'settings' ? 'active' : ''}`}
          onClick={() => setTab('settings')}
        >
          LLM & Memory
        </button>
        <button
          type="button"
          className={`nav-btn ${tab === 'audit' ? 'active' : ''}`}
          onClick={() => setTab('audit')}
        >
          Audit Chain
          {auditChain && (
            <span className={`pill ${auditChain.valid ? 'ok' : 'danger'}`}>
              {auditChain.valid ? 'OK' : 'ERR'}
            </span>
          )}
        </button>
        <div
          style={{
            marginTop: 'auto',
            paddingTop: 12,
            borderTop: '1px solid var(--border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ fontSize: 11, color: 'var(--muted)' }}>
            Live Hub:{' '}
            <span className={`pill ${liveSseConnected ? 'ok' : ''}`}>
              {liveSseConnected ? 'SSE LIVE' : 'IDLE'}
            </span>
          </div>
          <button
            type="button"
            className="btn"
            style={{ width: '100%' }}
            onClick={() => setPaletteOpen(true)}
          >
            Command Palette (⌘K)
          </button>
          <button
            type="button"
            className="btn"
            style={{ width: '100%' }}
            onClick={() => setWizardOpen(true)}
          >
            Day-0 Setup Wizard
          </button>
          <button
            type="button"
            className="btn"
            style={{ width: '100%' }}
            onClick={() => void refreshAll()}
          >
            Refresh State
          </button>
        </div>
      </aside>

      <main className="main">
        {error && <div className="error-banner">{error}</div>}

        {tab === 'agent' && (
          <>
            <div
              className="row"
              style={{
                justifyContent: 'space-between',
                marginBottom: 12,
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <h1 style={{ margin: 0 }}>Agent Console</h1>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <input
                  style={{ width: 170 }}
                  placeholder="Search sessions…"
                  value={sessionSearch}
                  onChange={(e) => setSessionSearch(e.target.value)}
                />
                <select
                  value={sessionId ?? ''}
                  onChange={(e) => {
                    const val = e.target.value
                    if (!val) {
                      setSessionId(null)
                      setSessionMessages([])
                      setEvents([])
                      setAnswer('')
                    } else {
                      void loadSession(val)
                    }
                  }}
                >
                  <option value="">New Session ({sessions.length} saved)</option>
                  {sessions
                    .filter(
                      (s) =>
                        !sessionSearch.trim() ||
                        s.title.toLowerCase().includes(sessionSearch.trim().toLowerCase()),
                    )
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.title} ({s.inputTokens + s.outputTokens} tok)
                      </option>
                    ))}
                </select>
                {sessionId && (
                  <>
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        if (!client) return
                        const pm = await client.get<{ markdown: string }>(
                          `/v1/sessions/${encodeURIComponent(sessionId)}/postmortem`,
                        )
                        setEvidenceDrawer({
                          callId: `postmortem-${sessionId.slice(0, 8)}.md`,
                          text: pm.markdown,
                          total: pm.markdown.length,
                        })
                      }}
                    >
                      Postmortem
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        if (!client) return
                        const forked = await client.post<{ session: { id: string } }>(
                          `/v1/sessions/${encodeURIComponent(sessionId)}/fork`,
                          {},
                        )
                        await refreshAll()
                        await loadSession(forked.session.id)
                      }}
                    >
                      Fork Branch
                    </button>
                    <button
                      type="button"
                      className="btn danger"
                      onClick={async () => {
                        if (!client) return
                        await client.del(`/v1/sessions/${encodeURIComponent(sessionId)}`)
                        setSessionId(null)
                        setSessionMessages([])
                        setEvents([])
                        setAnswer('')
                        await refreshAll()
                      }}
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
            </div>
            <div className="card">
              <div className="row" style={{ marginBottom: 10 }}>
                <textarea
                  rows={3}
                  style={{ flex: 1 }}
                  placeholder="Ask anything about your object storage: e.g. 'Audit public exposure across all buckets', 'Explain why cross-account SSE-KMS returns 403', 'Simulate moving logs/ to Standard-IA'..."
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="btn primary"
                  disabled={running}
                  onClick={() => void sendPrompt()}
                >
                  {running ? 'Investigating…' : 'Run Agent Turn'}
                </button>
                {running && sessionId && (
                  <>
                    <button
                      type="button"
                      className="btn danger"
                      onClick={() =>
                        void client?.post(`/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, {
                          reason: 'Stopped from Web Workbench',
                        })
                      }
                    >
                      Stop Turn
                    </button>
                    <input
                      style={{ flex: 1, minWidth: 200 }}
                      placeholder="Mid-turn steer note (injected at next step)…"
                      value={steerNote}
                      onChange={(e) => setSteerNote(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        if (!client || !steerNote.trim()) return
                        await client.post(`/v1/sessions/${encodeURIComponent(sessionId)}/steer`, {
                          note: steerNote.trim(),
                        })
                        setSteerNote('')
                      }}
                    >
                      Steer
                    </button>
                  </>
                )}
                {sessionId && <span className="pill">session: {sessionId.slice(0, 8)}</span>}
                {liveCost && (
                  <span className="pill ok">
                    {liveCost.modelId} · ~${liveCost.estimatedCostUsd.toFixed(4)} · cache{' '}
                    {liveCost.cacheHitRatioPct}%
                  </span>
                )}
              </div>
            </div>

            {livePlanSteps.length > 0 && (
              <div className="card">
                <h2>Plan-Act-Verify Checklist</h2>
                {livePlanSteps.map((s) => (
                  <div key={s.id} className="trace-item">
                    <span
                      className={`pill ${s.status === 'confirmed' || s.status === 'done' ? 'ok' : s.status === 'in_progress' ? 'warn' : ''}`}
                    >
                      {s.status}
                    </span>{' '}
                    <strong>{s.title}</strong> {s.note ? `— ${s.note}` : ''}
                  </div>
                ))}
              </div>
            )}

            {liveAsk && (
              <div className="card">
                <h2>Agent Needs Clarification</h2>
                <p>{liveAsk.question}</p>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  {liveAsk.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className="btn primary"
                      onClick={() => void sendPrompt(opt)}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {sessionMessages.length > 0 && (
              <div className="card">
                <h2>Session Transcript</h2>
                {sessionMessages
                  .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
                  .map((m, idx) => (
                    <div key={`${m.role}-${idx}`} className="trace-item">
                      <span className={`pill ${m.role === 'user' ? 'warn' : 'ok'}`}>
                        {m.role.toUpperCase()}
                      </span>
                      <div style={{ marginTop: 6 }}>
                        <MarkdownView
                          text={m.content}
                          onOpenEvidence={(cid) => void openEvidence(cid)}
                          onRunSql={(sql) => {
                            setSqlText(sql)
                            setSqlMode('sql')
                            setTab('sql')
                          }}
                        />
                      </div>
                    </div>
                  ))}
              </div>
            )}

            {events.length > 0 && (
              <div className="card">
                <h2>Live Tool & Swarm Trace</h2>
                {events
                  .filter(
                    (e) =>
                      e.type === 'tool_start' ||
                      e.type === 'tool_end' ||
                      e.type === 'subagent_start' ||
                      e.type === 'subagent_end' ||
                      e.type === 'steer_applied' ||
                      e.type === 'plan_proposed' ||
                      e.type === 'job_proposed',
                  )
                  .map((e, i) => (
                    <div key={`${String(e.type)}-${i}`} className="trace-item">
                      <strong>{String(e.type)}</strong>{' '}
                      {e.role ? <span className="pill">swarm:{String(e.role)}</span> : null}{' '}
                      {e.tool ? `· ${String(e.tool)}` : ''}{' '}
                      {e.summary
                        ? `— ${String(e.summary)}`
                        : e.target
                          ? `— ${String(e.target)}`
                          : e.note
                            ? `— ${String(e.note)}`
                            : ''}{' '}
                      {e.evidenceId ? (
                        <button
                          type="button"
                          className="btn"
                          style={{ padding: '2px 8px', fontSize: 12 }}
                          onClick={() => void openEvidence(String(e.evidenceId))}
                        >
                          #ev-{String(e.evidenceId)}
                        </button>
                      ) : null}
                      {e.type === 'plan_proposed' && e.planId ? (
                        <span
                          className="row"
                          style={{ display: 'inline-flex', gap: 6, marginLeft: 8 }}
                        >
                          <button
                            type="button"
                            className="btn primary"
                            onClick={async () => {
                              await client?.post(
                                `/v1/plans/${encodeURIComponent(String(e.planId))}/approve`,
                                { approver: 'web-operator' },
                              )
                              await refreshAll()
                            }}
                          >
                            Approve Plan
                          </button>
                          <button
                            type="button"
                            className="btn"
                            onClick={async () => {
                              const res = await client?.post(
                                `/v1/plans/${encodeURIComponent(String(e.planId))}/verify`,
                              )
                              setEvidenceDrawer({
                                callId: `verify-${String(e.planId).slice(0, 8)}`,
                                text: JSON.stringify(res, null, 2),
                                total: 0,
                              })
                            }}
                          >
                            Verify Fix
                          </button>
                        </span>
                      ) : null}
                      {e.type === 'job_proposed' && e.jobId ? (
                        <button
                          type="button"
                          className="btn primary"
                          style={{ marginLeft: 8 }}
                          onClick={async () => {
                            await client?.post(
                              `/v1/jobs/${encodeURIComponent(String(e.jobId))}/approve`,
                            )
                            await refreshAll()
                          }}
                        >
                          Approve & Run Job
                        </button>
                      ) : null}
                    </div>
                  ))}
              </div>
            )}

            {evidenceDrawer && (
              <div className="card">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <h2 style={{ margin: 0 }}>Evidence Inspector: {evidenceDrawer.callId}</h2>
                  <button type="button" className="btn" onClick={() => setEvidenceDrawer(null)}>
                    Close
                  </button>
                </div>
                <pre style={{ maxHeight: 360, overflow: 'auto', marginTop: 8 }}>
                  {evidenceDrawer.text}
                </pre>
              </div>
            )}

            {answer && (
              <div className="card">
                <h2>Agent Answer</h2>
                <MarkdownView
                  text={answer}
                  onOpenEvidence={(cid) => void openEvidence(cid)}
                  onRunSql={(sql) => {
                    setSqlText(sql)
                    setSqlMode('sql')
                    setTab('sql')
                  }}
                />
              </div>
            )}
          </>
        )}

        {tab === 'accounts' && (
          <>
            <h1>Multi-Cloud Storage Accounts</h1>
            <div className="card">
              <h2>Add Storage Account</h2>
              <div className="grid-2" style={{ marginBottom: 10 }}>
                <input
                  placeholder="Account name"
                  value={accName}
                  onChange={(e) => setAccName(e.target.value)}
                />
                <select value={accKind} onChange={(e) => setAccKind(e.target.value)}>
                  <option value="aws-s3">AWS S3</option>
                  <option value="minio">MinIO</option>
                  <option value="r2">Cloudflare R2</option>
                  <option value="ceph-rgw">Ceph RGW</option>
                  <option value="oss">Alibaba OSS</option>
                  <option value="gcs">Google Cloud Storage (GCS)</option>
                  <option value="azure-blob">Azure Blob Storage</option>
                  <option value="s3-compatible">Generic S3-Compatible</option>
                </select>
                <select value={accEnv} onChange={(e) => setAccEnv(e.target.value)}>
                  <option value="readonly">readonly (L0/L1 only)</option>
                  <option value="dev">dev</option>
                  <option value="staging">staging</option>
                  <option value="prod">prod</option>
                </select>
                <input
                  placeholder="Endpoint URL (blank for AWS)"
                  value={accEndpoint}
                  onChange={(e) => setAccEndpoint(e.target.value)}
                />
                <input
                  placeholder="Region (e.g. us-east-1 or auto)"
                  value={accRegion}
                  onChange={(e) => setAccRegion(e.target.value)}
                />
                <input
                  placeholder="Bucket scope (comma-separated, blank=all)"
                  value={accBuckets}
                  onChange={(e) => setAccBuckets(e.target.value)}
                />
                <input
                  placeholder="Access Key ID / Project ID"
                  value={accKey}
                  onChange={(e) => setAccKey(e.target.value)}
                />
                <input
                  type="password"
                  placeholder="Secret Key / Bearer Token (sealed in Vault)"
                  value={accSecret}
                  onChange={(e) => setAccSecret(e.target.value)}
                />
              </div>
              <div className="row">
                <label className="row" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={accAllowL2}
                    onChange={(e) => setAccAllowL2(e.target.checked)}
                  />
                  Allow L2 Control-Plane Plans
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={accAllowL3}
                    onChange={(e) => setAccAllowL3(e.target.checked)}
                  />
                  Allow L3 Data-Plane Jobs
                </label>
                <button type="button" className="btn primary" onClick={() => void saveAccount()}>
                  Save Account
                </button>
              </div>
            </div>

            <div className="card">
              <h2>Configured Accounts</h2>
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Provider</th>
                    <th>Env</th>
                    <th>Scope</th>
                    <th>Governance</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <strong>{a.name}</strong>
                      </td>
                      <td>
                        <span className="pill">{a.kind}</span>
                      </td>
                      <td>
                        <span
                          className={`pill ${a.env === 'prod' ? 'danger' : a.env === 'readonly' ? 'ok' : 'warn'}`}
                        >
                          {a.env}
                        </span>
                      </td>
                      <td>{a.scope.buckets.length ? a.scope.buckets.join(', ') : 'all buckets'}</td>
                      <td>
                        L2:{a.allowControlPlaneChanges ? 'on' : 'off'} · L3:
                        {a.allowDataPlaneJobs ? 'on' : 'off'}
                      </td>
                      <td className="row">
                        <button
                          type="button"
                          className="btn"
                          onClick={async () => {
                            await client?.post(`/v1/accounts/${encodeURIComponent(a.id)}/probe`)
                            await refreshAll()
                          }}
                        >
                          Probe
                        </button>
                        <button
                          type="button"
                          className="btn danger"
                          onClick={async () => {
                            await client?.del(`/v1/accounts/${encodeURIComponent(a.id)}`)
                            await refreshAll()
                          }}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                  {accounts.length === 0 && (
                    <tr>
                      <td colSpan={6} style={{ color: 'var(--muted)' }}>
                        No accounts configured yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}

        {tab === 'sql' && (
          <>
            <h1>DuckDB Analytical SQL Lab</h1>
            <div className="card">
              <div className="row" style={{ marginBottom: 10 }}>
                <select
                  value={sqlMode}
                  onChange={(e) => setSqlMode(e.target.value as 'sql' | 'bucket_listing')}
                >
                  <option value="bucket_listing">
                    Live Parallel Bucket Listing (`objects` table)
                  </option>
                  <option value="sql">Direct DuckDB SQL (`s3://` or workspace files)</option>
                </select>
                <select value={sqlAccount} onChange={(e) => setSqlAccount(e.target.value)}>
                  <option value="">Default Account</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                {sqlMode === 'bucket_listing' && (
                  <input
                    placeholder="Bucket name"
                    value={sqlBucket}
                    onChange={(e) => setSqlBucket(e.target.value)}
                  />
                )}
              </div>
              <textarea
                className="mono"
                rows={5}
                style={{ width: '100%', marginBottom: 10 }}
                value={sqlText}
                onChange={(e) => setSqlText(e.target.value)}
              />
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn primary" onClick={() => void runSql()}>
                  Execute Read-Only DuckDB SQL
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    if (!client) return
                    const exp = await client.post<{ body: string; filename: string }>(
                      '/v1/sql/export',
                      { sql: sqlText, format: 'csv', accountId: sqlAccount || undefined },
                    )
                    const blob = new Blob([exp.body], { type: 'text/csv;charset=utf-8' })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = exp.filename
                    a.click()
                    URL.revokeObjectURL(url)
                  }}
                >
                  Export CSV
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    if (!client) return
                    const exp = await client.post<{ body: string; filename: string }>(
                      '/v1/sql/export',
                      { sql: sqlText, format: 'jsonl', accountId: sqlAccount || undefined },
                    )
                    const blob = new Blob([exp.body], {
                      type: 'application/x-ndjson;charset=utf-8',
                    })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = exp.filename
                    a.click()
                    URL.revokeObjectURL(url)
                  }}
                >
                  Export JSONL
                </button>
              </div>
            </div>
            {sqlResult && (
              <div className="card">
                <h2>
                  Result ({sqlResult.rows.length} rows · {sqlResult.elapsedMs}ms)
                </h2>
                <SqlBarChart columns={sqlResult.columns} rows={sqlResult.rows} />
                <table>
                  <thead>
                    <tr>
                      {sqlResult.columns.map((c) => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sqlResult.rows.slice(0, 200).map((r, i) => (
                      <tr key={i}>
                        {sqlResult.columns.map((c) => (
                          <td key={c}>{String(r[c] ?? '')}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        {tab === 'diagnose' && (
          <>
            <h1>Deterministic Truth Engines</h1>
            <div className="grid-2">
              <div className="card">
                <h2>SigV4 Presigned URL Debugger</h2>
                <textarea
                  className="mono"
                  rows={3}
                  style={{ width: '100%', marginBottom: 8 }}
                  placeholder="Paste an S3 presigned URL..."
                  value={presignedInput}
                  onChange={(e) => setPresignedInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn primary"
                  onClick={async () => {
                    setDiagOutput(
                      await client?.post('/v1/diagnose', {
                        kind: 'presigned_url',
                        url: presignedInput,
                      }),
                    )
                  }}
                >
                  Diagnose URL
                </button>
              </div>

              <div className="card">
                <h2>Lifecycle & 128 KiB Cost Simulator</h2>
                <div className="row" style={{ marginBottom: 8 }}>
                  <input
                    style={{ width: 120 }}
                    value={costObjects}
                    onChange={(e) => setCostObjects(e.target.value)}
                    placeholder="Objects"
                  />
                  <input
                    style={{ width: 100 }}
                    value={costAvgKb}
                    onChange={(e) => setCostAvgKb(e.target.value)}
                    placeholder="Avg KiB"
                  />
                  <select value={costTarget} onChange={(e) => setCostTarget(e.target.value)}>
                    <option value="STANDARD_IA">STANDARD_IA</option>
                    <option value="GLACIER_IR">GLACIER_IR</option>
                    <option value="INTELLIGENT_TIERING">INTELLIGENT_TIERING</option>
                    <option value="DEEP_ARCHIVE">DEEP_ARCHIVE</option>
                  </select>
                </div>
                <button
                  type="button"
                  className="btn primary"
                  onClick={async () => {
                    setDiagOutput(
                      await client?.post('/v1/diagnose', {
                        kind: 'cost_sim',
                        simulation: {
                          cohorts: [
                            {
                              label: 'cohort-1',
                              objectCount: Number(costObjects) || 100000,
                              avgObjectBytes: (Number(costAvgKb) || 16) * 1024,
                              currentClass: 'STANDARD',
                            },
                          ],
                          targetClass: costTarget,
                        },
                      }),
                    )
                  }}
                >
                  Simulate ROI
                </button>
              </div>

              <div className="card">
                <h2>DNS-Pinned Unsigned Net Probe</h2>
                <input
                  style={{ width: '100%', marginBottom: 8 }}
                  placeholder="https://bucket.s3.us-east-1.amazonaws.com/"
                  value={probeUrl}
                  onChange={(e) => setProbeUrl(e.target.value)}
                />
                <button
                  type="button"
                  className="btn primary"
                  onClick={async () => {
                    if (!client) return
                    setDiagOutput(
                      await client.post('/v1/diagnose', {
                        kind: 'net_probe',
                        url: probeUrl,
                        method: 'HEAD',
                      }),
                    )
                  }}
                >
                  Run Unsigned Probe
                </button>
              </div>

              <div className="card">
                <h2>Multi-Account Fleet Posture Audit</h2>
                <p style={{ color: 'var(--muted)', fontSize: 12, marginTop: 0 }}>
                  Audits public exposure, default encryption, versioning, and stale multiparts
                  across all configured AWS / MinIO / R2 / GCS / Azure accounts.
                </p>
                <div className="row">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={async () => {
                      if (!client) return
                      setError(null)
                      try {
                        setDiagOutput(await client.post('/v1/fleet/audit', { saveMarkdown: true }))
                      } catch (err) {
                        setError(err instanceof Error ? err.message : String(err))
                      }
                    }}
                  >
                    Run Fleet Posture Audit
                  </button>
                </div>
              </div>
            </div>

            {diagOutput !== null && (
              <div className="card">
                <h2>Deterministic Output</h2>
                <pre>{JSON.stringify(diagOutput, null, 2)}</pre>
              </div>
            )}
          </>
        )}

        {tab === 'governance' && (
          <>
            <h1>Out-of-Band Governance Center (L2 Plans & L3 Batch Jobs)</h1>
            <div className="card">
              <h2>L2 Control-Plane Change Plans ({plans.length})</h2>
              {plans.map((p) => (
                <div key={p.id} className="card" style={{ background: 'var(--bg)' }}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <strong>
                      {p.title} ({p.accountName})
                    </strong>
                    <span
                      className={`pill ${p.status === 'applied' ? 'ok' : p.status === 'pending_approval' ? 'warn' : ''}`}
                    >
                      {p.status}
                    </span>
                  </div>
                  <p style={{ color: 'var(--muted)', margin: '6px 0' }}>{p.summary}</p>
                  {p.steps.map((s) => (
                    <div key={s.index} className="trace-item">
                      <div>
                        Step {s.index + 1}:{' '}
                        <strong>
                          {s.service}:{s.operation}
                        </strong>{' '}
                        — {s.reason} <span className="pill">{s.status}</span>
                      </div>
                      <details style={{ marginTop: 6 }}>
                        <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--muted)' }}>
                          Inspect Before Snapshot vs. Proposed Change Diff
                        </summary>
                        <div className="grid-2" style={{ marginTop: 6 }}>
                          <div>
                            <div style={{ fontSize: 11, color: 'var(--danger)', marginBottom: 4 }}>
                              - BEFORE (Captured Pre-Change Snapshot)
                            </div>
                            <pre style={{ maxHeight: 220, overflow: 'auto', fontSize: 11 }}>
                              {s.snapshot === null
                                ? '(absent / no prior configuration)'
                                : JSON.stringify(s.snapshot, null, 2)}
                            </pre>
                          </div>
                          <div>
                            <div style={{ fontSize: 11, color: 'var(--ok)', marginBottom: 4 }}>
                              + AFTER (Proposed API Input)
                            </div>
                            <pre style={{ maxHeight: 220, overflow: 'auto', fontSize: 11 }}>
                              {JSON.stringify(s.input, null, 2)}
                            </pre>
                          </div>
                        </div>
                      </details>
                    </div>
                  ))}
                  {planSimulations[p.id] && (
                    <div
                      className="trace-item"
                      style={{
                        marginTop: 8,
                        borderLeft: `3px solid ${planSimulations[p.id]!.overallRisk === 'danger' ? 'var(--danger)' : planSimulations[p.id]!.overallRisk === 'caution' ? 'var(--warn)' : 'var(--ok)'}`,
                      }}
                    >
                      <strong>
                        Pre-Apply Simulation Risk:{' '}
                        {planSimulations[p.id]!.overallRisk.toUpperCase()}
                      </strong>
                      {planSimulations[p.id]!.steps.map((st, idx) => (
                        <div key={idx} style={{ fontSize: 12, marginTop: 2 }}>
                          • {st.summary}
                        </div>
                      ))}
                      {planSimulations[p.id]!.warnings.map((w, idx) => (
                        <div key={idx} style={{ fontSize: 12, color: 'var(--warn)', marginTop: 2 }}>
                          ⚠ {w}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="row" style={{ marginTop: 10, flexWrap: 'wrap', gap: 6 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        if (!client) return
                        const res = await client.get<{
                          simulation: {
                            overallRisk: string
                            warnings: string[]
                            steps: Array<{ summary: string }>
                          }
                        }>(`/v1/plans/${encodeURIComponent(p.id)}/simulate`)
                        setPlanSimulations((prev) => ({ ...prev, [p.id]: res.simulation }))
                      }}
                    >
                      Simulate Impact
                    </button>
                    {(p.status === 'pending_approval' ||
                      p.status === 'awaiting_second_approval') && (
                      <>
                        <button
                          type="button"
                          className="btn ok"
                          onClick={async () => {
                            const reviewer =
                              p.status === 'awaiting_second_approval'
                                ? window.prompt('Second distinct reviewer name:', 'reviewer-2') ||
                                  'reviewer-2'
                                : 'operator-1'
                            try {
                              await client?.post(`/v1/plans/${p.id}/approve`, {
                                approver: reviewer,
                              })
                              await refreshAll()
                            } catch (err) {
                              setError(err instanceof Error ? err.message : String(err))
                            }
                          }}
                        >
                          {p.status === 'awaiting_second_approval'
                            ? '2nd Reviewer Approve & Apply'
                            : 'Approve & Apply'}
                        </button>
                        <button
                          type="button"
                          className="btn danger"
                          onClick={async () => {
                            await client?.post(`/v1/plans/${p.id}/reject`)
                            await refreshAll()
                          }}
                        >
                          Reject
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        if (!client) return
                        const exp = await client.get<{ filename: string; content: string }>(
                          `/v1/plans/${p.id}/iac?format=terraform`,
                        )
                        setDiagOutput(exp)
                        setTab('diagnose')
                      }}
                    >
                      Export Terraform
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        if (!client) return
                        const exp = await client.get<{ filename: string; content: string }>(
                          `/v1/plans/${p.id}/iac?format=cloudformation`,
                        )
                        setDiagOutput(exp)
                        setTab('diagnose')
                      }}
                    >
                      Export CFN
                    </button>
                    {(p.status === 'applied' || p.status === 'partially_failed') && (
                      <button
                        type="button"
                        className="btn danger"
                        onClick={async () => {
                          await client?.post(`/v1/plans/${p.id}/rollback`)
                          await refreshAll()
                        }}
                      >
                        Roll Back
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {plans.length === 0 && (
                <p style={{ color: 'var(--muted)' }}>No L2 change plans proposed yet.</p>
              )}
            </div>

            <div className="card">
              <h2>L3 Data-Plane Batch Jobs ({jobs.length})</h2>
              {jobs.map((j) => (
                <div key={j.id} className="card" style={{ background: 'var(--bg)' }}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <strong>
                      [{j.kind}] {j.title}{' '}
                      {j.manifest.irreversible && <span className="pill danger">IRREVERSIBLE</span>}
                    </strong>
                    <span
                      className={`pill ${j.status === 'completed' ? 'ok' : j.status === 'pending_approval' ? 'warn' : ''}`}
                    >
                      {j.status}
                    </span>
                  </div>
                  <p style={{ color: 'var(--muted)', margin: '6px 0' }}>
                    Objects: {j.manifest.objectCount} · Bytes: {j.manifest.totalBytes} · Est API
                    Cost: ${j.manifest.estimatedApiCostUsd} · Progress: {j.succeeded}/
                    {j.manifest.objectCount} (failed: {j.failed})
                  </p>
                  {j.manifest.warnings.length > 0 && (
                    <div
                      style={{
                        color: 'var(--warn)',
                        fontSize: 12,
                        marginBottom: 6,
                      }}
                    >
                      Warnings: {j.manifest.warnings.join(' · ')}
                    </div>
                  )}
                  {j.manifest.sampleKeys.length > 0 && (
                    <details style={{ marginBottom: 8 }}>
                      <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--muted)' }}>
                        Preview Blast-Radius Sample Keys ({j.manifest.sampleKeys.length})
                      </summary>
                      <pre style={{ maxHeight: 160, overflow: 'auto', fontSize: 11 }}>
                        {j.manifest.sampleKeys.join('\n')}
                      </pre>
                    </details>
                  )}
                  <div className="row">
                    {j.status === 'pending_approval' && (
                      <>
                        <button
                          type="button"
                          className="btn ok"
                          onClick={async () => {
                            await client?.post(`/v1/jobs/${j.id}/approve`)
                            await refreshAll()
                          }}
                        >
                          Approve & Run (with Canary)
                        </button>
                        <button
                          type="button"
                          className="btn danger"
                          onClick={async () => {
                            await client?.post(`/v1/jobs/${j.id}/cancel`)
                            await refreshAll()
                          }}
                        >
                          Cancel
                        </button>
                      </>
                    )}
                    {j.failed > 0 && (
                      <button
                        type="button"
                        className="btn"
                        onClick={async () => {
                          await client?.post(`/v1/jobs/${j.id}/retry`)
                          await refreshAll()
                        }}
                      >
                        Retry Dead-Letters
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {jobs.length === 0 && (
                <p style={{ color: 'var(--muted)' }}>No L3 batch jobs proposed yet.</p>
              )}
            </div>
          </>
        )}

        {tab === 'watches' && (
          <>
            <h1>Watch Daemon & Alert Inbox</h1>
            <div className="card">
              <h2>Create Zero-LLM Drift Watch</h2>
              <div className="grid-2" style={{ marginBottom: 10 }}>
                <input
                  placeholder="Watch name (e.g. prod-public-guard)"
                  value={watchName}
                  onChange={(e) => setWatchName(e.target.value)}
                />
                <select
                  value={watchKind}
                  onChange={(e) =>
                    setWatchKind(
                      e.target.value as 'public_exposure' | 'multipart_leak' | 'version_bloat',
                    )
                  }
                >
                  <option value="public_exposure">Public Exposure Guard (BPA + Policy)</option>
                  <option value="multipart_leak">Stale Multipart Upload Leak</option>
                  <option value="version_bloat">Version / Delete-Marker Bloat</option>
                </select>
                <select value={watchAccount} onChange={(e) => setWatchAccount(e.target.value)}>
                  <option value="">Default account</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.kind})
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={1}
                  placeholder="Interval (minutes)"
                  value={watchInterval}
                  onChange={(e) => setWatchInterval(e.target.value)}
                />
                <input
                  placeholder="Buckets filter (comma-separated, blank = all)"
                  value={watchBuckets}
                  onChange={(e) => setWatchBuckets(e.target.value)}
                />
              </div>
              <button type="button" className="btn primary" onClick={() => void createWatch()}>
                Create Watch
              </button>
            </div>

            <div className="card">
              <h2>Active Watches</h2>
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Kind</th>
                    <th>Interval</th>
                    <th>Last Status</th>
                    <th>Last Summary</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {watches.map((w) => (
                    <tr key={w.id}>
                      <td>
                        <strong>{w.name}</strong>
                      </td>
                      <td>
                        <code>{w.kind}</code>
                      </td>
                      <td>{w.intervalMinutes}m</td>
                      <td>
                        <span
                          className={`pill ${
                            w.lastStatus === 'ok'
                              ? 'ok'
                              : w.lastStatus === 'alert' || w.lastStatus === 'error'
                                ? 'danger'
                                : ''
                          }`}
                        >
                          {w.lastStatus}
                        </span>
                      </td>
                      <td style={{ fontSize: 12, color: 'var(--muted)' }}>
                        {w.lastSummary ?? 'Not yet run'}
                      </td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          <button
                            type="button"
                            className="btn"
                            onClick={async () => {
                              if (!client) return
                              try {
                                await client.post(`/v1/watches/${encodeURIComponent(w.id)}/run`)
                                await refreshAll()
                              } catch (err) {
                                setError(err instanceof Error ? err.message : String(err))
                              }
                            }}
                          >
                            Run Now
                          </button>
                          <button
                            type="button"
                            className="btn danger"
                            onClick={async () => {
                              if (!client) return
                              await client.del(`/v1/watches/${encodeURIComponent(w.id)}`)
                              await refreshAll()
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {watches.length === 0 && (
                <p style={{ color: 'var(--muted)' }}>No watches configured yet.</p>
              )}
            </div>

            <div className="card">
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                <h2 style={{ margin: 0 }}>Alert Inbox</h2>
                {unreadAlerts > 0 && (
                  <button
                    type="button"
                    className="btn"
                    onClick={async () => {
                      if (!client) return
                      await client.post('/v1/alerts/ack-all')
                      await refreshAll()
                    }}
                  >
                    Acknowledge All ({unreadAlerts})
                  </button>
                )}
              </div>
              {alerts.map((al) => (
                <div
                  key={al.id}
                  className="trace-item"
                  style={{ opacity: al.acknowledged ? 0.6 : 1 }}
                >
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div>
                      <span
                        className={`pill ${
                          al.severity === 'critical' || al.severity === 'high' ? 'danger' : 'warn'
                        }`}
                      >
                        {al.severity.toUpperCase()}
                      </span>{' '}
                      <strong>{al.title}</strong>{' '}
                      <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                        ({al.watchName} · {al.createdAt.slice(0, 19)})
                      </span>
                    </div>
                    {!al.acknowledged && (
                      <button
                        type="button"
                        className="btn"
                        onClick={async () => {
                          if (!client) return
                          await client.post(`/v1/alerts/${encodeURIComponent(al.id)}/ack`)
                          await refreshAll()
                        }}
                      >
                        Ack
                      </button>
                    )}
                  </div>
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--muted)' }}>{al.body}</div>
                </div>
              ))}
              {alerts.length === 0 && (
                <p style={{ color: 'var(--muted)' }}>No drift alerts recorded.</p>
              )}
            </div>

            <div className="card">
              <h2>Notification Channels (Webhook / Slack / Discord)</h2>
              <div className="grid-2" style={{ marginBottom: 10 }}>
                <input
                  placeholder="Channel name (e.g. sre-slack)"
                  value={chName}
                  onChange={(e) => setChName(e.target.value)}
                />
                <select
                  value={chKind}
                  onChange={(e) => setChKind(e.target.value as 'webhook' | 'slack' | 'discord')}
                >
                  <option value="slack">Slack Incoming Webhook</option>
                  <option value="discord">Discord Webhook</option>
                  <option value="webhook">Generic JSON Webhook (HMAC-SHA256)</option>
                </select>
                <input
                  placeholder="https://hooks.slack.com/services/..."
                  value={chUrl}
                  onChange={(e) => setChUrl(e.target.value)}
                />
                <select
                  value={chMinSev}
                  onChange={(e) =>
                    setChMinSev(e.target.value as 'critical' | 'high' | 'medium' | 'info')
                  }
                >
                  <option value="critical">Min severity: critical</option>
                  <option value="high">Min severity: high</option>
                  <option value="medium">Min severity: medium</option>
                  <option value="info">Min severity: info</option>
                </select>
                <input
                  type="password"
                  placeholder="Optional HMAC-SHA256 signing secret (sealed in Vault)"
                  value={chSecret}
                  onChange={(e) => setChSecret(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn primary"
                style={{ marginBottom: 12 }}
                onClick={() => void addChannel()}
              >
                Add Alert Channel
              </button>

              {channels.length > 0 && (
                <table>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Kind</th>
                      <th>Min Sev</th>
                      <th>Signing</th>
                      <th>Last Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {channels.map((ch) => (
                      <tr key={ch.id}>
                        <td>
                          <strong>{ch.name}</strong>
                        </td>
                        <td>
                          <code>{ch.kind}</code>
                        </td>
                        <td>{ch.minSeverity}</td>
                        <td>{ch.hasSigningSecret ? 'HMAC-SHA256' : 'none'}</td>
                        <td>
                          <span
                            className={`pill ${
                              ch.lastDeliveryStatus === 'ok'
                                ? 'ok'
                                : ch.lastDeliveryStatus === 'error'
                                  ? 'danger'
                                  : ''
                            }`}
                          >
                            {ch.lastDeliveryStatus}
                          </span>
                          {ch.lastError && (
                            <div style={{ fontSize: 11, color: 'var(--danger)' }}>
                              {ch.lastError}
                            </div>
                          )}
                        </td>
                        <td>
                          <div className="row" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="btn"
                              onClick={async () => {
                                if (!client) return
                                await client.post(
                                  `/v1/watch-channels/${encodeURIComponent(ch.id)}/test`,
                                )
                                await refreshAll()
                              }}
                            >
                              Test
                            </button>
                            <button
                              type="button"
                              className="btn danger"
                              onClick={async () => {
                                if (!client) return
                                await client.del(`/v1/watch-channels/${encodeURIComponent(ch.id)}`)
                                await refreshAll()
                              }}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        )}

        {tab === 'audit' && (
          <>
            <h1>Tamper-Evident Audit Chain</h1>
            {auditChain && (
              <div className="card row" style={{ justifyContent: 'space-between' }}>
                <div>
                  SHA-256 Hash Chain Status:{' '}
                  <strong style={{ color: auditChain.valid ? 'var(--ok)' : 'var(--danger)' }}>
                    {auditChain.valid ? 'VERIFIED INTACT' : 'TAMPER DETECTED'}
                  </strong>
                </div>
                <span className="pill">{auditChain.count} entries</span>
              </div>
            )}
            <div className="card">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Time</th>
                    <th>Risk</th>
                    <th>Actor</th>
                    <th>Action</th>
                    <th>Target</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.map((e) => (
                    <tr key={e.id}>
                      <td>{e.id}</td>
                      <td style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>
                        {e.timestamp.slice(11, 19)}
                      </td>
                      <td>
                        <span className="pill">{e.risk}</span>
                      </td>
                      <td>{e.actor}</td>
                      <td>
                        <code>{e.action}</code>
                      </td>
                      <td>
                        <code>{e.target}</code>
                      </td>
                      <td>
                        <span
                          className={`pill ${e.outcome === 'ok' ? 'ok' : e.outcome === 'refused' ? 'warn' : 'danger'}`}
                        >
                          {e.outcome}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {tab === 'browser' && client && (
          <WebObjectBrowserPanel client={client} accounts={accounts} />
        )}

        {tab === 'settings' && client && <WebLlmSettingsPanel client={client} />}
      </main>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        actions={
          [
            { id: 'tab-agent', group: 'View', label: 'Agent Console', run: () => setTab('agent') },
            {
              id: 'tab-browser',
              group: 'View',
              label: 'Object & Parquet Browser',
              run: () => setTab('browser'),
            },
            {
              id: 'tab-sql',
              group: 'View',
              label: 'DuckDB Analytical SQL Lab',
              run: () => setTab('sql'),
            },
            {
              id: 'tab-diag',
              group: 'View',
              label: 'Deterministic Truth Engines',
              run: () => setTab('diagnose'),
            },
            {
              id: 'tab-gov',
              group: 'View',
              label: 'Governance (L2 Plans & L3 Jobs)',
              run: () => setTab('governance'),
            },
            {
              id: 'tab-watch',
              group: 'View',
              label: 'Watch Daemon & Alerts',
              run: () => setTab('watches'),
            },
            {
              id: 'tab-accounts',
              group: 'View',
              label: 'Multi-Cloud Storage Accounts',
              run: () => setTab('accounts'),
            },
            {
              id: 'tab-settings',
              group: 'View',
              label: 'LLM, MCP & Skills Settings',
              run: () => setTab('settings'),
            },
            {
              id: 'tab-audit',
              group: 'View',
              label: 'Tamper-Evident Audit Chain',
              run: () => setTab('audit'),
            },
            {
              id: 'act-wizard',
              group: 'Action',
              label: 'Open Day-0 Onboarding Wizard',
              hint: 'Auto-discover AWS/GCP/Ollama',
              run: () => setWizardOpen(true),
            },
            {
              id: 'act-rotate-vault',
              group: 'Security',
              label: 'Rotate Vault Master Key',
              hint: 'Re-encrypt all secrets atomically',
              run: () => {
                if (client) void client.post('/v1/vault/rotate').then(() => refreshAll())
              },
            },
            ...sessions.slice(0, 8).map((s) => ({
              id: `sess-${s.id}`,
              group: 'Session',
              label: s.title,
              hint: `${s.inputTokens + s.outputTokens} tok`,
              run: () => {
                setTab('agent')
                void loadSession(s.id)
              },
            })),
          ] as CommandAction[]
        }
      />

      {wizardOpen && client && (
        <OnboardingWizard
          client={client}
          onClose={() => setWizardOpen(false)}
          onCompleted={refreshAll}
        />
      )}
    </div>
  )
}

function WebObjectBrowserPanel({
  client,
  accounts,
}: {
  client: RpcClient
  accounts: AccountSummary[]
}) {
  const [accountId, setAccountId] = useState('')
  const [buckets, setBuckets] = useState<Array<{ Name?: string }>>([])
  const [bucket, setBucket] = useState('')
  const [prefix, setPrefix] = useState('')
  const [folders, setFolders] = useState<string[]>([])
  const [objects, setObjects] = useState<
    Array<{ key: string; size: number; storageClass: string }>
  >([])
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const loadBuckets = async (acct = accountId) => {
    setErr(null)
    try {
      const q = acct ? `?accountId=${encodeURIComponent(acct)}` : ''
      const res = await client.get<{ buckets: Array<{ Name?: string }> }>(`/v1/browse/buckets${q}`)
      setBuckets(res.buckets)
      setBucket('')
      setPrefix('')
      setDetail(null)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }

  const openFolder = async (bkt: string, pfx = '') => {
    setErr(null)
    try {
      const q = new URLSearchParams({ bucket: bkt, prefix: pfx })
      if (accountId) q.set('accountId', accountId)
      const res = await client.get<{
        folders: string[]
        objects: Array<{ key: string; size: number; storageClass: string }>
      }>(`/v1/browse/objects?${q.toString()}`)
      setBucket(bkt)
      setPrefix(pfx)
      setFolders(res.folders)
      setObjects(res.objects)
      setDetail(null)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }

  const inspect = async (key: string) => {
    setErr(null)
    try {
      const q = new URLSearchParams({ bucket, key })
      if (accountId) q.set('accountId', accountId)
      const res = await client.get<Record<string, unknown>>(`/v1/browse/object?${q.toString()}`)
      setDetail(res)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <h1 style={{ margin: 0 }}>Object & Parquet Browser</h1>
        <div className="row" style={{ gap: 8 }}>
          <select
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value)
              void loadBuckets(e.target.value)
            }}
          >
            <option value="">Default Account</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.kind})
              </option>
            ))}
          </select>
          <button type="button" className="btn primary" onClick={() => void loadBuckets()}>
            Load Buckets
          </button>
        </div>
      </div>
      {err && <div className="error-banner">{err}</div>}
      {!bucket && (
        <div className="card">
          {buckets.length === 0 ? (
            <p className="muted">Click Load Buckets to browse your storage accounts.</p>
          ) : (
            buckets.map((b) => (
              <div
                key={b.Name}
                className="row"
                style={{ justifyContent: 'space-between', padding: '6px 0' }}
              >
                <code>s3://{b.Name}</code>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void openFolder(b.Name ?? '', '')}
                >
                  Open
                </button>
              </div>
            ))
          )}
        </div>
      )}
      {bucket && (
        <div className="card">
          <div className="row" style={{ gap: 8, marginBottom: 10 }}>
            <button
              type="button"
              className="btn"
              onClick={() => {
                const p = prefix.replace(/\/+$/, '')
                const idx = p.lastIndexOf('/')
                if (p) void openFolder(bucket, idx >= 0 ? `${p.slice(0, idx)}/` : '')
                else setBucket('')
              }}
            >
              ← Up
            </button>
            <strong>
              s3://{bucket}/{prefix}
            </strong>
          </div>
          {folders.map((f) => (
            <div key={f} style={{ padding: '4px 0' }}>
              <button type="button" className="btn" onClick={() => void openFolder(bucket, f)}>
                📁 {f}
              </button>
            </div>
          ))}
          {objects.map((o) => (
            <div
              key={o.key}
              className="row"
              style={{ justifyContent: 'space-between', padding: '4px 0', gap: 8 }}
            >
              <button type="button" className="btn" onClick={() => void inspect(o.key)}>
                {o.key}
              </button>
              <div className="row" style={{ gap: 6 }}>
                <span className="muted">
                  {o.size} B · {o.storageClass}
                </span>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    try {
                      const q = new URLSearchParams({ bucket, key: o.key })
                      if (accountId) q.set('accountId', accountId)
                      await client.downloadFile(
                        `/v1/browse/download?${q.toString()}`,
                        o.key.split('/').pop() || 'object.bin',
                      )
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : String(e))
                    }
                  }}
                >
                  Download
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    try {
                      const signed = await client.post<{ url: string; expiresInSeconds: number }>(
                        '/v1/browse/presign',
                        {
                          accountId: accountId || undefined,
                          bucket,
                          key: o.key,
                          expiresInSeconds: 300,
                        },
                      )
                      setDetail({
                        presignedUrl: signed.url,
                        expiresInSeconds: signed.expiresInSeconds,
                      })
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : String(e))
                    }
                  }}
                >
                  Presign 5m
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {detail && (
        <div className="card">
          <h3>Object Inspector & DuckDB Preview</h3>
          <pre style={{ maxHeight: 420, overflow: 'auto' }}>{JSON.stringify(detail, null, 2)}</pre>
        </div>
      )}
    </>
  )
}

function WebLlmSettingsPanel({ client }: { client: RpcClient }) {
  const [provider, setProvider] = useState<'anthropic' | 'openai' | 'gemini' | 'compatible'>(
    'anthropic',
  )
  const [modelId, setModelId] = useState('claude-sonnet-4-5')
  const [fastModelId, setFastModelId] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [status, setStatus] = useState('')
  const [memory, setMemory] = useState<
    Array<{
      id: string
      bucket: string | null
      category: string
      key: string
      value: string
      reason?: string | null
    }>
  >([])
  const [memBucket, setMemBucket] = useState('')
  const [memKey, setMemKey] = useState('public_exposure')
  const [memReason, setMemReason] = useState('')

  const load = useCallback(async () => {
    try {
      const [s, m] = await Promise.all([
        client.get<{
          settings: {
            provider?: 'anthropic' | 'openai' | 'gemini' | 'compatible'
            modelId?: string
            fastModelId?: string | null
            baseUrl?: string | null
            source?: string
            apiKeyMasked?: string
          }
        }>('/v1/settings/llm'),
        client.get<{
          items: Array<{
            id: string
            bucket: string | null
            category: string
            key: string
            value: string
            reason?: string | null
          }>
        }>('/v1/memory'),
      ])
      if (s.settings.provider) setProvider(s.settings.provider)
      if (s.settings.modelId) setModelId(s.settings.modelId)
      if (s.settings.fastModelId) setFastModelId(s.settings.fastModelId)
      if (s.settings.baseUrl) setBaseUrl(s.settings.baseUrl)
      setMemory(m.items)
    } catch {
      // ignore initial load error
    }
  }, [client])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <>
      <h1>LLM Config Center & Topology Memory</h1>
      <div className="card">
        <h3>Vault-Sealed LLM Provider</h3>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          <select
            value={provider}
            onChange={(e) =>
              setProvider(e.target.value as 'anthropic' | 'openai' | 'gemini' | 'compatible')
            }
          >
            <option value="anthropic">Anthropic</option>
            <option value="openai">OpenAI</option>
            <option value="gemini">Google Gemini</option>
            <option value="compatible">OpenAI-Compatible / Ollama</option>
          </select>
          <input
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
            placeholder="Primary model ID"
          />
          <input
            value={fastModelId}
            onChange={(e) => setFastModelId(e.target.value)}
            placeholder="Optional fast model ID"
          />
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="Optional base URL"
          />
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="API Key (sealed in Vault)"
          />
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              void client
                .post('/v1/settings/llm', {
                  provider,
                  modelId,
                  ...(fastModelId ? { fastModelId } : {}),
                  ...(baseUrl ? { baseUrl } : {}),
                  ...(apiKey ? { apiKey } : {}),
                })
                .then(() => {
                  setApiKey('')
                  setStatus('Saved to AES-256-GCM Vault.')
                })
                .catch((e) => setStatus(String(e)))
            }
          >
            Save to Vault
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              void client
                .post<{ ok: boolean; latencyMs: number; reply?: string; error?: string }>(
                  '/v1/settings/llm/test',
                  {
                    provider,
                    modelId,
                    ...(baseUrl ? { baseUrl } : {}),
                    ...(apiKey ? { apiKey } : {}),
                  },
                )
                .then((r) =>
                  setStatus(
                    r.ok
                      ? `OK (${r.latencyMs}ms): ${r.reply ?? 'connected'}`
                      : `Failed: ${r.error}`,
                  ),
                )
                .catch((e) => setStatus(String(e)))
            }
          >
            Test Connectivity
          </button>
        </div>
        {status && <p style={{ marginTop: 8 }}>{status}</p>}
      </div>

      <div className="card">
        <h3>Persistent Topology & Compliance Exemptions ({memory.length})</h3>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <input
            value={memBucket}
            onChange={(e) => setMemBucket(e.target.value)}
            placeholder="Bucket name"
          />
          <input
            value={memKey}
            onChange={(e) => setMemKey(e.target.value)}
            placeholder="Rule key (public_exposure / compliance_drift)"
          />
          <input
            value={memReason}
            onChange={(e) => setMemReason(e.target.value)}
            placeholder="Reason"
          />
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              void client
                .post('/v1/memory', {
                  bucket: memBucket,
                  category: 'exemption',
                  key: memKey,
                  value: 'exempt',
                  reason: memReason,
                })
                .then(() => {
                  setMemBucket('')
                  setMemReason('')
                  return load()
                })
            }
          >
            Add Exemption
          </button>
        </div>
        {memory.map((m) => (
          <div
            key={m.id}
            className="row"
            style={{ justifyContent: 'space-between', padding: '6px 0' }}
          >
            <span>
              <code>[{m.category}]</code> {m.bucket ? `s3://${m.bucket}` : ''}{' '}
              <strong>{m.key}</strong>={m.value} {m.reason ? `(${m.reason})` : ''}
            </span>
            <button
              type="button"
              className="btn"
              onClick={() => void client.del(`/v1/memory/${encodeURIComponent(m.id)}`).then(load)}
            >
              Remove
            </button>
          </div>
        ))}
      </div>

      <WebFrontierIntegrationsCard client={client} />
    </>
  )
}

function WebFrontierIntegrationsCard({ client }: { client: RpcClient }) {
  const [discovered, setDiscovered] = useState<Record<string, unknown> | null>(null)
  const [mcpServers, setMcpServers] = useState<
    Array<{
      id: string
      name: string
      transport: string
      discoveredToolCount: number
      lastError?: string | null
    }>
  >([])
  const [mcpName, setMcpName] = useState('')
  const [mcpUrl, setMcpUrl] = useState('')
  const [skills, setSkills] = useState<
    Array<{ name: string; description: string; source: string }>
  >([])
  const [skillName, setSkillName] = useState('')
  const [skillBody, setSkillBody] = useState('')
  const [msg, setMsg] = useState('')

  const reload = useCallback(async () => {
    try {
      const [m, s] = await Promise.all([
        client.get<{
          servers: Array<{
            id: string
            name: string
            transport: string
            discoveredToolCount: number
            lastError?: string | null
          }>
        }>('/v1/mcp/servers'),
        client.get<{ skills: Array<{ name: string; description: string; source: string }> }>(
          '/v1/skills',
        ),
      ])
      setMcpServers(m.servers)
      setSkills(s.skills)
    } catch {
      // ignore initial error
    }
  }, [client])

  useEffect(() => {
    void reload()
  }, [reload])

  return (
    <>
      <div className="card">
        <h3>Day-0 Zero-Config Environment Discovery</h3>
        <button
          type="button"
          className="btn primary"
          onClick={() =>
            void client
              .get<{ discovered: Record<string, unknown> }>('/v1/onboarding/discover')
              .then((r) => setDiscovered(r.discovered))
          }
        >
          Discover AWS Profiles / GCP ADC / Ollama / MinIO
        </button>
        {discovered && (
          <pre style={{ marginTop: 8, maxHeight: 220, overflow: 'auto' }}>
            {JSON.stringify(discovered, null, 2)}
          </pre>
        )}
      </div>

      <div className="card">
        <h3>Policy-Scoped External MCP Servers ({mcpServers.length})</h3>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          <input
            value={mcpName}
            onChange={(e) => setMcpName(e.target.value)}
            placeholder="Server name (e.g. datadog)"
          />
          <input
            value={mcpUrl}
            onChange={(e) => setMcpUrl(e.target.value)}
            placeholder="Streamable HTTP MCP URL"
          />
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              void client
                .post('/v1/mcp/servers', {
                  name: mcpName,
                  transport: 'http',
                  url: mcpUrl,
                  allowLoopback: mcpUrl.includes('127.0.0.1') || mcpUrl.includes('localhost'),
                  autoSync: true,
                })
                .then(() => {
                  setMcpName('')
                  setMcpUrl('')
                  setMsg('MCP server added & synced (read-only policy enforced).')
                  return reload()
                })
                .catch((e) => setMsg(String(e)))
            }
          >
            Add & Sync MCP
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              void client
                .post('/v1/mcp/sync')
                .then(() => {
                  setMsg('Synced all external MCP servers.')
                  return reload()
                })
                .catch((e) => setMsg(String(e)))
            }
          >
            Sync All
          </button>
        </div>
        {mcpServers.map((s) => (
          <div
            key={s.id}
            className="row"
            style={{ justifyContent: 'space-between', padding: '4px 0' }}
          >
            <span>
              <strong>{s.name}</strong> ({s.transport}) · {s.discoveredToolCount} read-only tools{' '}
              {s.lastError ? `· err: ${s.lastError}` : ''}
            </span>
            <button
              type="button"
              className="btn"
              onClick={() =>
                void client.del(`/v1/mcp/servers/${encodeURIComponent(s.id)}`).then(reload)
              }
            >
              Remove
            </button>
          </div>
        ))}
        {msg && <p style={{ marginTop: 6 }}>{msg}</p>}
      </div>

      <div className="card">
        <h3>Dynamic Playbooks & Custom Skills ({skills.length})</h3>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          <input
            value={skillName}
            onChange={(e) => setSkillName(e.target.value)}
            placeholder="Custom skill slug (e.g. corp-s3-policy)"
          />
          <input
            style={{ flex: 1 }}
            value={skillBody}
            onChange={(e) => setSkillBody(e.target.value)}
            placeholder="Runbook markdown instructions..."
          />
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              void client
                .post('/v1/skills', { name: skillName, description: skillName, body: skillBody })
                .then(() => {
                  setSkillName('')
                  setSkillBody('')
                  return reload()
                })
            }
          >
            Save Skill
          </button>
        </div>
        {skills
          .filter((s) => s.source === 'user')
          .map((s) => (
            <div
              key={s.name}
              className="row"
              style={{ justifyContent: 'space-between', padding: '4px 0' }}
            >
              <span>
                <code>[user]</code> <strong>{s.name}</strong> — {s.description}
              </span>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void client.del(`/v1/skills/${encodeURIComponent(s.name)}`).then(reload)
                }
              >
                Delete
              </button>
            </div>
          ))}
      </div>
    </>
  )
}
