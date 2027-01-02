/** Settings and dangers of a bucket: the audit, what is set, and what was deleted. */
import { ExternalLink, RefreshCw, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, dismissSuggestion, messageOf, serverText } from '../api'
import { CHANGE_EVENT, type ChangeEventDetail, useChanges } from '../changes'
import { formatDateTime, type Lang, t } from '../i18n'
import type { AuditFinding, AuditReport, FixId } from '../types'
import { BucketSettings } from './BucketSettings'
import { DeletedObjects } from './DeletedObjects'
import { Kept, useShown } from './Kept'
import { StatusBar, Toolbar, useShell } from './Shell'

const SEV_TEXT: Record<string, string> = {
  critical: 'text-rose-700 dark:text-rose-400',
  high: 'text-amber-700 dark:text-amber-400',
  medium: '',
  info: '',
}

const ZH_FIX: Record<FixId, string> = {
  enable_bpa: '打开全部 4 项保护',
  remove_public_policy: '移除公开语句',
  enable_encryption: '开启默认加密',
  add_abort_multipart_rule: '添加 7 天清理规则',
  add_noncurrent_expiration_rule: '添加 90 天过期规则',
  add_cors_rule: '添加 CORS 规则',
}

const ZH_SEV: Record<string, string> = {
  critical: '严重',
  high: '高危',
  medium: '中危',
  info: '提示',
}
const ZH_CAT: Record<string, string> = {
  security: '安全',
  cost: '成本',
  reliability: '可靠性',
  lakehouse: '数据湖',
}

function localizeFinding(lang: Lang, f: AuditFinding) {
  return {
    sev: (lang === 'zh' && ZH_SEV[f.severity]) || f.severity.toUpperCase(),
    cat: (lang === 'zh' && ZH_CAT[f.category]) || f.category,
    title: serverText(f.title),
    detail: serverText(f.detail),
    remediation: serverText(f.remediation),
  }
}

const MAX_STEPS = 20

const muted = { color: 'var(--text-muted)' }

