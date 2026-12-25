import type {
  BatchJob,
  ChangePlan,
  RpcPlanSimulation,
  StorageRpcClient,
} from '@storage-agent/core/client'
import { useState } from 'react'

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

/** Inline Governance Card for L2 Change Plans (typed directly against core `ChangePlan`). */
export function PlanApprovalCard({
  plan,
  client,
  onMutated,
}: {
  plan: ChangePlan
  client: StorageRpcClient
  onMutated: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [approver, setApprover] = useState('')
  const [sim, setSim] = useState<RpcPlanSimulation | null>(null)
  const [tf, setTf] = useState<string | null>(null)
  const [verifyNote, setVerifyNote] = useState<string | null>(null)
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

  return (
    <div className="inline-card">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className="pill warn">
            {plan.risk} PLAN · {plan.accountName}
          </span>
          <strong style={{ fontSize: 13 }}>{plan.title}</strong>
          <span className="pill">{plan.status}</span>
        </div>
        <span className="muted-mono">{plan.id.slice(0, 12)}</span>
      </div>
      <div style={{ fontSize: 13, marginBottom: 8 }}>{plan.summary}</div>
      {(plan.firstApprovedBy || plan.secondApprovedBy) && (
        <div className="muted-mono" style={{ marginBottom: 6 }}>
          Approved by: {[plan.firstApprovedBy, plan.secondApprovedBy].filter(Boolean).join(', ')}
        </div>
      )}
      {plan.preflightNotes.length > 0 && (
        <div style={{ fontSize: 12, color: 'var(--warn)', marginBottom: 8 }}>
          {plan.preflightNotes.map((n, i) => (
            <div key={i}>• {n}</div>
          ))}
        </div>
      )}
      <div className="row" style={{ gap: 6 }}>
        {(plan.status === 'pending_approval' || plan.status === 'awaiting_second_approval') && (
          <>
            {(plan.requireDualApproval || plan.status === 'awaiting_second_approval') && (
              <input
                value={approver}
                onChange={(e) => setApprover(e.target.value)}
                placeholder={
                  plan.status === 'awaiting_second_approval'
                    ? '2nd reviewer name (distinct)'
                    : 'Reviewer name (optional)'
                }
                style={{ width: 175 }}
              />
            )}
            <button
              type="button"
              className="btn ok"
              disabled={busy || (plan.status === 'awaiting_second_approval' && !approver.trim())}
              onClick={() =>
                runAction(() =>
                  client.approvePlan(plan.id, approver.trim() || undefined).then(() => {
                    setApprover('')
                  }),
                )
              }
            >
              {plan.status === 'awaiting_second_approval'
                ? '2nd Reviewer Approve'
                : 'Approve & Apply'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                runAction(async () => {
                  const res = await client.simulatePlan(plan.id)
                  setSim(res.simulation)
                })
              }
            >
              Simulate Impact
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => runAction(() => client.rejectPlan(plan.id).then(() => {}))}
            >
              Reject
            </button>
          </>
        )}
        {(plan.status === 'applied' || plan.status === 'partially_failed') && (
          <>
            {plan.status === 'applied' && (
              <button
                type="button"
                className="btn ok"
                disabled={busy}
                onClick={() =>
                  runAction(async () => {
                    const res = await client.verifyPlan(plan.id)
                    setVerifyNote(JSON.stringify(res.verification))
                  })
                }
              >
                Verify Live
              </button>
            )}
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => runAction(() => client.rollbackPlan(plan.id).then(() => {}))}
            >
              Rollback Snapshot
            </button>
          </>
        )}
        <button type="button" className="btn" onClick={() => setShowDiff((v) => !v)}>
          {showDiff ? 'Hide Steps' : `Steps (${plan.steps.length})`}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() =>
            runAction(async () => {
              const res = await client.exportPlanIac(plan.id, 'terraform')
              setTf(res.content)
            })
          }
        >
          Terraform HCL
        </button>
      </div>
      {err && (
        <div className="error-banner" style={{ marginTop: 8 }}>
          {err}
        </div>
      )}
      {verifyNote && <pre style={{ marginTop: 8, maxHeight: 160 }}>{verifyNote}</pre>}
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
        <div className="sim-box">
          {plan.steps.map((s) => (
            <div key={s.index} style={{ fontSize: 12, marginBottom: 6 }}>
              <span className="pill" style={{ marginRight: 6 }}>
                {s.service}:{s.operation}
              </span>
              <span>{s.reason}</span>
            </div>
          ))}
          <pre style={{ maxHeight: 220 }}>{JSON.stringify(plan.steps, null, 2)}</pre>
        </div>
      )}
      {tf && <pre style={{ marginTop: 8, maxHeight: 220 }}>{tf}</pre>}
    </div>
  )
}

/** Inline Governance Card for L3 Batch Jobs (typed directly against core `BatchJob`). */
export function JobApprovalCard({
  job,
  client,
  onMutated,
}: {
  job: BatchJob
  client: StorageRpcClient
  onMutated: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const runAction = async (fn: () => Promise<unknown>) => {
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

  return (
    <div className="inline-card">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className={`pill ${job.manifest.irreversible ? 'danger' : 'warn'}`}>
            L3 · {job.kind}
          </span>
          <strong style={{ fontSize: 13 }}>
            {String(job.spec.bucket ?? '')}
            {job.spec.prefix ? `/${String(job.spec.prefix)}` : ''} — {job.title}
          </strong>
          <span className="pill">{job.status}</span>
        </div>
        <span className="muted-mono">
          matched={job.manifest.objectCount} ok={job.succeeded} err={job.failed}
        </span>
      </div>
      {job.manifest.sampleKeys.length > 0 && (
        <div className="muted-mono" style={{ marginBottom: 8 }}>
          Samples: {job.manifest.sampleKeys.slice(0, 4).join(', ')}
        </div>
      )}
      <div className="row" style={{ gap: 6 }}>
        {(job.status === 'pending_approval' || job.status === 'dry_run') && (
          <button
            type="button"
            className="btn ok"
            disabled={busy}
            onClick={() => runAction(() => client.approveJob(job.id))}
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
            onClick={() => runAction(() => client.cancelJob(job.id))}
          >
            Cancel
          </button>
        )}
      </div>
      {err && (
        <div className="error-banner" style={{ marginTop: 8 }}>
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
