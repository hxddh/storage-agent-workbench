/** What a change or a plan will do, or did. Shared by the dialog, the list of changes and the chat. */
import { AlertTriangle, Check, CheckCircle2, CircleHelp, Copy, XCircle } from 'lucide-react'
import { useId, useState } from 'react'
import { copyToClipboard, serverText } from '../api'
import { formatBytes, formatCount, type Lang } from '../i18n'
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
    cls: 'text-amber-700 dark:text-amber-300',
  },
  applying: {
    zh: '执行中',
    en: 'Running',
    cls: 'text-[var(--accent-text)]',
  },
  applied: {
    zh: '已执行',
    en: 'Applied',
    cls: 'text-emerald-700 dark:text-emerald-300',
  },
  partial: {
    zh: '部分完成',
    en: 'Partly done',
    cls: 'text-amber-700 dark:text-amber-300',
  },
  conflict: {
    zh: '有冲突，未执行',
    en: 'Conflict',
    cls: 'text-rose-700 dark:text-rose-300',
  },
  failed: { zh: '失败', en: 'Failed', cls: 'text-rose-700 dark:text-rose-300' },
  rejected: { zh: '已拒绝', en: 'Rejected', cls: 'text-[var(--text-muted)]' },
  expired: { zh: '已过期', en: 'Expired', cls: 'text-[var(--text-muted)]' },
  interrupted: {
    zh: '中断，结果未知',
    en: 'Interrupted',
    cls: 'text-rose-700 dark:text-rose-300',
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
  closes_more: { zh: '会关闭更多公开内容', en: 'Closes more than the goal is about' },
  cost: { zh: '可能产生明显费用，或让读取变慢', en: 'May cost a lot or slow down reads' },
}

export const ACTOR = {
  human: { zh: '由你发起', en: 'by you' },
  agent: { zh: '由 Agent 提议', en: 'proposed by the Agent' },
  mcp: { zh: '由 MCP 客户端提议', en: 'proposed by an MCP client' },
}

/** The server writes the folder and the size into the title. */
function deleteTitle(title: string, n: number): string {
  const size = / \(([\d.]+ [KMGTP]?i?B)\)/.exec(title)?.[1]
  const folder = /Delete folder (.+?) with /.exec(title)?.[1]
  const what = `${formatCount(n)} 个对象${size ? `（${size}）` : ''}`
  return folder ? `删除目录 ${folder}，共 ${what}` : `删除 ${what}`
}
function moveTitle(c: ChangeView | PlanStep): string {
  const [, what, to] = /^(?:Undo: )?Move (.+?) from .+? to (.+)$/.exec(c.title) ?? []
  return `移动 ${what && !/^[\d,]+ object/.test(what) ? what : `${formatCount(c.itemsTotal ?? 0)} 个对象`} 到 ${to ?? ''}`
}

export function changeTitle(lang: Lang, c: ChangeView | PlanStep): string {
  if (lang !== 'zh') return c.title
  if (c.op.kind === 'goal') return serverText(c.title)
  const { op } = c
  const n = c.itemsTotal ?? 0
  const title = {
    config: `修改${SECTION_ZH[op.section ?? ''] ?? '桶配置'}`,
    delete: deleteTitle(c.title, n),
    undelete: `恢复 ${n} 个已删除对象`,
    abort_multiparts: `清理 ${n} 个未完成的分片上传`,
    copy: `拷贝 ${n} 个对象到 ${op.destConnectionId}/${op.destBucket}`,
    move: moveTitle(c),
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
    <span className={`shrink-0 text-[11px] ${s.cls}`}>{props.lang === 'zh' ? s.zh : s.en}</span>
  )
}

function DiffView(props: { diff: string }) {
  if (!props.diff.trim()) return null
  return (
    <pre
      data-testid="change-diff"
      className="max-h-64 overflow-auto rounded-md bg-[var(--bg-field)] px-3 py-2 font-code text-[11px] leading-relaxed"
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
      className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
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
          <pre className="mt-1 max-h-56 overflow-auto rounded-md bg-[var(--bg-field)] px-3 py-2 font-code text-[11px] leading-relaxed">
            {props.hcl}
          </pre>
        </details>
      )}
    </>
  )
}

