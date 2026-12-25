import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RpcClient } from './api'
import { type CommandAction, CommandPalette } from './components/CommandPalette'
import { type AccountItem, ContextDrawer, type DrawerMode } from './components/ContextDrawer'
import {
  type BatchJobView,
  type ChangePlanView,
  DecisionCard,
  JobApprovalCard,
  LiveActivityCard,
  type LiveTraceItem,
  type PendingQuestion,
  PlanApprovalCard,
  type PlanTaskItem,
} from './components/InlineCards'
import { MarkdownView } from './components/MarkdownView'
import { OnboardingWizard } from './components/OnboardingWizard'

interface SessionSummary {
  id: string
  title: string
  updatedAt: string
}

interface ThreadMessage {
  role: 'user' | 'assistant'
  text: string
}

const STARTER_PROMPTS = [
  {
    title: 'Fleet Security & Cost Audit',
    prompt:
      'Audit all connected buckets for public access, missing encryption, stale multipart uploads, and lifecycle savings. Propose a safe L2 plan if needed.',
  },
  {
    title: 'Debug 403 AccessDenied',
    prompt:
      'Help me trace why a principal is getting HTTP 403 AccessDenied on S3. Inspect bucket policy, KMS, BPA, and recent CloudTrail changes.',
  },
  {
    title: 'Query Logs via DuckDB + Sandbox',
    prompt:
      'Use sql_query and sandbox_run to find top 4xx/5xx error prefixes and bandwidth spikes in my access logs without downloading files.',
  },
  {
    title: 'Review Terraform / IaC Storage Diff',
    prompt:
      'Review my Terraform storage configuration for public exposure, missing versioning, SSE-KMS, and lifecycle waste.',
  },
]

