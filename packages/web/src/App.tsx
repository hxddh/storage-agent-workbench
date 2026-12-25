import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RpcClient } from './api'
import { type CommandAction, CommandPalette } from './components/CommandPalette'
import { GenerativeView, type GenerativeViewPayload } from './components/GenerativeView'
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
import { type AccountItem, RuntimeModal } from './components/RuntimeModal'

interface SessionSummary {
  id: string
  title: string
  updatedAt: string
}

interface ThreadItem {
  kind: 'user' | 'assistant' | 'view'
  text?: string
  view?: GenerativeViewPayload
}

const STARTER_PROMPTS = [
  {
    title: 'Audit Multi-Cloud Exposure & Waste',
    prompt:
      'Audit all connected buckets for public exposure, missing encryption, stale multiparts, and 128KiB lifecycle traps. Render a metrics summary and bar chart, then propose a reversible L2 plan if needed.',
  },
  {
    title: 'Trace 403 AccessDenied Root Cause',
    prompt:
      'Diagnose why a principal receives HTTP 403 AccessDenied. Use verify_truth(access_graph) and render an interactive access_graph view showing the exact deciding layer.',
  },
  {
    title: 'Lakehouse & Access Log Forensics',
    prompt:
      'Inspect my Iceberg/Delta/Hudi tables or access logs with sql_query + sandbox_run and render a table of top anomalies without downloading data locally.',
  },
  {
    title: 'Review Terraform / CloudFormation Diff',
    prompt:
      'Run verify_truth(iac_review) on my storage Terraform/CloudFormation template and render a diff view of the exact security fixes.',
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
  const [version, setVersion] = useState('51.0.0')

  const [accounts, setAccounts] = useState<AccountItem[]>([])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [items, setItems] = useState<ThreadItem[]>([])
  const [plans, setPlans] = useState<ChangePlanView[]>([])
  const [jobs, setJobs] = useState<BatchJobView[]>([])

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

  // Compact modals (zero persistent drawer/tab chrome)
  const [evidenceModal, setEvidenceModal] = useState<{ title: string; content: string } | null>(
    null,
  )
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [wizardOpen, setWizardOpen] = useState(false)

  const endRef = useRef<HTMLDivElement>(null)
  const client = useMemo(
    () => (token ? new RpcClient({ baseUrl: window.location.origin, token }) : null),
    [token],
  )

  const refreshCore = useCallback(async () => {
    if (!client) return
    try {
      const [health, acctRes, sessRes, planRes, jobRes] = await Promise.all([
        client.get<{ ok: boolean; version?: string }>('/v1/health'),
        client.get<{ accounts: AccountItem[] }>('/v1/accounts'),
        client.get<{ sessions: SessionSummary[] }>('/v1/sessions'),
        client.get<{ plans: ChangePlanView[] }>('/v1/plans'),
        client.get<{ jobs: BatchJobView[] }>('/v1/jobs'),
      ])
      setConnected(Boolean(health.ok))
      if (health.version) setVersion(health.version)
      setAccounts(acctRes.accounts ?? [])
      setSessions(sessRes.sessions ?? [])
      setPlans(planRes.plans ?? [])
      setJobs(jobRes.jobs ?? [])
      setError(null)
    } catch (e) {
      setConnected(false)
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [client])

  useEffect(() => {
    if (!client) return
    void refreshCore()
    return client.subscribeEvents(() => void refreshCore())
  }, [client, refreshCore])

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
        const res = await client.get<{ messages: Array<{ role: string; content: unknown }> }>(
          `/v1/sessions/${encodeURIComponent(id)}/messages`,
        )
        const next: ThreadItem[] = []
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
          if (text.trim()) next.push({ kind: m.role, text })
        }
        setItems(next)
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
    setItems([])
    setThinking('')
    setTraces([])
    setPlanTasks([])
    setPendingQuestion(null)
    await refreshCore()
    return created.session.id
  }, [client, refreshCore])

  const openEvidence = useCallback(
    async (callId: string) => {
      if (!client || !sessionId) return
      try {
        const ev = await client.get<{ text?: string }>(
          `/v1/evidence/${encodeURIComponent(sessionId)}/${encodeURIComponent(callId)}`,
        )
        setEvidenceModal({ title: `Evidence #ev-${callId}`, content: ev.text ?? '(empty)' })
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [client, sessionId],
  )

  const distillSkill = useCallback(
    async (customName?: string) => {
      if (!client || !sessionId) return
      setError(null)
      try {
        const res = await client.post<{ skill: { name: string; path: string; evolved?: boolean } }>(
          `/v1/sessions/${encodeURIComponent(sessionId)}/learn`,
          customName ? { name: customName } : {},
        )
        setBanner(
          `${res.skill.evolved ? 'Evolved' : 'Distilled'} Living Skill "${res.skill.name}" -> ${res.skill.path}`,
        )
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

      if (text.startsWith('/learn')) {
        setPrompt('')
        await distillSkill(text.slice(6).trim() || undefined)
        return
      }
      if (text === '/settings') {
        setPrompt('')
        setSettingsOpen(true)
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

      const activeId = sessionId ?? (await newThread())
      if (!activeId) {
        setRunning(false)
        return
      }

      setItems((prev) => [...prev, { kind: 'user', text }])
      let finalAnswer = ''

      try {
        await client.streamTurn(activeId, text, (ev) => {
          const type = String(ev.type ?? '')
          if (type === 'text_delta') {
            finalAnswer += String(ev.delta ?? '')
            setStreamText(finalAnswer)
          } else if (type === 'thinking_delta') {
            setThinking((t) => t + String(ev.delta ?? ''))
          } else if (type === 'ui_view' && ev.view) {
            setItems((prev) => [...prev, { kind: 'view', view: ev.view as GenerativeViewPayload }])
          } else if (type === 'plan_progress' && Array.isArray(ev.steps)) {
            setPlanTasks(
              (ev.steps as Array<{ id: string; title: string; status: string }>).map((s) => ({
                id: s.id,
                content: s.title,
                status: s.status === 'done' ? 'completed' : (s.status as PlanTaskItem['status']),
              })),
            )
          } else if (type === 'tool_start') {
            const name = String(ev.tool ?? ev.name ?? 'tool')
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
                      status: ev.status === 'ok' ? 'done' : 'error',
                      detail: String(ev.summary ?? ''),
                    }
                  : t,
              ),
            )
          } else if (type === 'subagent_start') {
            const id = String(ev.parentCallId ?? Math.random()) + String(ev.role ?? '')
            setTraces((prev) => [
              ...prev,
              {
                id,
                kind: 'subagent',
                label: `swarm:${String(ev.role ?? 'worker')}`,
                detail: String(ev.title ?? ''),
                status: 'running',
              },
            ])
          } else if (type === 'subagent_end') {
            const id = String(ev.parentCallId ?? '') + String(ev.role ?? '')
            setTraces((prev) =>
              prev.map((t) =>
                t.id === id
                  ? {
                      ...t,
                      status: ev.status === 'ok' ? 'done' : 'error',
                      detail: String(ev.summary ?? ''),
                    }
                  : t,
              ),
            )
          } else if (type === 'ask') {
            setPendingQuestion({
              id: 'ask',
              question: String(ev.question ?? ''),
              options: Array.isArray(ev.options) ? (ev.options as string[]) : undefined,
            })
          } else if (type === 'done' && typeof ev.answer === 'string' && ev.answer) {
            finalAnswer = ev.answer
            setStreamText(finalAnswer)
          } else if (type === 'error') {
            setError(String(ev.message ?? ev.error ?? 'Agent turn failed'))
          }
        })
        if (finalAnswer.trim()) {
          setItems((prev) => [...prev, { kind: 'assistant', text: finalAnswer }])
        }
        setStreamText('')
        await refreshCore()
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setRunning(false)
        setTimeout(() => endRef.current?.scrollIntoView({ behavior: 'smooth' }), 60)
      }
    },
    [client, running, prompt, sessionId, newThread, refreshCore, distillSkill],
  )

  const pendingPlans = plans.filter(
    (p) => p.status === 'pending_approval' || p.status === 'awaiting_second_approval',
  )
  const pendingJobs = jobs.filter(
    (j) => j.status === 'pending_approval' || j.status === 'dry_run' || j.status === 'running',
  )
  const inboxCount = pendingPlans.length + pendingJobs.length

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
      label: 'Distill / Evolve Living Skill (/learn)',
      run: () => void distillSkill(),
    },
    {
      id: 'wizard',
      group: 'Setup',
      label: 'Day-0 Auto-Discover Clouds & Ollama',
      run: () => setWizardOpen(true),
    },
    {
      id: 'settings',
      group: 'Runtime',
      label: 'Runtime Settings (Clouds, LLM, Skills, MCP, Vault)',
      hint: '/settings',
      run: () => setSettingsOpen(true),
    },
    ...sessions.slice(0, 8).map((s) => ({
      id: `s-${s.id}`,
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
          Paste your local Bearer token from <code>sagent serve</code> to open the Agent Canvas.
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
    <div className="canvas-shell">
      <aside className="rail">
        <div className="brand">
          <span>Storage Agent</span>
          <span className="pill ok">v{version}</span>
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
          <button type="button" className="btn" onClick={() => setPaletteOpen(true)}>
            ⌘K
          </button>
        </div>

        {inboxCount > 0 && (
          <div
            className="inline-card"
            style={{ padding: 8, margin: 0, borderColor: 'var(--warn)' }}
          >
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong style={{ fontSize: 12, color: 'var(--warn)' }}>Approval Inbox</strong>
              <span className="pill warn">{inboxCount}</span>
            </div>
            <div className="muted-mono" style={{ marginTop: 2 }}>
              {pendingPlans.length} L2 plans · {pendingJobs.length} L3 jobs
            </div>
          </div>
        )}

        <div className="rail-scroll">
          {sessions.map((s) => (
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
          <button
            type="button"
            className="btn"
            style={{ width: '100%' }}
            onClick={() => setSettingsOpen(true)}
          >
            Runtime &amp; Clouds ({accounts.length})
          </button>
        </div>
      </aside>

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
                  /learn
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    if (!client || !sessionId) return
                    const pm = await client.get<{ markdown: string }>(
                      `/v1/sessions/${encodeURIComponent(sessionId)}/postmortem`,
                    )
                    setEvidenceModal({ title: 'Incident Postmortem', content: pm.markdown })
                  }}
                >
                  Postmortem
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
          </div>
        </header>

        <div className="stream">
          {banner && (
            <div className="pill ok" style={{ padding: '7px 12px', borderRadius: 8 }}>
              {banner}
            </div>
          )}
          {error && <div className="error-banner">{error}</div>}

          {client &&
            pendingPlans.map((p) => (
              <PlanApprovalCard key={p.id} plan={p} client={client} onMutated={refreshCore} />
            ))}
          {client &&
            pendingJobs.map((j) => (
              <JobApprovalCard key={j.id} job={j} client={client} onMutated={refreshCore} />
            ))}

          {items.length === 0 && !running && (
            <div className="hero">
              <h1>Agent-Native Object Storage Canvas</h1>
              <p style={{ color: 'var(--muted)', maxWidth: 560, margin: '0 auto 14px' }}>
                7 orthogonal primitives · Zero-credential <code>sandbox_run</code> · Dynamic Swarm ·
                Live <code>render_view</code> Generative UI · Self-evolving <code>/learn</code>{' '}
                Skills.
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

          {items.map((item, i) =>
            item.kind === 'user' ? (
              <div key={i} className="msg-user">
                {item.text}
              </div>
            ) : item.kind === 'view' && item.view ? (
              <GenerativeView key={item.view.id || i} view={item.view} />
            ) : (
              <div key={i} className="msg-assistant">
                <MarkdownView
                  text={item.text ?? ''}
                  onOpenEvidence={(id) => void openEvidence(id)}
                  onRunSql={(sql) =>
                    void sendPrompt(
                      `Run this DuckDB SQL query and visualize the results:\n\`\`\`sql\n${sql}\n\`\`\``,
                    )
                  }
                />
              </div>
            ),
          )}

          <LiveActivityCard
            thinking={thinking}
            planTasks={planTasks}
            traces={traces}
            onOpenEvidence={(id) => void openEvidence(id)}
          />

          {pendingQuestion && (
            <DecisionCard
              question={pendingQuestion}
              onAnswer={(ans) => {
                setPendingQuestion(null)
                void sendPrompt(ans)
              }}
            />
          )}

          {running && streamText && (
            <div className="msg-assistant">
              <MarkdownView text={streamText} onOpenEvidence={(id) => void openEvidence(id)} />
            </div>
          )}
          <div ref={endRef} />
        </div>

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
                  placeholder="Ask anything about buckets, 403s, Iceberg/Delta, costs, or Terraform… (/learn, /settings, /new)"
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

      {settingsOpen && client && (
        <RuntimeModal
          client={client}
          accounts={accounts}
          onClose={() => setSettingsOpen(false)}
          onOpenWizard={() => {
            setSettingsOpen(false)
            setWizardOpen(true)
          }}
          onReload={refreshCore}
        />
      )}

      {evidenceModal && (
        <div className="modal-backdrop">
          <dialog open aria-label={evidenceModal.title} className="inline-card modal-box">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <strong>{evidenceModal.title}</strong>
              <button type="button" className="btn" onClick={() => setEvidenceModal(null)}>
                Close
              </button>
            </div>
            <pre style={{ maxHeight: '70vh' }}>{evidenceModal.content}</pre>
          </dialog>
        </div>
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