const Notes = (props: { notes: string[] }) =>
  props.notes.map((note, i) => (
    <div key={i} className="break-words text-amber-800 dark:text-amber-300">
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

/** 1, 2, 3, 7 as "1-3, 7". */
function ranges(steps: number[]): string {
  const out: Array<[number, number]> = []
  for (const i of [...steps].sort((a, b) => a - b)) {
    const last = out.at(-1)
    if (last && i === last[1] + 1) last[1] = i
    else out.push([i, i])
  }
  return out.map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1}-${b + 1}`)).join(', ')
}

/** The same change with the same consequences in many buckets is read, and decided, once. */
function groupsOf(lang: Lang, steps: PlanStep[]): Array<{ title: string; steps: number[] }> {
  const groups = new Map<string, { title: string; steps: number[] }>()
  for (const [i, s] of steps.entries()) {
    const title = changeTitle(lang, s).replaceAll(` in ${s.bucket}`, '')
    const same = [title, s.diff, s.risks, s.permanent, s.impact?.publicNow]
    const id = s.op.kind === 'config' ? JSON.stringify(same) : String(i)
    const group = groups.get(id)
    if (group) group.steps.push(i)
    else groups.set(id, { title, steps: [i] })
  }
  return [...groups.values()]
}

const LARGEST = 5

/** How much of what is there goes soon, in all steps that are still part of the plan. */
function Removal(props: { lang: Lang; steps: PlanStep[] }) {
  const zh = props.lang === 'zh'
  const all = props.steps.flatMap((s) =>
    s.impact?.removes ? [{ bucket: s.bucket, ...s.impact.removes }] : [],
  )
  const uncounted = props.steps.filter((s) => s.impact?.uncounted).length
  const versions = props.steps.some((s) => s.impact?.oldVersions)
  if (all.length === 0 && uncounted === 0 && !versions) return null
  const counted = all.filter((r) => r.bound !== 'atMost')
  const totals = all.filter((r) => r.bound === 'atMost')
  const size = (list: typeof all) => {
    const objects = list.reduce((n, r) => n + r.objects, 0).toLocaleString()
    const bytes = formatBytes(list.reduce((n, r) => n + r.bytes, 0))
    return zh ? `${objects} 个对象（${bytes}）` : `${objects} objects (${bytes})`
  }
  const due = counted.filter((r) => r.objects > 0).sort((a, b) => b.bytes - a.bytes)
  const part = counted.some((r) => r.bound === 'atLeast')
  const least = part || uncounted > 0
  return (
    <div data-testid="plan-removal" className="space-y-1">
      {due.length > 0 ? (
        <div className="font-semibold">
          {zh
            ? `已经到期、很快会被删除：${least ? '至少 ' : ''}${size(due)}`
            : `Old enough already, so deleted soon: ${least ? 'at least ' : ''}${size(due)}`}
        </div>
      ) : (
        counted.length > 0 && (
          <div>
            {least
              ? zh
                ? '看过的对象里还没有到期的，但没有全部看完。'
                : 'None of the objects that were looked at is old enough to be deleted, but not all were looked at.'
              : zh
                ? '现在还没有到期的对象。'
                : 'No object is old enough to be deleted now.'}
          </div>
        )
      )}
      {due.length > 1 && (
        <div className="break-words">
          {zh ? '最多的桶：' : 'Most of it: '}
          {due
            .slice(0, LARGEST)
            .map((r) => `${r.bucket} ${formatBytes(r.bytes)}`)
            .join(zh ? '、' : ', ')}
        </div>
      )}
      {totals.length > 0 && (
        <div className="break-words">
          {zh
            ? `${totals.length} 个桶只知道上限：最多 ${size(totals)}，其中到期的会被删除。`
            : `In ${totals.length} bucket${totals.length === 1 ? '' : 's'} only an upper limit is known: ${size(totals)}. Those of them that are old enough are deleted.`}
        </div>
      )}
      {uncounted > 0 && (
        <div>
          {zh
            ? `${uncounted} 个桶没能算出会删除多少。`
            : `In ${uncounted} bucket${uncounted === 1 ? '' : 's'} it could not be counted how much is deleted.`}
        </div>
      )}
      {versions && (
        <div>
          {zh
            ? '旧版本也会被删除，这里没有计入。'
            : 'Old versions are deleted too. They are not counted here.'}
        </div>
      )}
    </div>
  )
}

/** The settings that decide who can read a bucket. */
const ACCESS = ['policy', 'acl', 'publicAccessBlock']

const ROWS_OPEN = 8

function PlanSteps(props: {
  lang: Lang
  change: ChangeView
  compact?: boolean
  dropped: number[]
  onDrop?: (next: number[]) => void
  /** Takes back only these steps. */
  onUndo?: (steps: number[]) => void
}) {
  const { change: c, lang, dropped } = props
  const zh = lang === 'zh'
  const steps = c.op.steps ?? []
  const waiting = c.status === 'pending'
  // An undo that edits goals belongs together.
  const onDrop = waiting && !c.op.goals ? props.onDrop : undefined
  const isOut = (i: number) => waiting && dropped.includes(i)
  const rank = (i: number) =>
    ({ dropped: 2, applied: 1, pending: 1, applying: 1 })[steps[i]!.status as string] ?? 0
  const inPlan = steps.flatMap((_, i) => (isOut(i) ? [] : [i]))
  const groups = groupsOf(lang, steps)
  const risky = groups.flatMap((g) => {
    const own = g.steps.filter((i) => waiting && steps[i]!.risks.length > 0 && !isOut(i))
    return own.length > 0 ? [{ ...g, steps: own }] : []
  })
  const riskyCount = risky.reduce((n, g) => n + g.steps.length, 0)
  /** What they do to the data, whatever exactly is written: one line for each. */
  const dangers = new Map<string, { title: string; codes: RiskCode[]; steps: number[] }>()
  for (const g of risky) {
    const codes = [...new Set(steps[g.steps[0]!]!.risks.map((r) => r.code))]
    const id = JSON.stringify([g.title, codes])
    const same = dangers.get(id)
    if (same) same.steps.push(...g.steps)
    else dangers.set(id, { title: g.title, codes, steps: [...g.steps] })
  }
  // Buckets, not steps: one bucket can need several. Afterwards they are no longer public.
  const closing = (waiting ? inPlan : []).map((i) => steps[i]!)
  const places = (list: PlanStep[]) =>
    new Set(list.map((s) => JSON.stringify([s.connectionId, s.bucket]))).size
  const open = places(closing.filter((s) => s.impact?.publicNow))
  const shut =
    places(closing.filter((s) => s.op.kind === 'config' && ACCESS.includes(s.op.section ?? ''))) -
    open
  const empty = steps.flatMap((s, i) => (s.impact?.noFolder ? [i] : []))
  const folders = [...new Set(empty.flatMap((i) => steps[i]!.impact!.noFolder!))]
  // The place is only news when it differs from step to step.
  const many = new Set(steps.map((s) => `${s.connectionId} / ${s.bucket}`)).size > 1
  const connections = new Set(steps.map((s) => s.connectionId)).size > 1
  const noFolderId = useId()
  const left = inPlan.map((i) => steps[i]!)
  const removal = left.some(
    (s) =>
      s.risks.length > 0 && (s.impact?.removes || s.impact?.uncounted || s.impact?.oldVersions),
  )

  const toggle = (which: number[]) => {
    const next = new Set(dropped)
    if (which.every(isOut)) {
      for (const i of which) for (const n of [i, ...(steps[i]!.needs ?? [])]) next.delete(n)
    } else {
      for (const i of which) next.add(i)
      // What removes the originals does not run without the copy.
      for (const [i, s] of steps.entries()) if (s.needs?.some((n) => next.has(n))) next.add(i)
    }
    onDrop?.([...next])
  }
  const box = (which: number[], label: string) =>
    onDrop && (
      <input
        type="checkbox"
        ref={(el) => {
          if (el) el.indeterminate = which.some(isOut) && !which.every(isOut)
        }}
        checked={!which.some(isOut)}
        aria-label={label}
        onChange={() => toggle(which)}
        className="mt-0.5 h-3.5 w-3.5 shrink-0"
      />
    )
  const badge = (s: PlanStep) => {
    const { [lang]: text, cls } = STEP[s.status]
    const shown = s.undoneBy
      ? zh
        ? '已撤销'
        : 'Undone'
      : c.op.independent && s.status === 'failed'
        ? STATUS.failed[lang]
        : c.op.independent && s.status === 'conflict'
          ? zh
            ? '有冲突，未执行'
            : 'Conflict'
          : text
    return (
      shown && (
        <span className={`shrink-0 text-[11px] ${s.undoneBy ? STATUS.rejected.cls : cls}`}>
          {shown}
        </span>
      )
    )
  }
  const undo = (i: number) => {
    const s = steps[i]!
    if (!props.onUndo || !c.undoable || s.status !== 'applied') return null
    if (s.undoneBy || s.permanent || s.op.kind !== 'config' || steps.length === 1) return null
    return (
      <button
        type="button"
        onClick={() => props.onUndo!([i])}
        aria-label={zh ? `撤销 ${s.bucket}` : `Undo ${s.bucket}`}
        className="shrink-0 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
      >
        {zh ? '撤销' : 'Undo'}
      </button>
    )
  }
  const facts = (s: PlanStep) => {
    const r = s.impact?.removes
    return [
      connections && s.connectionId,
      waiting && r && r.objects > 0 && r.bound !== 'atMost'
        ? zh
          ? `${r.bound === 'atLeast' ? '至少 ' : ''}${formatBytes(r.bytes)} 已到期`
          : `${r.bound === 'atLeast' ? 'at least ' : ''}${formatBytes(r.bytes)} due`
        : '',
      waiting && s.impact?.noFolder && (zh ? '没有这个目录' : 'no such folder'),
    ]
      .filter(Boolean)
      .join(' · ')
  }

  return (
    <>
      {((groups.length > 1 && risky.length > 0) || open > 0 || (waiting && removal)) && (
        <div data-testid="plan-risks" className="flex gap-2 text-rose-700 dark:text-rose-300">
          <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0 space-y-1">
            {open > 0 && (
              <div data-testid="plan-public" className="font-semibold">
                {zh
                  ? `${open} 个桶现在是公开的${shut > 0 ? `，另外 ${shut} 个只是没有防护` : ''}`
                  : `${open} bucket${open === 1 ? ' is' : 's are'} public now${shut > 0 ? `, ${shut} only lack protection` : ''}`}
              </div>
            )}
            {waiting && <Removal lang={lang} steps={left} />}
            {groups.length > 1 && risky.length > 0 && (
              <div className="font-semibold">
                {zh ? `${riskyCount} 步有高风险` : `High-risk steps: ${riskyCount}`}
              </div>
            )}
            {(groups.length > 1 ? [...dangers.values()] : []).map((d) => (
              <div key={d.steps[0]} className="break-words">
                {zh ? `第 ${ranges(d.steps)} 步` : `Step ${ranges(d.steps)}`} · {d.title}:{' '}
                {d.codes.map((code) => RISK[code]?.[lang] ?? code).join(zh ? '，' : ', ')}
              </div>
            ))}
          </div>
        </div>
      )}
      {waiting && empty.length > 0 && empty.length < steps.length && (
        <div data-testid="plan-no-folder" className="flex items-start gap-2">
          {onDrop && (
            <input
              id={noFolderId}
              type="checkbox"
              checked={empty.every(isOut)}
              onChange={() => toggle(empty)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
            />
          )}
          <label htmlFor={noFolderId} className="min-w-0 break-words">
            {zh
              ? `${empty.length} 个桶里没有 ${folders.join('、')}${onDrop ? '，这次不处理它们' : ''}`
              : `${empty.length} bucket${empty.length === 1 ? ' has' : 's have'} no ${folders.join(', ')}${onDrop ? '. Leave them out this time' : ''}`}
          </label>
        </div>
      )}
      <ol>
        {groups.map((g) => {
          const all = g.steps.map((i) => steps[i]!)
          const s = all[0]!
          const single = all.length === 1
          const out = g.steps.every(isOut)
          const danger = waiting && s.risks.length > 0
          // What is said about every bucket is said once. The rest belongs to its bucket.
          const notes = s.notes.filter((n) => all.every((o) => o.notes.includes(n)))
          const details = Boolean(s.diff.trim() || s.terraformHcl || notes.length)
          const done = all.filter((o) => o.status === 'applied').length
          const asked = all.filter((o) => o.status !== 'dropped').length
          const at = ranges(g.steps)
          // What did not work is never hidden behind what did.
          const order = waiting ? g.steps : [...g.steps].sort((a, b) => rank(a) - rank(b))
          return (
            <li
              key={g.steps[0]}
              data-testid="plan-step"
              className={`border-t py-2.5 first:border-t-0 ${out || (single && s.status === 'dropped') ? 'opacity-50' : ''}`}
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-start gap-2">
                {box(g.steps, zh ? `执行第 ${at} 步` : `Run step ${at}`)}
                <span
                  className="max-w-[40%] shrink-0 break-words font-mono-num"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {at}.
                </span>
                <div className="min-w-0 flex-1">
                  <div className="break-words font-semibold">
                    {g.title}
                    {!single && (zh ? ` · ${all.length} 个桶` : ` · ${all.length} buckets`)}
                    {s.impact?.publicNow && waiting && (
                      <span className="text-rose-600 dark:text-rose-400">
                        {zh ? ' · 现在公开' : ' · public now'}
                      </span>
                    )}
                  </div>
                  {single && many && (
                    <div
                      className="break-all font-mono-num text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {s.connectionId} / {s.bucket}
                    </div>
                  )}
                </div>
                {single ? (
                  <>
                    {undo(g.steps[0]!)}
                    {badge(s)}
                  </>
                ) : (
                  !waiting && (
                    <span className="shrink-0 font-mono-num" style={{ color: 'var(--text-muted)' }}>
                      {done}/{asked}
                    </span>
                  )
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
                  {single && s.receipt && <Outcome lang={lang} receipt={s.receipt} />}
                  {details && !props.compact && (
                    <details open={danger}>
                      <summary
                        className="cursor-pointer text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {single
                          ? zh
                            ? '改动内容'
                            : 'What changes'
                          : zh
                            ? '每个桶的改动内容'
                            : 'What changes in each bucket'}
                      </summary>
                      <div className="mt-1.5 space-y-2">
                        <Notes notes={notes} />
                        <Diff lang={lang} diff={s.diff} hcl={single ? s.terraformHcl : undefined} />
                      </div>
                    </details>
                  )}
                  {!single && (
                    <details
                      open={
                        all.length <= ROWS_OPEN ||
                        (c.status !== 'applying' && !waiting && done < asked)
                      }
                    >
                      <summary
                        className="cursor-pointer text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {zh ? `${all.length} 个桶` : `${all.length} buckets`}
                      </summary>
                      <ul data-testid="plan-buckets" className="mt-1 max-h-64 overflow-y-auto">
                        {order.map((i) => {
                          const o = steps[i]!
                          const own = o.notes.filter((n) => !notes.includes(n))
                          return (
                            <li
                              key={i}
                              className={`flex items-start gap-2 py-1 ${isOut(i) ? 'opacity-50' : ''}`}
                            >
                              {box([i], zh ? `处理 ${o.bucket}` : `Include ${o.bucket}`)}
                              <div className="min-w-0 flex-1">
                                <span className="break-all font-mono-num">{o.bucket}</span>
                                {facts(o) && (
                                  <span style={{ color: 'var(--text-muted)' }}> · {facts(o)}</span>
                                )}
                                {o.receipt && o.status !== 'applied' && (
                                  <Outcome lang={lang} receipt={o.receipt} />
                                )}
                                {waiting && !props.compact && own.length > 0 && (
                                  <details>
                                    <summary
                                      className="cursor-pointer text-[11px]"
                                      style={{ color: 'var(--text-muted)' }}
                                    >
                                      {zh ? '说明' : 'Notes'}
                                    </summary>
                                    {own.map((n) => (
                                      <div key={n} className="break-words">
                                        {serverText(n)}
                                      </div>
                                    ))}
                                  </details>
                                )}
                              </div>
                              {undo(i)}
                              {badge(o)}
                            </li>
                          )
                        })}
                      </ul>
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

/** How far a plan is. It can take minutes, and goes on when the window is closed. */
function Progress(props: { lang: Lang; change: ChangeView }) {
  const run = (props.change.op.steps ?? []).filter((s) => s.status !== 'dropped')
  const ended = run.filter((s) => s.status !== 'pending' && s.status !== 'applying').length
  const failed = run.filter((s) => ['failed', 'conflict', 'partial'].includes(s.status)).length
  const zh = props.lang === 'zh'
  return (
    <div data-testid="plan-progress" className="space-y-1.5">
      <div className="font-semibold">
        {zh ? `已处理 ${ended}/${run.length}` : `${ended} of ${run.length} done`}
        {failed > 0 && (zh ? `，${failed} 个没有成功` : `, ${failed} did not work`)}
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-[var(--bg-field)]">
        <div
          className="h-full rounded-full bg-[var(--accent)] transition-[width]"
          style={{ width: `${run.length > 0 ? (ended / run.length) * 100 : 0}%` }}
        />
      </div>
      <div style={{ color: 'var(--text-muted)' }}>
        {zh
          ? '可以关闭这个窗口，执行会继续，完成后会通知你。'
          : 'You can close this window. It goes on, and you are told when it ends.'}
      </div>
    </div>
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

/** More buckets than this are counted instead. */
const NAMED = 10

function Checks(props: { lang: Lang; change: ChangeView }) {
  const checks = props.change.receipt?.checks
  if (!checks?.length) return null
  const zh = props.lang === 'zh'
  const many = new Set(checks.map((c) => `${c.connectionId}/${c.bucket}`)).size > 1
  // What is true of many buckets is said once. What is not solved comes first.
  const same = new Map<string, typeof checks>()
  for (const c of checks) {
    const id = JSON.stringify([c.result, c.code, c.message])
    same.set(id, [...(same.get(id) ?? []), c])
  }
  const groups = [...same.values()].sort(
    (a, b) => Number(a[0]!.result === 'solved') - Number(b[0]!.result === 'solved'),
  )
  return (
    <div data-testid="goal-checks" className="space-y-1.5">
      <div className="font-semibold">{zh ? '执行后重新检查' : 'Checked again afterwards'}</div>
      {groups.map((group, i) => {
        const c = group[0]!
        const { Icon, cls, text } = CHECK[c.result]
        const names = group.map((g) => g.bucket)
        const more = names.length - NAMED
        return (
          <div key={i} className="flex items-start gap-1.5">
            <Icon className={`mt-px h-3.5 w-3.5 shrink-0 ${cls}`} />
            <div className="min-w-0 break-words">
              <b>{text[props.lang]}</b>
              {names.length > 1 && (zh ? ` · ${names.length} 个桶` : ` · ${names.length} buckets`)}{' '}
              ·{' '}
              {c.result !== 'open' &&
                !c.code.startsWith('goal_') &&
                `${FINDING[c.code]?.[props.lang] ?? c.code}: `}
              {serverText(c.message)}
              {many && (names.length <= NAMED || c.result !== 'solved') && (
                <span className="break-all font-mono-num opacity-70">
                  {' '}
                  ({names.slice(0, NAMED).join(', ')}
                  {more > 0 && (zh ? `，另外 ${more} 个` : ` and ${more} more`)})
                </span>
              )}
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
          {s.expected && (
            <div data-testid="change-effect" className="font-sans">
              {zh ? '预计删除' : 'To be deleted'}
              {s.expected.bound === 'atMost'
                ? zh
                  ? '最多 '
                  : ' at most '
                : s.expected.bound === 'atLeast'
                  ? zh
                    ? '至少 '
                    : ' at least '
                  : ' '}
              {formatBytes(s.expected.bytes)}
              {s.result === 'seen' && (zh ? '，容量已经降下来。' : '. The size has fallen.')}
              {s.result === 'waiting' &&
                (zh
                  ? '，还没到能看出效果的时候，一般要几天。'
                  : '. It is too early to see it. This takes some days.')}
              {s.result === 'unseen' &&
                (zh ? '，容量没有相应下降。' : '. The size did not fall accordingly.')}
            </div>
          )}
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
  if (c.op.kind !== 'plan') {
    const n = formatCount(c.itemsTotal ?? 0)
    const s = c.itemsTotal === 1 ? '' : 's'
    // The button says what happens, so that it can be understood without the text above it.
    if (c.op.kind === 'delete') return zh ? `删除 ${n} 个对象` : `Delete ${n} object${s}`
    if (c.op.kind === 'move') return zh ? `移动 ${n} 个对象` : `Move ${n} object${s}`
    if (c.op.kind === 'copy') return zh ? `拷贝 ${n} 个对象` : `Copy ${n} object${s}`
    if (c.op.kind === 'put') return zh ? '覆盖' : 'Overwrite'
    return zh ? '执行' : 'Apply'
  }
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
  onUndo?: (steps: number[]) => void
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
    <div className="space-y-3">
      <Purpose lang={lang} change={c} />
      {plan && c.status === 'applying' && <Progress lang={lang} change={c} />}
      {c.status === 'pending' &&
        // The steps of a plan have their own. What it does to the goals is about all of them.
        (plan ? c.risks.filter((r) => r.code === 'goal' && c.op.goals) : c.risks).map((risk, i) => (
          <div
            key={i}
            data-testid={`risk-${risk.code}`}
            className="flex gap-2 text-rose-700 dark:text-rose-300"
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
        <div data-testid="change-receipt" className="space-y-1.5">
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
        <div className="field flex items-center gap-2">
          <input
            readOnly
            value={r.shareUrl}
            aria-label={zh ? '分享链接' : 'Share link'}
            className="min-w-0 flex-1 truncate bg-transparent font-code text-[11px] outline-none"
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
            onUndo={props.onUndo}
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