export function App() {
  const [token, setToken] = useState<string>(() => {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
    const fromHash = hash.get('token')
    if (fromHash) {
      localStorage.setItem('sagent_token', fromHash)
      window.history.replaceState(null, '', window.location.pathname)
      return fromHash
    }
    return localStorage.getItem('sagent_token') ?? ''
  })
  const [tokenInput, setTokenInput] = useState('')
  const [connected, setConnected] = useState(false)
  const [version, setVersion] = useState('50.0.0')
  const [sseLive, setSseLive] = useState(false)

  // Core state
  const [accounts, setAccounts] = useState<AccountItem[]>([])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionSearch, setSessionSearch] = useState('')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ThreadMessage[]>([])
  const [plans, setPlans] = useState<ChangePlanView[]>([])
  const [jobs, setJobs] = useState<BatchJobView[]>([])
  const [unreadAlerts, setUnreadAlerts] = useState(0)

  // Live turn state
  const [prompt, setPrompt] = useState('')
  const [steerInput, setSteerInput] = useState('')
  const [running, setRunning] = useState(false)
  const [streamText, setStreamText] = useState('')
  const [thinking, setThinking] = useState('')
  const [planTasks, setPlanTasks] = useState<PlanTaskItem[]>([])
  const [traces, setTraces] = useState<LiveTraceItem[]>([])
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null)
  const [banner, setBanner] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // On-demand Right Contextual Drawer & Modals
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerMode, setDrawerMode] = useState<DrawerMode>('evidence')
  const [selectedEvidenceId, setSelectedEvidenceId] = useState<string | null>(null)
  const [drawerSql, setDrawerSql] = useState('')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [wizardOpen, setWizardOpen] = useState(false)

  const streamEndRef = useRef<HTMLDivElement>(null)
  const client = useMemo(
    () => (token ? new RpcClient({ baseUrl: window.location.origin, token }) : null),
    [token],
  )

  const refreshCore = useCallback(async () => {
    if (!client) return
    try {
      const [health, acctRes, sessRes, planRes, jobRes, alertRes] = await Promise.all([
        client.get<{ ok: boolean; version?: string }>('/v1/health'),
        client.get<{ accounts: AccountItem[] }>('/v1/accounts'),
        client.get<{ sessions: SessionSummary[] }>('/v1/sessions'),
        client.get<{ plans: ChangePlanView[] }>('/v1/plans'),
        client.get<{ jobs: BatchJobView[] }>('/v1/jobs'),
        client.get<{ alerts: Array<{ acknowledged?: boolean }> }>('/v1/alerts?unread=1'),
      ])
      setConnected(Boolean(health.ok))
      if (health.version) setVersion(health.version)
      setAccounts(acctRes.accounts ?? [])
      setSessions(sessRes.sessions ?? [])
      setPlans(planRes.plans ?? [])
      setJobs(jobRes.jobs ?? [])
      setUnreadAlerts((alertRes.alerts ?? []).filter((a) => !a.acknowledged).length)
      setError(null)
    } catch (e) {
      setConnected(false)
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [client])

  useEffect(() => {
    if (!client) return
    void refreshCore()
    setSseLive(true)
    const unsub = client.subscribeEvents(() => {
      void refreshCore()
    })
    return () => {
      setSseLive(false)
      unsub()
    }
  }, [client, refreshCore])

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

  const openSession = useCallback(
    async (id: string) => {
      if (!client) return
      setSessionId(id)
      setError(null)
      setThinking('')
      setTraces([])
      setPlanTasks([])
      setPendingQuestion(null)
      try {
        const res = await client.get<{
          messages: Array<{ role: string; content: unknown }>
        }>(`/v1/sessions/${encodeURIComponent(id)}/messages`)
        const mapped: ThreadMessage[] = []
        for (const m of res.messages ?? []) {
          if (m.role !== 'user' && m.role !== 'assistant') continue
          const text =
            typeof m.content === 'string'
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((b: Record<string, unknown>) =>
                      b.type === 'text' ? String(b.text ?? '') : '',
                    )
                    .filter(Boolean)
                    .join('\n')
                : ''
          if (text.trim()) mapped.push({ role: m.role, text })
        }
        setMessages(mapped)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [client],
  )

  const newThread = useCallback(async () => {
    if (!client) return null
    const created = await client.post<{ session: SessionSummary }>('/v1/sessions', {
      title: 'New Investigation',
    })
    setSessionId(created.session.id)
    setMessages([])
    setThinking('')
    setTraces([])
    setPlanTasks([])
    setPendingQuestion(null)
    await refreshCore()
    return created.session.id
  }, [client, refreshCore])

  const openDrawer = useCallback((mode: DrawerMode, evidenceId?: string, sql?: string) => {
    setDrawerMode(mode)
    if (evidenceId) setSelectedEvidenceId(evidenceId)
    if (sql) setDrawerSql(sql)
    setDrawerOpen(true)
  }, [])

  const distillSkill = useCallback(
    async (customName?: string) => {
      if (!client || !sessionId) return
      setError(null)
      try {
        const res = await client.post<{ skill: { name: string; path: string } }>(
          `/v1/sessions/${encodeURIComponent(sessionId)}/learn`,
          customName ? { name: customName } : {},
        )
        setBanner(`Distilled Living Skill "${res.skill.name}" -> ${res.skill.path}`)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [client, sessionId],
  )

  const sendPrompt = useCallback(
    async (overridePrompt?: string) => {
      if (!client || running) return
      const text = (overridePrompt ?? prompt).trim()
      if (!text) return

      // Native slash shortcuts in Composer
      if (text.startsWith('/learn')) {
        setPrompt('')
        await distillSkill(text.slice(6).trim() || undefined)
        return
      }
      if (text === '/browse') {
        setPrompt('')
        openDrawer('browse')
        return
      }
      if (text === '/sql') {
        setPrompt('')
        openDrawer('sql')
        return
      }
      if (text === '/settings') {
        setPrompt('')
        openDrawer('settings')
        return
      }
      if (text === '/new' || text === '/clear') {
        setPrompt('')
        await newThread()
        return
      }

      setPrompt('')
      setError(null)
      setBanner(null)
      setRunning(true)
      setStreamText('')
      setThinking('')
      setTraces([])
      setPendingQuestion(null)

      let activeId = sessionId
      if (!activeId) {
        activeId = await newThread()
      }
      if (!activeId) {
        setRunning(false)
        return
      }

      setMessages((prev) => [...prev, { role: 'user', text }])
      let finalAnswer = ''

      try {
        await client.streamTurn(activeId, text, (ev) => {
          const type = String(ev.type ?? '')
          if (type === 'text_delta') {
            finalAnswer += String(ev.delta ?? '')
            setStreamText(finalAnswer)
          } else if (type === 'thinking_delta') {
            setThinking((t) => t + String(ev.delta ?? ''))
          } else if (type === 'plan_update' && Array.isArray(ev.tasks)) {
            setPlanTasks(ev.tasks as PlanTaskItem[])
          } else if (type === 'tool_start') {
            const name = String(ev.name ?? 'tool')
            const callId = String(ev.callId ?? Math.random())
            setTraces((prev) => [
              ...prev,
              {
                id: callId,
                kind: name === 'sandbox_run' ? 'sandbox' : 'tool',
                label: name,
                callId,
                status: 'running',
              },
            ])
          } else if (type === 'tool_end') {
            const callId = String(ev.callId ?? '')
            setTraces((prev) =>
              prev.map((t) =>
                t.id === callId
                  ? {
                      ...t,
                      status: ev.ok === false ? 'error' : 'done',
                      detail: String(ev.summary ?? ''),
                    }
                  : t,
              ),
            )
          } else if (type === 'subagent_start') {
            const id = String(ev.subagentId ?? ev.role ?? Math.random())
            setTraces((prev) => [
              ...prev,
              {
                id,
                kind: 'subagent',
                label: `swarm:${String(ev.role ?? 'worker')}`,
                status: 'running',
              },
            ])
          } else if (type === 'subagent_done') {
            const id = String(ev.subagentId ?? ev.role ?? '')
            setTraces((prev) =>
              prev.map((t) =>
                t.id === id ? { ...t, status: 'done', detail: String(ev.summary ?? '') } : t,
              ),
            )
          } else if (type === 'question') {
            setPendingQuestion({
              id: String(ev.id ?? ''),
              question: String(ev.question ?? ''),
              options: Array.isArray(ev.options) ? (ev.options as string[]) : undefined,
            })
          } else if (type === 'done' && typeof ev.answer === 'string' && ev.answer) {
            finalAnswer = ev.answer
            setStreamText(finalAnswer)
          } else if (type === 'error') {
            setError(String(ev.error ?? 'Agent turn failed'))
          }
        })
        if (finalAnswer.trim()) {
          setMessages((prev) => [...prev, { role: 'assistant', text: finalAnswer }])
        }
        setStreamText('')
        await refreshCore()
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setRunning(false)
        setTimeout(() => streamEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60)
      }
    },
    [client, running, prompt, sessionId, newThread, refreshCore, distillSkill, openDrawer],
  )

  const pendingPlans = plans.filter(
    (p) => p.status === 'pending_approval' || p.status === 'awaiting_second_approval',
  )
  const pendingJobs = jobs.filter(
    (j) => j.status === 'pending_approval' || j.status === 'dry_run' || j.status === 'running',
  )
  const inboxCount = pendingPlans.length + pendingJobs.length + unreadAlerts

  const filteredSessions = sessionSearch.trim()
    ? sessions.filter((s) => s.title.toLowerCase().includes(sessionSearch.trim().toLowerCase()))
    : sessions

  const paletteActions: CommandAction[] = [
    {
      id: 'new',
      group: 'Thread',
      label: 'New Investigation Thread',
      hint: '/new',
      run: () => void newThread(),
    },
    {
      id: 'learn',
      group: 'Skill',
      label: 'Distill Thread into Living Skill (/learn)',
      run: () => void distillSkill(),
    },
    {
      id: 'wizard',
      group: 'Setup',
      label: 'Day-0 Auto-Discover Clouds & Ollama',
      run: () => setWizardOpen(true),
    },
    {
      id: 'ev',
      group: 'Drawer',
      label: 'Inspect Evidence & Postmortem',
      run: () => openDrawer('evidence'),
    },
    {
      id: 'browse',
      group: 'Drawer',
      label: 'Open Object Browser Drawer',
      hint: '/browse',
      run: () => openDrawer('browse'),
    },
    {
      id: 'sql',
      group: 'Drawer',
      label: 'Open DuckDB SQL Drawer',
      hint: '/sql',
      run: () => openDrawer('sql'),
    },
    {
      id: 'settings',
      group: 'Drawer',
      label: 'Settings: Clouds, Models, MCP, Vault',
      hint: '/settings',
      run: () => openDrawer('settings'),
    },
    ...sessions.slice(0, 8).map((s) => ({
      id: `sess-${s.id}`,
      group: 'Thread',
      label: s.title || s.id.slice(0, 12),
      run: () => void openSession(s.id),
    })),
  ]

  if (!token || !connected) {
    return (
      <div className="auth-gate inline-card">
        <h1 style={{ marginTop: 0 }}>Storage Agent v{version}</h1>
        <p style={{ color: 'var(--muted)', fontSize: 13 }}>
          Paste your local Bearer token from <code>sagent serve</code> to open the Agent-Native
          Canvas.
        </p>
        {error && (
          <div className="error-banner" style={{ marginBottom: 10 }}>
            {error}
          </div>
        )}
        <div className="row">
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Bearer token"
            style={{ flex: 1 }}
          />
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              const t = tokenInput.trim()
              if (!t) return
              localStorage.setItem('sagent_token', t)
              setToken(t)
            }}
          >
            Connect
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={`canvas-shell ${drawerOpen ? 'with-drawer' : ''}`}>
      {/* Left Rail: Threads + Action Inbox */}
      <aside className="rail">
        <div className="brand">
          <span>Storage Agent</span>
          <span className={`pill ${sseLive ? 'ok' : 'warn'}`}>v{version}</span>
        </div>

        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn primary"
            style={{ flex: 1 }}
            onClick={() => void newThread()}
          >
            + New Thread
          </button>
          <button
            type="button"
            className="btn"
            title="Command Palette"
            onClick={() => setPaletteOpen(true)}
          >
            ⌘K
          </button>
        </div>

        {inboxCount > 0 && (
          <div
            className="inline-card"
            style={{ padding: 8, margin: 0, borderColor: 'rgba(251, 191, 36, 0.5)' }}
          >
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong style={{ fontSize: 12, color: 'var(--warn)' }}>Action Inbox</strong>
              <span className="pill warn">{inboxCount}</span>
            </div>
            <div className="muted-mono" style={{ marginTop: 4 }}>
              {pendingPlans.length} plans · {pendingJobs.length} jobs · {unreadAlerts} alerts
            </div>
          </div>
        )}

        <input
          value={sessionSearch}
          onChange={(e) => setSessionSearch(e.target.value)}
          placeholder="Search threads…"
          style={{ width: '100%', padding: '6px 8px' }}
        />

        <div className="rail-scroll">
          {filteredSessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`thread-btn ${sessionId === s.id ? 'active' : ''}`}
              onClick={() => void openSession(s.id)}
            >
              {s.title || s.id.slice(0, 12)}
            </button>
          ))}
        </div>

        <div className="rail-footer">
          <button type="button" className="nav-pill" onClick={() => openDrawer('browse')}>
            Browse
          </button>
          <button type="button" className="nav-pill" onClick={() => openDrawer('sql')}>
            SQL
          </button>
          <button type="button" className="nav-pill" onClick={() => openDrawer('evidence')}>
            Evidence
          </button>
          <button type="button" className="nav-pill" onClick={() => openDrawer('settings')}>
            Settings ({accounts.length})
          </button>
        </div>
      </aside>

      {/* Center Stage: Live Agent-Native Investigation Canvas */}
      <main className="stage">
        <header className="stage-header">
          <div className="row" style={{ gap: 8 }}>
            <strong style={{ fontSize: 14 }}>
              {sessions.find((s) => s.id === sessionId)?.title ?? 'Frontier Storage Agent'}
            </strong>
            <span className="pill">{accounts.length} clouds</span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {sessionId && (
              <>
                <button type="button" className="btn" onClick={() => void distillSkill()}>
                  /learn Skill
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    if (!client || !sessionId) return
                    const res = await client.post<{ session: SessionSummary }>(
                      `/v1/sessions/${encodeURIComponent(sessionId)}/fork`,
                    )
                    await refreshCore()
                    await openSession(res.session.id)
                  }}
                >
                  Fork
                </button>
              </>
            )}
            <button type="button" className="btn" onClick={() => setDrawerOpen((v) => !v)}>
              {drawerOpen ? 'Hide Inspector' : 'Inspector'}
            </button>
          </div>
        </header>

        <div className="stream">
          {banner && (
            <div className="pill ok" style={{ padding: '7px 12px', borderRadius: 8 }}>
              {banner}
            </div>
          )}
          {error && <div className="error-banner">{error}</div>}

          {/* Pending Approvals always surface inline as Generative Cards */}
          {client &&
            pendingPlans.map((p) => (
              <PlanApprovalCard key={p.id} plan={p} client={client} onMutated={refreshCore} />
            ))}
          {client &&
            pendingJobs.map((j) => (
              <JobApprovalCard key={j.id} job={j} client={client} onMutated={refreshCore} />
            ))}

          {messages.length === 0 && !running && (
            <div className="hero">
              <h1>Autonomous Object Storage Agent</h1>
              <p style={{ color: 'var(--muted)', maxWidth: 560, margin: '0 auto 14px' }}>
                Zero-trust multi-cloud investigation with DuckDB SQL, zero-credential{' '}
                <code>sandbox_run</code>, pre-apply impact simulation, and <code>/learn</code>{' '}
                Living Skills.
              </p>
              {accounts.length === 0 && (
                <button type="button" className="btn primary" onClick={() => setWizardOpen(true)}>
                  Day-0 Auto-Discover AWS / GCP / Azure / Ollama
                </button>
              )}
              <div className="hero-grid">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    className="prompt-chip"
                    onClick={() => void sendPrompt(item.prompt)}
                  >
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>{item.title}</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>{item.prompt}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((m, i) =>
            m.role === 'user' ? (
              <div key={i} className="msg-user">
                {m.text}
              </div>
            ) : (
              <div key={i} className="msg-assistant">
                <MarkdownView
                  text={m.text}
                  onOpenEvidence={(id) => openDrawer('evidence', id)}
                  onRunSql={(q) => openDrawer('sql', undefined, q)}
                />
              </div>
            ),
          )}

          <LiveActivityCard
            thinking={thinking}
            planTasks={planTasks}
            traces={traces}
            onOpenEvidence={(id) => openDrawer('evidence', id)}
          />

          {pendingQuestion && client && sessionId && (
            <DecisionCard
              question={pendingQuestion}
              onAnswer={async (ans) => {
                await client.post(
                  `/v1/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(pendingQuestion.id)}`,
                  { answer: ans },
                )
                setPendingQuestion(null)
              }}
            />
          )}

          {running && streamText && (
            <div className="msg-assistant">
              <MarkdownView
                text={streamText}
                onOpenEvidence={(id) => openDrawer('evidence', id)}
                onRunSql={(q) => openDrawer('sql', undefined, q)}
              />
            </div>
          )}

          <div ref={streamEndRef} />
        </div>

        {/* Composer + Mid-Turn Steer & Stop */}
        <div className="composer-wrap">
          <div className="composer">
            {running && client && sessionId ? (
              <div className="row" style={{ gap: 6 }}>
                <input
                  value={steerInput}
                  onChange={(e) => setSteerInput(e.target.value)}
                  placeholder="Steer active investigation mid-turn…"
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn primary"
                  disabled={!steerInput.trim()}
                  onClick={async () => {
                    await client.post(`/v1/sessions/${encodeURIComponent(sessionId)}/steer`, {
                      note: steerInput.trim(),
                    })
                    setSteerInput('')
                  }}
                >
                  Steer
                </button>
                <button
                  type="button"
                  className="btn danger"
                  onClick={() =>
                    void client.post(`/v1/sessions/${encodeURIComponent(sessionId)}/cancel`)
                  }
                >
                  Stop
                </button>
              </div>
            ) : (
              <div className="row" style={{ alignItems: 'flex-end', gap: 8 }}>
                <textarea
                  rows={2}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void sendPrompt()
                    }
                  }}
                  placeholder="Ask anything about your buckets, logs, IAM, costs, or Terraform… (try /learn, /browse, /sql, /settings)"
                  style={{ flex: 1, resize: 'vertical' }}
                />
                <button
                  type="button"
                  className="btn primary"
                  style={{ height: 42, padding: '0 18px' }}
                  disabled={!prompt.trim()}
                  onClick={() => void sendPrompt()}
                >
                  Send
                </button>
              </div>
            )}
          </div>
        </div>
      </main>

      {/* On-Demand Contextual Right Drawer */}
      {drawerOpen && client && (
        <ContextDrawer
          mode={drawerMode}
          onModeChange={setDrawerMode}
          onClose={() => setDrawerOpen(false)}
          client={client}
          sessionId={sessionId}
          accounts={accounts}
          selectedEvidenceId={selectedEvidenceId}
          initialSql={drawerSql}
          onAskAgent={(p) => {
            setDrawerOpen(false)
            void sendPrompt(p)
          }}
          onOpenWizard={() => setWizardOpen(true)}
          onReloadCore={refreshCore}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        actions={paletteActions}
      />

      {wizardOpen && client && (
        <OnboardingWizard
          client={client}
          onClose={() => setWizardOpen(false)}
          onCompleted={refreshCore}
        />
      )}
    </div>
  )
}
