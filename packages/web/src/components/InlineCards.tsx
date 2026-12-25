import { useState } from 'react'
import type { RpcClient } from '../api'

export interface ChangePlanView {
  id: string
  accountId: string
  bucket: string
  summary: string
  risk: string
  status: string
  steps: Array<{
    index: number
    kind: string
    summary: string
    status: string
    before?: unknown
    after?: unknown
  }>
}

export interface BatchJobView {
  id: string
  accountId: string
  kind: string
  title?: string
  bucket?: string
  prefix?: string
  status: string
  totalMatched: number
  processed: number
  succeeded: number
  failed: number
  sampleKeys?: string[]
  requiresConfirmation?: boolean
}

export interface PendingQuestion {
  id: string
  question: string
  options?: string[]
}

export interface LiveTraceItem {
  id: string
  kind: 'tool' | 'subagent' | 'sandbox'
  label: string
  detail?: string
  callId?: string
  status: 'running' | 'done' | 'error'
}

export interface PlanTaskItem {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'blocked'
}

interface SimulationSummary {
  overallRisk: string
  warnings: string[]
  steps: Array<{ stepId: string; action: string; bucket: string; summary: string }>
}

/** Inline Generative Card for L2 Change Plans (Before/After Diff + Pre-Apply Simulation + 1-Click Approval). */
export function PlanApprovalCard({
  plan,
  client,
  onMutated,
}: {
  plan: ChangePlanView
  client: RpcClient
  onMutated: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [sim, setSim] = useState<SimulationSummary | null>(null)
  const [tf, setTf] = useState<string | null>(null)
  const [showDiff, setShowDiff] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true)
    setErr(null)
    try {
      await fn()
      await onMutated()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const runSimulate = async () => {
    setBusy(true)
    setErr(null)
    try {
      const res = await client.post<{ simulation: SimulationSummary }>(
        `/v1/plans/${encodeURIComponent(plan.id)}/simulate`,
      )
      setSim(res.simulation)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const runTerraform = async () => {
    setBusy(true)
    setErr(null)
    try {
      const res = await client.get<{ content: string }>(
        `/v1/plans/${encodeURIComponent(plan.id)}/iac?format=terraform`,
      )
      setTf(res.content)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const riskClass = plan.risk === 'high' ? 'danger' : plan.risk === 'medium' ? 'warn' : 'ok'

  return (
    <div className="inline-card">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className={`pill ${riskClass}`}>
            L2 PLAN · {(plan.risk || 'medium').toUpperCase()}
          </span>
          <strong style={{ fontSize: 13 }}>{plan.bucket || plan.summary}</strong>
          <span className="pill">{plan.status}</span>
        </div>
        <span className="muted-mono">{plan.id.slice(0, 12)}</span>
      </div>
      <div style={{ fontSize: 13, marginBottom: 8 }}>{plan.summary}</div>
      <div className="row" style={{ gap: 6, marginBottom: sim || tf || showDiff ? 8 : 0 }}>
        {(plan.status === 'pending_approval' || plan.status === 'awaiting_second_approval') && (
          <>
            <button
              type="button"
              className="btn ok"
              disabled={busy}
              onClick={() =>
                runAction(async () => {
                  await client.post(`/v1/plans/${encodeURIComponent(plan.id)}/approve`)
                })
              }
            >
              Approve &amp; Apply
            </button>
            <button type="button" className="btn" disabled={busy} onClick={runSimulate}>
              Simulate Impact
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() =>
                runAction(async () => {
                  await client.post(`/v1/plans/${encodeURIComponent(plan.id)}/reject`)
                })
              }
            >
              Reject
            </button>
          </>
        )}
        {plan.status === 'applied' && (
          <button
            type="button"
            className="btn danger"
            disabled={busy}
            onClick={() =>
              runAction(async () => {
                await client.post(`/v1/plans/${encodeURIComponent(plan.id)}/rollback`)
              })
            }
          >
            Rollback Snapshot
          </button>
        )}
        <button type="button" className="btn" onClick={() => setShowDiff((v) => !v)}>
          {showDiff ? 'Hide Diff' : `Steps (${plan.steps.length})`}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={runTerraform}>
          Terraform HCL
        </button>
      </div>
      {err && (
        <div className="error-banner" style={{ marginTop: 8, marginBottom: 0 }}>
          {err}
        </div>
      )}
      {sim && (
        <div className="sim-box">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
            <strong>Pre-Apply Impact Simulation</strong>
            <span
              className={`pill ${sim.overallRisk === 'danger' ? 'danger' : sim.overallRisk === 'caution' ? 'warn' : 'ok'}`}
            >
              {sim.overallRisk.toUpperCase()}
            </span>
          </div>
          {sim.warnings.map((w, i) => (
            <div key={i} style={{ fontSize: 12, color: 'var(--warn)', marginBottom: 3 }}>
              • {w}
            </div>
          ))}
          {sim.steps.slice(0, 4).map((s, i) => (
            <div key={i} style={{ fontSize: 12 }}>
              <span className="pill" style={{ marginRight: 6 }}>
                {s.action}
              </span>
              <strong>{s.bucket}:</strong> {s.summary}
            </div>
          ))}
        </div>
      )}
      {showDiff && (
        <pre style={{ marginTop: 8, maxHeight: 220 }}>{JSON.stringify(plan.steps, null, 2)}</pre>
      )}
      {tf && <pre style={{ marginTop: 8, maxHeight: 220 }}>{tf}</pre>}
    </div>
  )
}

/** Inline Generative Card for L3 Batch Data Plane Jobs (Dry-Run + 1-Click Approval). */
export function JobApprovalCard({
  job,
  client,
  onMutated,
}: {
  job: BatchJobView
  client: RpcClient
  onMutated: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const runAction = async (path: string, body?: unknown) => {
    setBusy(true)
    setErr(null)
    try {
      await client.post(path, body)
      await onMutated()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="inline-card">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className="pill warn">L3 BATCH · {job.kind}</span>
          <strong style={{ fontSize: 13 }}>
            {job.bucket || job.title || job.id.slice(0, 12)}
            {job.prefix ? `/${job.prefix}` : ''}
          </strong>
          <span className="pill">{job.status}</span>
        </div>
        <span className="muted-mono">
          ok={job.succeeded} err={job.failed}
        </span>
      </div>
      {job.sampleKeys && job.sampleKeys.length > 0 && (
        <div className="muted-mono" style={{ marginBottom: 8 }}>
          Samples: {job.sampleKeys.slice(0, 4).join(', ')}
        </div>
      )}
      <div className="row" style={{ gap: 6 }}>
        {(job.status === 'pending_approval' || job.status === 'dry_run') && (
          <button
            type="button"
            className="btn ok"
            disabled={busy}
            onClick={() => runAction(`/v1/jobs/${encodeURIComponent(job.id)}/approve`)}
          >
            Approve &amp; Execute
          </button>
        )}
        {(job.status === 'pending_approval' ||
          job.status === 'dry_run' ||
          job.status === 'running') && (
          <button
            type="button"
            className="btn danger"
            disabled={busy}
            onClick={() => runAction(`/v1/jobs/${encodeURIComponent(job.id)}/cancel`)}
          >
            Cancel
          </button>
        )}
      </div>
      {err && (
        <div className="error-banner" style={{ marginTop: 8, marginBottom: 0 }}>
          {err}
        </div>
      )}
    </div>
  )
}

/** Interactive Agent `ask` Question Card rendered inline in the thread stream. */
export function DecisionCard({
  question,
  onAnswer,
}: {
  question: PendingQuestion
  onAnswer: (answer: string) => void
}) {
  const [custom, setCustom] = useState('')
  return (
    <div className="inline-card" style={{ borderColor: 'var(--accent)' }}>
      <div className="pill" style={{ marginBottom: 6, color: 'var(--accent)' }}>
        AGENT INPUT REQUIRED
      </div>
      <div style={{ fontWeight: 600, marginBottom: 8 }}>{question.question}</div>
      {question.options && question.options.length > 0 && (
        <div className="row" style={{ gap: 6, marginBottom: 8 }}>
          {question.options.map((opt) => (
            <button key={opt} type="button" className="btn primary" onClick={() => onAnswer(opt)}>
              {opt}
            </button>
          ))}
        </div>
      )}
      <div className="row" style={{ gap: 6 }}>
        <input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          placeholder="Or type a custom answer…"
          style={{ flex: 1 }}
        />
        <button
          type="button"
          className="btn"
          disabled={!custom.trim()}
          onClick={() => {
            onAnswer(custom.trim())
            setCustom('')
          }}
        >
          Send
        </button>
      </div>
    </div>
  )
}

/** Compact Live Plan + Thinking + Tool/Sandbox/Swarm Activity Card. */
export function LiveActivityCard({
  thinking,
  planTasks,
  traces,
  onOpenEvidence,
}: {
  thinking: string
  planTasks: PlanTaskItem[]
  traces: LiveTraceItem[]
  onOpenEvidence: (callId: string) => void
}) {
  const [showThinking, setShowThinking] = useState(false)
  if (!thinking && planTasks.length === 0 && traces.length === 0) return null

  return (
    <div className="inline-card" style={{ background: 'rgba(15, 23, 42, 0.7)' }}>
      {thinking && (
        <div style={{ marginBottom: planTasks.length || traces.length ? 8 : 0 }}>
          <button
            type="button"
            className="btn"
            style={{ fontSize: 11, padding: '3px 8px' }}
            onClick={() => setShowThinking((v) => !v)}
          >
            {showThinking ? 'Hide Reasoning' : `Reasoning (${thinking.length} chars)`}
          </button>
          {showThinking && (
            <pre style={{ marginTop: 6, maxHeight: 180, color: 'var(--muted)' }}>{thinking}</pre>
          )}
        </div>
      )}
      {planTasks.length > 0 && (
        <div style={{ marginBottom: traces.length ? 8 : 0 }}>
          <div className="muted-mono" style={{ marginBottom: 4 }}>
            INVESTIGATION PLAN
          </div>
          {planTasks.map((t) => (
            <div key={t.id} style={{ fontSize: 12.5, display: 'flex', gap: 6 }}>
              <span>
                {t.status === 'completed'
                  ? '✓'
                  : t.status === 'in_progress'
                    ? '▸'
                    : t.status === 'blocked'
                      ? '!'
                      : '○'}
              </span>
              <span style={{ color: t.status === 'completed' ? 'var(--muted)' : 'var(--text)' }}>
                {t.content}
              </span>
            </div>
          ))}
        </div>
      )}
      {traces.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {traces.slice(-10).map((tr) => (
            <div
              key={tr.id}
              className="trace-item"
              style={{
                margin: 0,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <span>
                <span
                  className={`pill ${tr.status === 'error' ? 'danger' : tr.status === 'done' ? 'ok' : 'warn'}`}
                  style={{ marginRight: 6 }}
                >
                  {tr.kind}
                </span>
                <strong>{tr.label}</strong>
                {tr.detail ? ` — ${tr.detail.slice(0, 90)}` : ''}
              </span>
              {tr.callId && (
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={() => onOpenEvidence(tr.callId!)}
                >
                  #ev-{tr.callId.slice(0, 8)}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