export function GovernanceOpsView(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  refreshNonce?: number
  focusTool?: { tool: 'undelete' | 'cors'; nonce: number } | null
  /** The tool was opened, so it is not opened again. */
  onConsumeFocusTool?: () => void
  onHome: () => void
  onAskCopilot: (prompt: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const { lang } = props
  const zh = lang === 'zh'
  const shown = useShown()
  const { canAsk } = useShell()
  const changes = useChanges()
  const [subTab, setSubTab] = useState<'audit' | 'config' | 'undelete'>('audit')
  const [testNonce, setTestNonce] = useState(0)
  const [audit, setAudit] = useState<AuditReport | null>(null)
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditError, setAuditError] = useState('')
  /** Audits every bucket of the connection instead of the open one. */
  const [auditAll, setAuditAll] = useState(false)
  const [fixingAll, setFixingAll] = useState(false)
  const [sevFilter, setSevFilter] = useState<'all' | 'critical' | 'high' | 'medium'>('all')
  /** Findings in many buckets whose list is open. */
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set())
  const auditSeqRef = useRef(0)
  const auditAbortRef = useRef<AbortController | null>(null)
  const loadedAuditScopeRef = useRef('')
  const runningAuditScopeRef = useRef('')

  const auditScope = `${props.conn}\0${auditAll ? '*' : props.bucket}`
  const [shownAuditScope, setShownAuditScope] = useState(auditScope)
  if (shownAuditScope !== auditScope) {
    setShownAuditScope(auditScope)
    setAudit(null)
    setAuditError('')
    setSevFilter('all')
    loadedAuditScopeRef.current = ''
  }

  const runAudit = useCallback(async () => {
    if (!props.bucket) return
    auditAbortRef.current?.abort()
    const ac = new AbortController()
    auditAbortRef.current = ac
    const seq = ++auditSeqRef.current
    runningAuditScopeRef.current = auditScope
    setAuditLoading(true)
    setAuditError('')
    try {
      const data = await apiJson<AuditReport>('/api/audit', {
        method: 'POST',
        signal: ac.signal,
        body: JSON.stringify({ conn: props.conn, bucket: auditAll ? undefined : props.bucket }),
      })
      if (auditSeqRef.current !== seq || ac.signal.aborted) return
      setAudit(data)
      loadedAuditScopeRef.current = auditScope
    } catch (err) {
      if (auditSeqRef.current !== seq || ac.signal.aborted) return
      const msg = messageOf(err)
      setAuditError(msg)
      setAudit(null)
    } finally {
      if (auditSeqRef.current === seq) {
        runningAuditScopeRef.current = ''
        setAuditLoading(false)
      }
    }
  }, [props.conn, props.bucket, auditAll, auditScope])

  const auditVisible = shown && subTab === 'audit'
  useEffect(() => {
    if (!auditVisible || loadedAuditScopeRef.current === auditScope) return
    if (runningAuditScopeRef.current !== auditScope) void runAudit()
  }, [auditVisible, auditScope, runAudit])
  // An audit goes on while another page is open. It ends with the place that it is about.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the place is what ends it.
  useEffect(
    () => () => {
      auditAbortRef.current?.abort()
      runningAuditScopeRef.current = ''
    },
    [auditScope],
  )
  /** Something was changed since it was read, also by the one that runs now. The next look starts over. */
  const forgetAudit = useCallback(() => {
    auditAbortRef.current?.abort()
    loadedAuditScopeRef.current = ''
    runningAuditScopeRef.current = ''
  }, [])
  const read = useRef(props.refreshNonce ?? 0)
  useEffect(() => {
    if ((props.refreshNonce ?? 0) === read.current) return
    read.current = props.refreshNonce ?? 0
    if (auditVisible) void runAudit()
    else forgetAudit()
  }, [props.refreshNonce, auditVisible, runAudit, forgetAudit])

  // The app only reports changes of the open bucket.
  useEffect(() => {
    if (!auditAll) return
    const onChange = (ev: Event) => {
      const { status, places } = (ev as CustomEvent<ChangeEventDetail>).detail
      if (!status || ['pending', 'rejected', 'applying'].includes(status)) return
      const elsewhere = places?.every((p) => p.bucket !== props.bucket)
      if (elsewhere && places?.some((p) => p.conn === props.conn)) {
        if (auditVisible) void runAudit()
        else forgetAudit()
      }
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [auditAll, auditVisible, props.conn, props.bucket, runAudit, forgetAudit])

  const consume = useRef(props.onConsumeFocusTool)
  consume.current = props.onConsumeFocusTool
  useEffect(() => {
    if (!props.focusTool) return
    consume.current?.()
    if (props.focusTool.tool === 'undelete') return setSubTab('undelete')
    setSubTab('config')
    setTestNonce(props.focusTool.nonce)
  }, [props.focusTool])

  const fixIt = async (bucket: string, fix: FixId) => {
    await changes.run({
      conn: props.conn,
      bucket,
      intent: { type: 'fix', fix },
    })
  }

  /** One plan for all of these findings. The same fix for the same bucket is one step. */
  const fixAll = async (from: AuditFinding[]) => {
    if (fixingAll) return
    const steps = new Map<string, { bucket: string; fix: FixId; solves: string[] }>()
    const order = ['critical', 'high', 'medium', 'info']
    for (const f of [...from].sort(
      (a, b) => order.indexOf(a.severity) - order.indexOf(b.severity),
    )) {
      if (!f.fix) continue
      const id = `${f.bucket}\0${f.fix}`
      const step = steps.get(id)
      if (!step) steps.set(id, { bucket: f.bucket, fix: f.fix, solves: [f.code] })
      else if (!step.solves.includes(f.code)) step.solves.push(f.code)
    }
    const all = [...steps.values()]
    const now = all.slice(0, MAX_STEPS)
    const zh = props.lang === 'zh'
    setFixingAll(true)
    try {
      await changes.plan({
        goal: zh ? `修复体检发现的 ${now.length} 项问题` : `Fix ${now.length} audit findings`,
        reason:
          all.length > now.length
            ? zh
              ? `一次最多 ${MAX_STEPS} 步，这里是最严重的 ${MAX_STEPS} 项。完成后还剩 ${all.length - now.length} 项，可以再来一次。`
              : `At most ${MAX_STEPS} steps at once, so these are the most severe. ${all.length - now.length} more are left for the next round.`
            : undefined,
        steps: now.map(({ bucket, fix, solves }) => ({
          conn: props.conn,
          bucket,
          intent: { type: 'fix', fix },
          solves,
        })),
      })
    } finally {
      setFixingAll(false)
    }
  }

  const allFindings = audit?.buckets.flatMap((b) => b.findings) || []
  // What a goal judges is shown with the goal, and what was put away stays away.
  const covered = allFindings.filter((f) => f.goal && !f.dismissed)
  const dismissed = allFindings.filter((f) => f.dismissed)
  const suggestions = allFindings.filter((f) => !f.goal && !f.dismissed)
  const findings = suggestions.filter((f) => sevFilter === 'all' || f.severity === sevFilter)
  /** With what the goals judge: a public bucket is severe wherever it is dealt with. */
  const ofSeverity = (sev: AuditFinding['severity']) =>
    [...suggestions, ...covered].filter((f) => f.severity === sev).length
  const totalIssues = [...suggestions, ...covered].filter((f) => f.severity !== 'info').length
  const severeCovered = covered.some((f) => f.severity === 'critical' || f.severity === 'high')

  const dismiss = async (f: AuditFinding, on: boolean) => {
    try {
      await dismissSuggestion(props.conn, f.bucket, f.code, on)
      setAudit(
        (cur) =>
          cur && {
            ...cur,
            buckets: cur.buckets.map((b) => ({
              ...b,
              findings: b.findings.map((x) =>
                x.bucket === f.bucket && x.code === f.code ? { ...x, dismissed: on } : x,
              ),
            })),
          },
      )
    } catch (err) {
      props.onNotify(messageOf(err), 'err')
    }
  }

  const sevLabels: Record<'all' | 'critical' | 'high' | 'medium', string> = {
    all: t(props.lang, 'allSev'),
    critical: t(props.lang, 'criticalSev'),
    high: t(props.lang, 'highSev'),
    medium: t(props.lang, 'mediumSev'),
  }

  const fixes = (list: AuditFinding[]) =>
    new Set(list.filter((f) => f.fix).map((f) => `${f.bucket}\0${f.fix}`)).size
  /** The same finding in many buckets is one row. */
  const groups = [...new Set(findings.map((f) => f.code))].map((code) =>
    findings.filter((f) => f.code === code),
  )
  const allFixes = fixes(findings)
  const summary = (['critical', 'high', 'medium'] as const).filter((sev) => ofSeverity(sev) > 0)

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <Toolbar
        tabs
        title={
          <span data-testid="governance-bucket" className="truncate px-1 font-semibold">
            {props.bucket}
          </span>
        }
      >
        {subTab === 'audit' && audit && (
          <a
            href={`/api/audit/${encodeURIComponent(audit.reportId)}/report.html`}
            target="_blank"
            rel="noreferrer"
            title={zh ? '打开报告，可以打印或存成 PDF' : 'Open the report, to print or save as PDF'}
            aria-label={t(lang, 'printPdf')}
            className="icon-btn"
          >
            <ExternalLink className="h-4 w-4" />
          </a>
        )}
        {subTab === 'audit' && (
          <button
            type="button"
            onClick={() => void runAudit()}
            title={t(lang, 'rescan')}
            aria-label={t(lang, 'rescan')}
            className="icon-btn"
          >
            <RefreshCw className={`h-4 w-4 ${auditLoading ? 'animate-spin' : ''}`} />
          </button>
        )}
      </Toolbar>

      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <div className="segmented" role="tablist">
            {(
              [
                ['audit', t(lang, 'runAudit')],
                ['config', t(lang, 'bucketConfig')],
                ['undelete', t(lang, 'undelete')],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                onClick={() => setSubTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {subTab === 'audit' && (
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={auditAll}
                onChange={(e) => setAuditAll(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              {zh ? '所有桶' : 'All buckets'}
            </label>
          )}
        </div>
        <Kept active={subTab === 'config'}>
          <BucketSettings
            lang={lang}
            conn={props.conn}
            bucket={props.bucket}
            refreshNonce={props.refreshNonce}
            testNonce={testNonce}
            onNotify={props.onNotify}
          />
        </Kept>
        <Kept active={subTab === 'undelete'}>
          <DeletedObjects
            lang={lang}
            conn={props.conn}
            bucket={props.bucket}
            prefix={props.prefix}
            refreshNonce={props.refreshNonce}
          />
        </Kept>
        <div hidden={subTab !== 'audit'}>
          {auditLoading && !audit && (
            <div className="appear-late" style={muted}>
              {zh ? '正在检查…' : 'Checking…'}
            </div>
          )}
          {!auditLoading && !audit && auditError && (
            <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
              <XCircle className="h-6 w-6 text-rose-500" />
              <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
                {props.lang === 'zh' ? '安全审计扫描失败' : 'Governance audit failed'}
              </div>
              <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
                {auditError}
              </div>
              <button type="button" onClick={() => void runAudit()} className="btn">
                {props.lang === 'zh' ? '重试扫描' : 'Retry scan'}
              </button>
            </div>
          )}
          {audit && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="flex min-w-0 flex-1 basis-60 flex-wrap items-baseline gap-x-3">
                  <h2 data-testid="audit-count" className="text-base font-semibold">
                    {zh
                      ? `${suggestions.length} 条建议`
                      : `${suggestions.length} suggestion${suggestions.length === 1 ? '' : 's'}`}
                    {!audit.complete && (zh ? '（没有查全）' : ' (incomplete)')}
                  </h2>
                  <span data-testid="audit-severity">
                    {summary.map((sev, i) => (
                      <span key={sev} className={SEV_TEXT[sev]}>
                        {i > 0 && ' · '}
                        {ofSeverity(sev)} {sevLabels[sev]}
                      </span>
                    ))}
                  </span>
                </div>
                {suggestions.length > 8 && (
                  <div className="segmented">
                    {(['all', 'critical', 'high', 'medium'] as const).map((sev) => (
                      <button
                        key={sev}
                        type="button"
                        aria-pressed={sevFilter === sev}
                        onClick={() => setSevFilter(sev)}
                      >
                        {sevLabels[sev]}
                      </button>
                    ))}
                  </div>
                )}
                {allFixes > 0 && (
                  <button
                    type="button"
                    data-testid="fix-all"
                    disabled={fixingAll || auditLoading}
                    onClick={() => void fixAll(findings)}
                    className="btn-primary"
                  >
                    {zh ? `一次修复 ${allFixes} 项…` : `Fix all ${allFixes}…`}
                  </button>
                )}
              </div>

              {covered.length > 0 && (
                <details
                  data-testid="audit-covered"
                  open={severeCovered || undefined}
                  className="surface-card pt-3"
                >
                  <summary className="cursor-pointer">
                    {zh
                      ? `另有 ${covered.length} 项由你的目标判断`
                      : `${covered.length} more are judged by your goals`}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault()
                        props.onHome()
                      }}
                      className="link ml-2"
                    >
                      {zh ? '在首页处理' : 'Handle them on the first page'}
                    </button>
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {covered.map((f, i) => (
                      <li key={i} className="break-words">
                        <span className={`mr-2 ${SEV_TEXT[f.severity] ?? ''}`}>
                          {localizeFinding(lang, f).sev}
                        </span>
                        {f.bucket} · {localizeFinding(lang, f).title} ·{' '}
                        <span style={muted}>{serverText(f.goal!)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {!audit.complete && (
                <div
                  data-testid="audit-incomplete"
                  className="surface-card pt-3 text-amber-800 dark:text-amber-300"
                >
                  {zh
                    ? '下面的内容没能检查，不代表没有问题：'
                    : 'These could not be checked, which does not mean they are fine:'}
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    {audit.incompleteReasons.map((r) => (
                      <li key={r} className="break-words">
                        {serverText(r)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {findings.length === 0 ? (
                <div className="surface-card py-6 text-center" style={muted}>
                  {suggestions.length > 0 ? (
                    zh ? (
                      `没有“${sevLabels[sevFilter]}”的项`
                    ) : (
                      `Nothing is "${sevLabels[sevFilter]}"`
                    )
                  ) : totalIssues === 0 && audit.complete ? (
                    t(lang, 'zeroIssues')
                  ) : (
                    <span>{zh ? '没有其他建议' : 'No other suggestion'}</span>
                  )}
                </div>
              ) : (
                <ul className="surface-card">
                  {groups.map((list) => {
                    const f = list[0]!
                    const loc = localizeFinding(lang, f)
                    const buckets = new Set(list.map((x) => x.bucket)).size
                    const open = list.length === 1 || unfolded.has(f.code)
                    const n = fixes(list)
                    return (
                      <li
                        key={f.code}
                        data-testid="finding"
                        className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b py-3 last:border-b-0"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <span className={`w-9 shrink-0 ${SEV_TEXT[f.severity] ?? ''}`}>
                          {loc.sev}
                        </span>
                        <div className="min-w-0 flex-1 basis-72 space-y-1">
                          <div className="font-medium">
                            {loc.title}
                            {auditAll && (
                              <span className="ml-2 font-normal" style={muted}>
                                {buckets === 1
                                  ? f.bucket
                                  : zh
                                    ? `${buckets} 个桶`
                                    : `${buckets} buckets`}
                              </span>
                            )}
                          </div>
                          {list.length === 1 && (
                            <p style={{ color: 'var(--text-secondary)' }}>{loc.detail}</p>
                          )}
                          <p style={muted}>{loc.remediation}</p>
                          {list.length > 1 && (
                            <button
                              type="button"
                              aria-expanded={open}
                              onClick={() =>
                                setUnfolded((cur) => {
                                  const next = new Set(cur)
                                  if (!next.delete(f.code)) next.add(f.code)
                                  return next
                                })
                              }
                              className="link"
                            >
                              {open
                                ? zh
                                  ? '收起'
                                  : 'Less'
                                : zh
                                  ? `看这 ${list.length} 处`
                                  : `See all ${list.length}`}
                            </button>
                          )}
                          {list.length > 1 && open && (
                            <ul className="space-y-1.5">
                              {list.map((x, i) => (
                                <li key={i} className="flex flex-wrap items-baseline gap-x-3">
                                  <span className="min-w-0 flex-1 basis-60 break-words">
                                    {auditAll && <b className="mr-2 font-medium">{x.bucket}</b>}
                                    <span style={{ color: 'var(--text-secondary)' }}>
                                      {localizeFinding(lang, x).detail}
                                    </span>
                                  </span>
                                  {x.fix && (
                                    <button
                                      type="button"
                                      onClick={() => void fixIt(x.bucket, x.fix!)}
                                      className="link"
                                    >
                                      {zh ? '只修这个' : 'Fix this one'}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => void dismiss(x, true)}
                                    className="link"
                                  >
                                    {zh ? '不再提醒' : 'Do not show again'}
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {canAsk && (
                            <button
                              type="button"
                              onClick={() =>
                                props.onAskCopilot(
                                  zh
                                    ? `体检发现「${loc.title}」(${f.code})，涉及桶 ${[...new Set(list.map((x) => x.bucket))].slice(0, 20).join('、')}：${loc.detail} 请先查清现状，再给出不影响现有访问的处理办法。`
                                    : `The audit found "${loc.title}" (${f.code}) in ${[...new Set(list.map((x) => x.bucket))].slice(0, 20).join(', ')}: ${loc.detail} Look at how things are first, then propose a way that does not break current access.`,
                                )
                              }
                              className="btn-ghost h-7 rounded-md px-2"
                            >
                              {t(lang, 'askAi')}
                            </button>
                          )}
                          {list.length === 1 && (
                            <button
                              type="button"
                              onClick={() => void dismiss(f, true)}
                              className="btn-ghost h-7 rounded-md px-2"
                            >
                              {zh ? '不再提醒' : 'Do not show again'}
                            </button>
                          )}
                          {n > 0 && (
                            <button
                              type="button"
                              disabled={fixingAll}
                              onClick={() =>
                                void (n === 1 ? fixIt(f.bucket, f.fix!) : fixAll(list))
                              }
                              className="btn"
                            >
                              {zh ? ZH_FIX[f.fix!] : t(lang, 'previewSafeFix')}
                              {n > 1 && (zh ? `（${n} 个桶）` : ` (${n} buckets)`)}…
                            </button>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
              {dismissed.length > 0 && (
                <details data-testid="audit-dismissed">
                  <summary className="cursor-pointer" style={muted}>
                    {zh
                      ? `${dismissed.length} 条建议不再提醒`
                      : `${dismissed.length} not shown again`}
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {dismissed.map((f, i) => (
                      <li key={i} className="flex flex-wrap items-baseline gap-x-2 break-words">
                        <span>{f.bucket}</span>
                        <span>{localizeFinding(lang, f).title}</span>
                        <button
                          type="button"
                          onClick={() => void dismiss(f, false)}
                          className="link"
                        >
                          {zh ? '恢复提醒' : 'Show again'}
                        </button>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>
      </div>
      <StatusBar>
        {subTab === 'audit' && audit && (
          <>
            <span data-testid="audit-at">
              {zh ? '检查于 ' : 'Checked '}
              {formatDateTime(audit.generatedAt)}
            </span>
            {audit.bucketsSampled > 0 && (
              <span data-testid="audit-sampled" className="truncate">
                {zh
                  ? `对象只看了每个桶最前面的一部分（${audit.bucketsSampled} 个桶没有看完）。`
                  : `Only the first objects were looked at in ${audit.bucketsSampled} ${audit.bucketsSampled === 1 ? 'bucket' : 'buckets'}.`}
              </span>
            )}
          </>
        )}
      </StatusBar>
    </div>
  )
}
