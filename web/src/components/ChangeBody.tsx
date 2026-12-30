/** What a change or a plan will do, or did. Shared by the dialog, the list of changes and the chat. */
import { AlertTriangle, Check, CheckCircle2, CircleHelp, Copy, XCircle } from 'lucide-react'
import { useState } from 'react'
import { copyToClipboard, serverText } from '../api'
import { formatBytes, type Lang } from '../i18n'
import type { ChangeStatus, ChangeView, PlanStep, RiskCode } from '../types'

const SECTION_ZH: Record<string, string> = {
  acl: '桶 ACL',
  policy: '桶策略',
  cors: 'CORS 规则',
  lifecycle: '生命周期规则',
  publicAccessBlock: '公共访问阻止',
  encryption: '默认加密',
  referer: '防盗链',
}

const STATUS: Record<ChangeStatus, { zh: string; en: string; cls: string }> = {
  pending: {
    zh: '待确认',
    en: 'Waiting',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  applying: {
    zh: '执行中',
    en: 'Running',
    cls: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
  },
  applied: {
    zh: '已执行',
    en: 'Applied',
    cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  partial: {
    zh: '部分完成',
    en: 'Partly done',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  conflict: {
    zh: '有冲突，未执行',
    en: 'Conflict',
    cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  },
  failed: { zh: '失败', en: 'Failed', cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
  rejected: { zh: '已拒绝', en: 'Rejected', cls: 'bg-slate-500/12' },
  expired: { zh: '已过期', en: 'Expired', cls: 'bg-slate-500/12' },
  interrupted: {
    zh: '中断，结果未知',
    en: 'Interrupted',
    cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  },
}

export const RISK: Record<RiskCode, { zh: string; en: string }> = {
  data_loss: { zh: '会删除数据', en: 'Removes data' },
  public_access: { zh: '会放宽访问权限', en: 'Widens access' },
  lockout: { zh: '可能让你失去管理权限', en: 'May lock you out' },
  overwrite: {
    zh: '会覆盖现有对象，且没有旧版本可恢复',
    en: 'Overwrites objects with no old version',
  },
  goal: { zh: '会改变你定下的目标', en: 'Changes a goal you set' },
  cost: { zh: '可能产生明显费用，或让读取变慢', en: 'May cost a lot or slow down reads' },
}

export const ACTOR = {
  human: { zh: '由你发起', en: 'by you' },
  agent: { zh: '由 Agent 提议', en: 'proposed by the Agent' },
  mcp: { zh: '由 MCP 客户端提议', en: 'proposed by an MCP client' },
}

export function changeTitle(lang: Lang, c: ChangeView | PlanStep): string {
  if (lang !== 'zh') return c.title
  if (c.op.kind === 'goal') return serverText(c.title)
  const { op } = c
  const n = c.itemsTotal ?? 0
  const title = {
    config: `修改${SECTION_ZH[op.section ?? ''] ?? '桶配置'}`,
    delete: `删除 ${n} 个对象`,
    undelete: `恢复 ${n} 个已删除对象`,
    abort_multiparts: `清理 ${n} 个未完成的分片上传`,
    copy: `拷贝 ${n} 个对象到 ${op.destConnectionId}/${op.destBucket}`,
    storage_class: `将 ${n} 个对象改为 ${op.storageClass}`,
    tags: `修改标签：${op.key}`,
    folder: `新建目录 ${op.prefix}`,
    create_bucket: '新建存储桶',
    share: `生成分享链接：${op.key}`,
    put: `上传 ${op.key}`,
    plan: serverText(c.title),
    goal: serverText(c.title),
  }[op.kind]
  return c.title.startsWith('Undo: ') && op.kind !== 'plan' ? `撤销：${title}` : title
}

/** Where it writes. A goal is about many places and writes to none. */
export const placeText = (c: ChangeView) =>
  c.op.kind === 'goal' ? '' : `${c.connectionId} / ${c.bucket}`

export function ChangeBadge(props: { lang: Lang; status: ChangeStatus }) {
  const s = STATUS[props.status]
  return (
    <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${s.cls}`}>
      {props.lang === 'zh' ? s.zh : s.en}
    </span>
  )
}

function DiffView(props: { diff: string }) {
  if (!props.diff.trim()) return null
  return (
    <pre
      data-testid="change-diff"
      className="max-h-64 overflow-auto rounded-xl border p-3.5 font-mono-num text-[11.5px] leading-relaxed"
      style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
    >
      {props.diff.split('\n').map((line, i) => (
        <div
          key={i}
          className={
            line.startsWith('+')
              ? 'text-emerald-700 dark:text-emerald-400'
              : line.startsWith('-')
                ? 'text-rose-600 dark:text-rose-400'
                : 'opacity-75'
          }
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  )
}

function CopyButton(props: { lang: Lang; text: string; label: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      onClick={() =>
        void copyToClipboard(props.text).then((ok) => {
          setDone(ok)
          if (ok) setTimeout(() => setDone(false), 1500)
        })
      }
      className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
    >
      {done ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {done ? (props.lang === 'zh' ? '已复制' : 'Copied') : props.label}
    </button>
  )
}
function Diff(props: { lang: Lang; diff: string; hcl?: string }) {
  const zh = props.lang === 'zh'
  return (
    <>
      <DiffView diff={props.diff} />
      {props.hcl && (
        <details>
          <summary className="cursor-pointer font-medium" style={{ color: 'var(--text-muted)' }}>
            Terraform
          </summary>
          <div className="mt-2 flex justify-end">
            <CopyButton lang={props.lang} text={props.hcl} label={zh ? '复制 HCL' : 'Copy HCL'} />
          </div>
          <pre
            className="mt-1 max-h-56 overflow-auto rounded-xl border p-3.5 font-mono-num text-[11.5px] leading-relaxed"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
          >
            {props.hcl}
          </pre>
        </details>
      )}
    </>
  )
}

const Notes = (props: { notes: string[] }) =>
  props.notes.map((note, i) => (
    <div
      key={i}
      className="rounded-xl border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-amber-800 dark:text-amber-300"
    >
      {serverText(note)}
    </div>
  ))

/** What the write itself reported: errors, warnings and objects that were left out. */
function Outcome(props: { lang: Lang; receipt: NonNullable<ChangeView['receipt']> }) {
  const { receipt: r } = props
  const zh = props.lang === 'zh'
  return (
    <>
      {r.verified === 'mismatch' && (
        <div className="text-amber-700 dark:text-amber-300">
          {zh
            ? '已写入，但回读的内容和预期不一致，请检查。'
            : 'Written, but a fresh read shows something different. Please check.'}
        </div>
      )}
      {r.verified === 'unreadable' && (
        <div className="text-amber-700 dark:text-amber-300">
          {zh ? '已写入，但没能回读确认。' : 'Written, but it could not be read back to confirm.'}
        </div>
      )}
      {r.error && <div className="break-words">{serverText(r.error)}</div>}
      {r.warnings?.map((w, i) => (
        <div key={i} className="break-words text-amber-700 dark:text-amber-300">
          {serverText(w)}
        </div>
      ))}
      {r.problems.length > 0 && (
        <ul className="max-h-40 space-y-1 overflow-y-auto">
          {r.problems.map((p, i) => (
            <li key={i} className="break-all">
              <span className="font-mono-num">{p.key}</span>:{' '}
              {p.reason === 'conflict' ? (zh ? '对象已被改动，' : 'changed since, ') : ''}
              {serverText(p.message)}
            </li>
          ))}
          {r.problemsTotal > r.problems.length && (
            <li>… {zh ? `共 ${r.problemsTotal} 个问题` : `${r.problemsTotal} in total`}</li>
          )}
        </ul>
      )}
    </>
  )
}

/** Why it was proposed. An agent can be wrong, so its words are never shown as facts. */
function Purpose(props: { lang: Lang; change: ChangeView }) {
  const { goal, reason, actor, op } = props.change
  // A plan has its goal as the title.
  const shownGoal = op.kind === 'plan' ? undefined : goal
  if (!shownGoal && !reason) return null
  const zh = props.lang === 'zh'
  return (
    <div data-testid="change-purpose" className="leading-relaxed">
      {shownGoal && <div className="font-semibold">{serverText(shownGoal)}</div>}
      {reason && <div className="whitespace-pre-wrap break-words">{reason}</div>}
      {actor !== 'human' && (
        <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {actor === 'agent'
            ? zh
              ? '目标和理由是 Agent 的说法，未经核实'
              : 'Goal and reason are the words of the Agent, not checked'
            : zh
              ? '目标和理由是 MCP 客户端的说法，未经核实'
              : 'Goal and reason are the words of the MCP client, not checked'}
        </div>
      )}
    </div>
  )
}

const STEP: Record<PlanStep['status'], { zh: string; en: string; cls: string }> = {
  pending: { zh: '', en: '', cls: '' },
  applying: { zh: '执行中', en: 'Running', cls: STATUS.applying.cls },
  applied: { zh: '已完成', en: 'Done', cls: STATUS.applied.cls },
  partial: { zh: '部分完成后停止', en: 'Stopped part way', cls: STATUS.partial.cls },
  conflict: { zh: '有冲突，已停止', en: 'Stopped: conflict', cls: STATUS.conflict.cls },
  failed: { zh: '失败，已停止', en: 'Stopped: failed', cls: STATUS.failed.cls },
  dropped: { zh: '已去掉', en: 'Taken out', cls: STATUS.rejected.cls },
  skipped: { zh: '没有执行', en: 'Not run', cls: STATUS.rejected.cls },
}

const CHECK = {
  solved: {
    text: { zh: '已解决', en: 'Solved' },
    Icon: CheckCircle2,
    cls: 'text-emerald-600 dark:text-emerald-400',
  },
  open: {
    text: { zh: '仍存在', en: 'Still open' },
    Icon: XCircle,
    cls: 'text-rose-600 dark:text-rose-400',
  },
  unknown: {
    text: { zh: '无法检查', en: 'Could not check' },
    Icon: CircleHelp,
    cls: 'text-amber-600 dark:text-amber-400',
  },
}

function PlanSteps(props: {
  lang: Lang
  change: ChangeView
  compact?: boolean
  dropped: number[]
  onDrop?: (next: number[]) => void
}) {
  const { change: c, lang, dropped, onDrop } = props
  const zh = lang === 'zh'
  const steps = c.op.steps ?? []
  const waiting = c.status === 'pending'
  const risky = steps.flatMap((s, i) =>
    waiting && s.risks.length > 0 && !dropped.includes(i) ? [i] : [],
  )
  // The place is only news when it differs from step to step.
  const places = new Set(steps.map((s) => `${s.connectionId} / ${s.bucket}`))
  return (
    <>
      {risky.length > 0 && (
        <div
          data-testid="plan-risks"
          className="flex gap-2 rounded-xl border border-rose-500/30 bg-rose-500/8 px-3 py-2.5 text-rose-700 dark:text-rose-300"
        >
          <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold">
              {zh ? `${risky.length} 步有高风险` : `High-risk steps: ${risky.length}`}
            </div>
            {risky.map((i) => (
              <div key={i} className="break-words">
                {zh ? `第 ${i + 1} 步` : `Step ${i + 1}`} · {changeTitle(lang, steps[i]!)}:{' '}
                {[...new Set(steps[i]!.risks.map((r) => RISK[r.code]?.[lang] ?? r.code))].join(
                  zh ? '，' : ', ',
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      <ol className="space-y-1.5">
        {steps.map((s, i) => {
          const out = waiting && dropped.includes(i)
          const danger = waiting && s.risks.length > 0
          const details = Boolean(s.diff.trim() || s.terraformHcl || s.notes.length)
          return (
            <li
              key={i}
              data-testid="plan-step"
              className={`rounded-xl border px-3 py-2.5 ${out || s.status === 'dropped' ? 'opacity-50' : ''} ${
                danger && !out ? 'border-rose-500/40' : ''
              }`}
              style={danger && !out ? undefined : { borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-start gap-2">
                {waiting && onDrop && (
                  <input
                    type="checkbox"
                    checked={!out}
                    aria-label={zh ? `执行第 ${i + 1} 步` : `Run step ${i + 1}`}
                    onChange={() => onDrop(out ? dropped.filter((d) => d !== i) : [...dropped, i])}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  />
                )}
                <span className="shrink-0 font-mono-num" style={{ color: 'var(--text-muted)' }}>
                  {i + 1}.
                </span>
                <div className="min-w-0 flex-1">
                  <div className="break-words font-semibold">{changeTitle(lang, s)}</div>
                  {places.size > 1 && (
                    <div
                      className="break-all font-mono-num text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {s.connectionId} / {s.bucket}
                    </div>
                  )}
                </div>
                {STEP[s.status][lang] && (
                  <span
                    className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${STEP[s.status].cls}`}
                  >
                    {STEP[s.status][lang]}
                  </span>
                )}
              </div>
              {!out && (
                <div className="mt-1 space-y-1.5 pl-5">
                  {waiting &&
                    s.risks.map((r, n) => (
                      <div
                        key={n}
                        data-testid={`risk-${r.code}`}
                        className="break-words text-rose-700 dark:text-rose-300"
                      >
                        {serverText(r.message)}
                      </div>
                    ))}
                  {waiting && s.permanent && (
                    <div
                      data-testid="step-permanent"
                      className="break-words text-amber-700 dark:text-amber-300"
                    >
                      <b>{zh ? '不能撤销' : 'Cannot be undone'}</b>: {serverText(s.permanent)}
                    </div>
                  )}
                  {s.receipt && <Outcome lang={lang} receipt={s.receipt} />}
                  {details && !props.compact && (
                    <details open={danger}>
                      <summary
                        className="cursor-pointer text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {zh ? '改动内容' : 'What changes'}
                      </summary>
                      <div className="mt-1.5 space-y-2">
                        <Notes notes={s.notes} />
                        <Diff lang={lang} diff={s.diff} hcl={s.terraformHcl} />
                      </div>
                    </details>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </>
  )
}

/** What the findings with a fix are about. An open one says so itself. */
const FINDING: Record<string, { zh: string; en: string }> = {
  BPA_MISSING: { zh: '公共访问阻止', en: 'Block public access' },
  BPA_INCOMPLETE: { zh: '公共访问阻止', en: 'Block public access' },
  PUBLIC_BUCKET_POLICY: { zh: '公开的桶策略', en: 'Public bucket policy' },
  NO_DEFAULT_ENCRYPTION: { zh: '默认加密', en: 'Default encryption' },
  INCOMPLETE_MULTIPARTS: { zh: '未完成的分片上传', en: 'Unfinished uploads' },
  NO_ABORT_MPU_RULE: { zh: '清理分片的规则', en: 'Rule that cleans up uploads' },
  VERSIONING_NO_EXPIRE: { zh: '旧版本的过期规则', en: 'Rule that expires old versions' },
}

function Checks(props: { lang: Lang; change: ChangeView }) {
  const checks = props.change.receipt?.checks
  if (!checks?.length) return null
  const zh = props.lang === 'zh'
  const many = new Set(checks.map((c) => `${c.connectionId}/${c.bucket}`)).size > 1
  return (
    <div data-testid="goal-checks" className="space-y-1.5">
      <div className="font-semibold">{zh ? '执行后重新检查' : 'Checked again afterwards'}</div>
      {checks.map((c, i) => {
        const { Icon, cls, text } = CHECK[c.result]
        return (
          <div key={i} className="flex items-start gap-1.5">
            <Icon className={`mt-px h-3.5 w-3.5 shrink-0 ${cls}`} />
            <div className="min-w-0 break-words">
              <b>{text[props.lang]}</b> ·{' '}
              {c.result !== 'open' &&
                !c.code.startsWith('goal_') &&
                `${FINDING[c.code]?.[props.lang] ?? c.code}: `}
              {serverText(c.message)}
              {many && <span className="font-mono-num opacity-70"> ({c.bucket})</span>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Facts only: other things can have changed the size too. */
function Sizes(props: { lang: Lang; change: ChangeView }) {
  const sizes = props.change.sizes
  if (!sizes?.length) return null
  const zh = props.lang === 'zh'
  return (
    <div data-testid="change-sizes" className="space-y-1">
      <div className="font-semibold">{zh ? '容量' : 'Size'}</div>
      {sizes.map((s) => (
        <div key={`${s.connection}/${s.bucket}`} className="break-words font-mono-num">
          {s.bucket}: {formatBytes(s.before.bytes)} ({s.before.date.slice(0, 10)}) →{' '}
          {formatBytes(s.now.bytes)} ({s.now.date.slice(0, 10)})
        </div>
      ))}
      <div style={{ color: 'var(--text-muted)' }}>
        {zh
          ? '这是执行前后的两次统计，变化也可能有别的原因。'
          : 'Two measurements, before and after. Other things can have changed the size too.'}
      </div>
    </div>
  )
}

function stepCount(lang: Lang, c: ChangeView): string {
  const run = (c.op.steps ?? []).filter((s) => s.status !== 'dropped')
  const done = run.filter((s) => s.status === 'applied').length
  return lang === 'zh'
    ? ` · ${done}/${run.length} 步完成`
    : ` · ${done} of ${run.length} steps done`
}

/** The one button that says yes: for a plan it names how many steps will run. */
export function applyLabel(lang: Lang, c: ChangeView, dropped: number[]): string {
  const zh = lang === 'zh'
  if (c.op.kind !== 'plan') return zh ? '确认执行' : 'Apply'
  const n = (c.op.steps?.length ?? 0) - dropped.length
  return zh ? `执行 ${n} 步` : `Run ${n} step${n === 1 ? '' : 's'}`
}

export function ChangeBody(props: {
  lang: Lang
  change: ChangeView
  compact?: boolean
  /** 0-based steps of a plan that the person took out. */
  dropped?: number[]
  onDrop?: (next: number[]) => void
}) {
  const { change: c, lang } = props
  const zh = lang === 'zh'
  const r = c.receipt
  const bad = ['partial', 'conflict', 'failed', 'interrupted'].includes(c.status)
  const plan = c.op.kind === 'plan'
  // The lines of a goal are sentences.
  const diff =
    c.op.kind === 'goal'
      ? c.diff
          .split('\n')
          .map((l) => l.slice(0, 2) + serverText(l.slice(2)))
          .join('\n')
      : c.diff
  return (
    <div className="space-y-3 text-xs">
      <Purpose lang={lang} change={c} />
      {c.status === 'pending' &&
        !plan &&
        c.risks.map((risk, i) => (
          <div
            key={i}
            data-testid={`risk-${risk.code}`}
            className="flex gap-2 rounded-xl border border-rose-500/30 bg-rose-500/8 px-3 py-2.5 text-rose-700 dark:text-rose-300"
          >
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 break-words">
              <div className="font-semibold">{RISK[risk.code]?.[lang] ?? risk.code}</div>
              <div className="mt-0.5 opacity-90">{serverText(risk.message)}</div>
            </div>
          </div>
        ))}
      <Notes notes={c.notes} />
      {c.status === 'interrupted' && (
        <div className="text-rose-700 dark:text-rose-300">
          {zh
            ? '程序在执行途中退出了，可能已经写入一部分。请先检查实际状态，再决定是否重做。'
            : 'The app stopped while this was running, so some of it may be written. Check before retrying.'}
        </div>
      )}
      {r && c.status !== 'pending' && (
        <div
          data-testid="change-receipt"
          className={`space-y-1.5 rounded-xl border px-3 py-2.5 ${
            bad ? 'border-rose-500/30 bg-rose-500/8' : 'border-emerald-500/30 bg-emerald-500/8'
          }`}
        >
          <div className="flex items-center gap-1.5 font-semibold">
            {bad ? (
              <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            )}
            {STATUS[c.status][lang]}
            {plan ? stepCount(lang, c) : r.itemsTotal > 1 && ` · ${r.itemsDone}/${r.itemsTotal}`}
            {r.verified === 'verified' && (zh ? ' · 已回读核对' : ' · read back and confirmed')}
          </div>
          <Outcome lang={lang} receipt={r} />
        </div>
      )}
      {!plan && <Checks lang={lang} change={c} />}
      <Sizes lang={lang} change={c} />
      {r?.shareUrl && (
        <div
          className="flex items-center gap-2 rounded-xl border px-3 py-2"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <input
            readOnly
            value={r.shareUrl}
            aria-label={zh ? '分享链接' : 'Share link'}
            className="min-w-0 flex-1 truncate bg-transparent font-mono-num text-[11px] outline-none"
          />
          <CopyButton lang={lang} text={r.shareUrl} label={zh ? '复制' : 'Copy'} />
        </div>
      )}
      {plan ? (
        <>
          <PlanSteps
            lang={lang}
            change={c}
            compact={props.compact}
            dropped={props.dropped ?? []}
            onDrop={props.onDrop}
          />
          <Checks lang={lang} change={c} />
        </>
      ) : props.compact ? (
        <DiffView diff={diff.split('\n').slice(0, 14).join('\n')} />
      ) : (
        <Diff lang={lang} diff={diff} hcl={c.terraformHcl} />
      )}
    </div>
  )
}
