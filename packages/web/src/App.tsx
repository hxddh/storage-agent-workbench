import {
  type AccountSummary,
  type BatchJob,
  type ChangePlan,
  type GenerativeViewSpec,
  RpcHttpError,
  type RpcSessionSummary,
  StorageRpcClient,
} from '@storage-agent/core/client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GenerativeView } from './components/GenerativeView'
import {
  DecisionCard,
  JobApprovalCard,
  LiveActivityCard,
  type LiveTraceItem,
  type PendingQuestion,
  PlanApprovalCard,
  type PlanTaskItem,
} from './components/InlineCards'
import { MarkdownView } from './components/MarkdownView'
import { RuntimeModal } from './components/RuntimeModal'

interface ThreadItem {
  kind: 'user' | 'assistant' | 'view'
  text?: string
  view?: GenerativeViewSpec
}

const STARTER_PROMPTS = [
  {
    title: 'Audit Multi-Cloud Exposure & Waste',
    prompt:
      'Audit all connected buckets for public exposure, missing encryption, stale multiparts, and 128 KiB lifecycle traps. Render a metrics summary and bar chart, then propose a reversible L2 plan if needed.',
  },
  {
    title: 'Trace 403 AccessDenied Root Cause',
    prompt:
      'Diagnose why a principal receives HTTP 403 AccessDenied. Use verify_truth(engine="access_graph", live=true) and render an access_graph view showing the exact deciding layer.',
  },
  {
    title: 'Lakehouse & Access Log Forensics',
    prompt:
      'Inspect my Iceberg/Delta/Hudi tables or access logs with verify_truth(engine="table_health") + sql_query + sandbox_run and render a table of top anomalies.',
  },
  {
    title: 'Model Lifecycle & Tiering ROI',
    prompt:
      'Analyze object size cohorts with sql_query and run sandbox_run storageCost() to quantify exact monthly savings while avoiding the 128 KiB IA billing trap.',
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
  const [version, setVersion] = useState('52.0.0')

  const [accounts, setAccounts] = useState<AccountSummary[]>([])
  const [sessions, setSessions] = useState<RpcSessionSummary[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [items, setItems] = useState<ThreadItem[]>([])
  const [plans, setPlans] = useState<ChangePlan[]>([])
  const [jobs, setJobs] = useState<BatchJob[]>([])

  const [prompt, setPrompt] = useState('')
  const [steerInput, setSteerInput] = useState('')
  const [running, setRunning] = useState(false)
  const [streamText, setStreamText] = useState('')
  const [thinking, setThinking] = useState('')
  const [costUsd, setCostUsd] = useState<number | null>(null)
  const [planTasks, setPlanTasks] = useState<PlanTaskItem[]>([])
  const [traces, setTraces] = useState<LiveTraceItem[]>([])
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null)
  const [banner, setBanner] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [evidenceModal, setEvidenceModal] = useState<{ title: string; content: string } | null>(
    null,
  )
  const [settingsOpen, setSettingsOpen] = useState(false)

  const endRef = useRef<HTMLDivElement>(null)
  const connectedRef = useRef(false)
  const sessionGenRef = useRef(0)
  const activeSessionIdRef = useRef<string | null>(null)

  const client = useMemo(
    () => (token ? new StorageRpcClient({ baseUrl: window.location.origin, token }) : null),
    [token],
  )

  const refreshCore = useCallback(async () => {
    if (!client) return
    try {
      const [health, acctRes, sessRes, planRes, jobRes] = await Promise.all([
        client.health(),
        client.listAccounts(),
        client.listSessions(),
        client.listPlans(),
        client.listJobs(),
      ])
      const ok = Boolean(health.ok)
      connectedRef.current = ok
      setConnected(ok)
      if (health.version) setVersion(health.version)
      setAccounts(acctRes.accounts ?? [])
      setSessions(sessRes.sessions ?? [])
      setPlans(planRes.plans ?? [])
      setJobs(jobRes.jobs ?? [])
      setError(null)
    } catch (e) {
      const isAuthError = e instanceof RpcHttpError && (e.status === 401 || e.status === 403)
      if (isAuthError || !connectedRef.current) {
        connectedRef.current = false
        setConnected(false)
      }
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [client])

  useEffect(() => {
    if (!client) return
    void refreshCore()
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsub = client.subscribeEvents(() => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        void refreshCore()
      }, 150)
    })
    return () => {
      unsub()
      if (timer) clearTimeout(timer)
    }
  }, [client, refreshCore])

  const openSession = useCallback(
    async (id: string) => {
      if (!client) return
      const gen = ++sessionGenRef.current
      activeSessionIdRef.current = id
      setSessionId(id)
      setError(null)
      setStreamText('')
      setThinking('')
      setTraces([])
      setPlanTasks([])
      setCostUsd(null)
      setPendingQuestion(null)
      try {
        const res = await client.getSessionMessages(id)
        if (sessionGenRef.current !== gen) return
        const next: ThreadItem[] = []
        const views = [...(res.views ?? [])]
        let viewCursor = 0
        const flushViewsUpTo = (idx: number) => {
          while (viewCursor < views.length && (views[viewCursor]!.messageIndex ?? 0) <= idx) {
            next.push({ kind: 'view', view: views[viewCursor]! })
            viewCursor += 1
          }
        }
        const messages = res.messages ?? []
        for (let idx = 0; idx < messages.length; idx++) {
          flushViewsUpTo(idx)
          const m = messages[idx]!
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
        while (viewCursor < views.length) {
          next.push({ kind: 'view', view: views[viewCursor]! })
          viewCursor += 1
        }
        setItems(next)
      } catch (e) {
        if (sessionGenRef.current === gen) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }
    },
    [client],
  )

  const newThread = useCallback(async () => {
    if (!client) return null
    const gen = ++sessionGenRef.current
    const created = await client.createSession('New Investigation')
    if (sessionGenRef.current !== gen) return created.session.id
    activeSessionIdRef.current = created.session.id
    setSessionId(created.session.id)
    setItems([])
    setStreamText('')
    setThinking('')
    setTraces([])
    setPlanTasks([])
    setCostUsd(null)
    setPendingQuestion(null)
    await refreshCore()
    return created.session.id
  }, [client, refreshCore])

  const openEvidence = useCallback(
    async (callId: string) => {
      if (!client || !sessionId) return
      try {
        const ev = await client.getEvidence(sessionId, callId)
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
        const res = await client.learnSession(sessionId, customName)
        setBanner(
          `${res.skill.evolved ? 'Evolved' : 'Distilled'} Living Skill "${res.skill.name}" -> ${res.skill.path}`,
        )
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [client, sessionId],
  )

  const autoDiscover = useCallback(async () => {
    if (!client) return
    setError(null)
    try {
      const { discovered } = await client.discoverOnboarding(true)
      const added: string[] = []
      if (discovered.awsProfiles[0]) {
        const p = discovered.awsProfiles[0]
        await client.saveAccount({
          name: `aws-${p.name}`,
          kind: 'aws-s3',
          region: p.region || 'us-east-1',
          auth: 'profile',
          profile: p.name,
          env: 'readonly',
        })
        added.push(`AWS:${p.name}`)
      }
      if (discovered.hasGcpAdc) {
        await client.saveAccount({
          name: 'gcp-adc',
          kind: 'gcs',
          region: 'us',
          auth: 'gcp_adc',
          accessKeyId: discovered.gcpProjectId,
          env: 'readonly',
        })
        added.push('GCP:ADC')
      }
      if (discovered.hasAzureCli) {
        await client.saveAccount({
          name: 'azure-cli',
          kind: 'azure-blob',
          region: 'eastus',
          auth: 'azure_cli',
          env: 'readonly',
        })
        added.push('Azure:CLI')
      }
      await refreshCore()
      if (added.length > 0) setBanner(`Connected ${added.join(', ')} (read-only).`)
      else setSettingsOpen(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [client, refreshCore])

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
      if (text === '/discover') {
        setPrompt('')
        await autoDiscover()
        return
      }
      if (text === '/new' || text === '/clear') {
        setPrompt('')
        try {
          await newThread()
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        }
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

      let finalAnswer = ''
      try {
        const activeId = sessionId ?? (await newThread())
        if (!activeId) return
        const turnGen = sessionGenRef.current
        const isCurrentThread = () =>
          sessionGenRef.current === turnGen && activeSessionIdRef.current === activeId

        setItems((prev) => [...prev, { kind: 'user', text }])
        await client.streamTurn(activeId, text, (ev) => {
          if (!isCurrentThread()) return
          const type = String(ev.type ?? '')
          if (type === 'text_delta') {
            finalAnswer += String(ev.delta ?? '')
            setStreamText(finalAnswer)
          } else if (type === 'thought' || type === 'thinking_delta') {
            setThinking((t) => t + String(ev.text ?? ev.delta ?? ''))
          } else if (type === 'ui_view' && ev.view) {
            setItems((prev) => [...prev, { kind: 'view', view: ev.view as GenerativeViewSpec }])
          } else if (type === 'cost_update' && typeof ev.estimatedCostUsd === 'number') {
            setCostUsd(ev.estimatedCostUsd)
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
            const id = `${String(ev.parentCallId ?? Math.random())}:${String(ev.role ?? '')}`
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
            const id = `${String(ev.parentCallId ?? '')}:${String(ev.role ?? '')}`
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
        if (isCurrentThread()) {
          if (finalAnswer.trim()) {
            setItems((prev) => [...prev, { kind: 'assistant', text: finalAnswer }])
          }
          setStreamText('')
        }
        await refreshCore()
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setRunning(false)
        setTimeout(() => endRef.current?.scrollIntoView({ behavior: 'smooth' }), 60)
      }
    },
    [client, running, prompt, sessionId, newThread, refreshCore, distillSkill, autoDiscover],
  )

  const pendingPlans = plans.filter(
    (p) => p.status === 'pending_approval' || p.status === 'awaiting_second_approval',
  )
  const recentAppliedPlans = plans
    .filter(
      (p) =>
        (p.status === 'applied' || p.status === 'partially_failed') &&
        (!sessionId || p.sessionId === sessionId),
    )
    .slice(0, 3)
  const pendingJobs = jobs.filter(
    (j) => j.status === 'pending_approval' || j.status === 'dry_run' || j.status === 'running',
  )
  const inboxCount = pendingPlans.length + pendingJobs.length

  const connectWithInput = () => {
    const t = tokenInput.trim()
    if (!t) return
    localStorage.setItem('sagent_token', t)
    setToken(t)
  }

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
            onKeyDown={(e) => {
              if (e.key === 'Enter') connectWithInput()
            }}
            placeholder="Bearer token"
            style={{ flex: 1 }}
          />
          <button type="button" className="btn primary" onClick={connectWithInput}>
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

        <button
          type="button"
          className="btn primary"
          style={{ width: '100%' }}
          onClick={() =>
            void newThread().catch((e) => setError(e instanceof Error ? e.message : String(e)))
          }
        >
          + New Thread
        </button>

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
            <div key={s.id} className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
              <button
                type="button"
                className={`thread-btn ${sessionId === s.id ? 'active' : ''}`}
                style={{ flex: 1 }}
                onClick={() => void openSession(s.id)}
              >
                {s.title || s.id.slice(0, 12)}
              </button>
              <button
                type="button"
                className="btn"
                title="Delete thread"
                style={{ padding: '2px 6px', fontSize: 11 }}
                onClick={async () => {
                  if (!client) return
                  try {
                    await client.deleteSession(s.id)
                    if (sessionId === s.id) {
                      setSessionId(null)
                      setItems([])
                    }
                    await refreshCore()
                  } catch (e) {
                    setError(e instanceof Error ? e.message : String(e))
                  }
                }}
              >
                ×
              </button>
            </div>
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
            {costUsd !== null && <span className="pill">~${costUsd.toFixed(4)}</span>}
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn mobile-only"
              onClick={() =>
                void newThread().catch((e) => setError(e instanceof Error ? e.message : String(e)))
              }
            >
              + New
            </button>
            <button type="button" className="btn mobile-only" onClick={() => setSettingsOpen(true)}>
              Settings
            </button>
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
                    try {
                      const pm = await client.getPostmortem(sessionId)
                      setEvidenceModal({ title: 'Incident Postmortem', content: pm.markdown })
                    } catch (e) {
                      setError(e instanceof Error ? e.message : String(e))
                    }
                  }}
                >
                  Postmortem
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    if (!client || !sessionId) return
                    try {
                      const res = await client.forkSession(sessionId)
                      await refreshCore()
                      await openSession(res.session.id)
                    } catch (e) {
                      setError(e instanceof Error ? e.message : String(e))
                    }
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
            recentAppliedPlans.map((p) => (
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
                7 orthogonal primitives · OS-isolated <code>sandbox_run</code> · Dynamic Swarm ·
                Persisted <code>render_view</code> Generative UI · Self-evolving <code>/learn</code>{' '}
                Skills.
              </p>
              {accounts.length === 0 && (
                <button type="button" className="btn primary" onClick={() => void autoDiscover()}>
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
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && steerInput.trim()) {
                      void client
                        .steerSession(sessionId, steerInput.trim())
                        .then(() => setSteerInput(''))
                        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                    }
                  }}
                  placeholder="Steer active investigation mid-turn…"
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn primary"
                  disabled={!steerInput.trim()}
                  onClick={async () => {
                    try {
                      await client.steerSession(sessionId, steerInput.trim())
                      setSteerInput('')
                    } catch (e) {
                      setError(e instanceof Error ? e.message : String(e))
                    }
                  }}
                >
                  Steer
                </button>
                <button
                  type="button"
                  className="btn danger"
                  onClick={() =>
                    void client
                      .cancelTurn(sessionId)
                      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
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
                  placeholder="Ask anything about buckets, 403s, Iceberg/Delta, or costs… (/learn, /settings, /discover, /new)"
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
    </div>
  )
}
