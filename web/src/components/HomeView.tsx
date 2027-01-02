/** The first page: which buckets meet the goals, and how much every bucket holds and grows. */
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Database,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import {
  acceptNews,
  dismissUnmanaged,
  fetchOverview,
  findUnmanaged,
  messageOf,
  refreshOverview,
  serverText,
} from '../api'
import { CHANGE_EVENT, type ChangeEventDetail, MAX_FIX, useChanges } from '../changes'
import { formatBytes, formatCount, formatTimeAgo, type Lang } from '../i18n'
import type {
  AmbientConnection,
  BucketRow,
  ConnectionSummary,
  GoalBucket,
  GoalInput,
  GoalReport,
  GoalStatus,
  Overview,
} from '../types'
import { GoalDialog } from './GoalDialog'
import { useShown } from './Kept'
import { NewsSection } from './NewsSection'
import { StatusBar, Toolbar, useShell } from './Shell'
import { UnmanagedSection } from './UnmanagedSection'

/** A short read is over before the first look. A long one is not asked about all the time. */
const POLL_MS = [150, 300, 600, 1000, 1500]
const RETRY_MS = 4000
const ROWS = 100

export const GOAL_STATUS: Record<GoalStatus, { zh: string; en: string; cls: string }> = {
  unmet: { zh: '不符合', en: 'not met', cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
  unknown: { zh: '未知', en: 'unknown', cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  met: { zh: '符合', en: 'met', cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  exempt: { zh: '例外', en: 'exception', cls: 'bg-slate-500/12' },
}
const ORDER: GoalStatus[] = ['unmet', 'unknown', 'met', 'exempt']
const keyOf = (b: { connection: string; bucket: string }) => `${b.connection}\0${b.bucket}`

const muted = { color: 'var(--text-muted)' }
const edge = { borderColor: 'var(--border-subtle)' }
const ghost = 'btn'

/** The stored state at once, then every bucket as it is read. */
function useOverview(connections: string, onError: (msg: string) => void) {
  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const live = useRef({
    gone: false,
    timer: 0,
    again: false,
    busy: false,
    looks: 0,
    hidden: false,
    soon: 0,
    last: 0,
    onError,
  })
  live.current.onError = onError

  const load = useCallback(async (how: 'old' | 'all' | 'watch' = 'old') => {
    const me = live.current
    window.clearTimeout(me.timer)
    me.busy = true
    if (how !== 'watch') me.looks = 0
    try {
      const next = await (how === 'watch' ? fetchOverview() : refreshOverview(how === 'all'))
      if (me.gone) return
      setData(next)
      setError('')
      if (next.progress.running || next.unmanaged.running) {
        if (!me.hidden) {
          me.timer = window.setTimeout(
            () => void load('watch'),
            POLL_MS[Math.min(me.looks++, POLL_MS.length - 1)],
          )
        }
      } else if (me.again) {
        me.again = false
        if (!me.hidden) me.timer = window.setTimeout(() => void load(), 0)
      }
    } catch (err) {
      if (me.gone) return
      setError(messageOf(err))
      if (how === 'all') me.onError(messageOf(err))
      if (!me.hidden) me.timer = window.setTimeout(() => void load('watch'), RETRY_MS)
    } finally {
      me.busy = false
    }
  }, [])

  useEffect(() => {
    const me = live.current
    me.gone = false
    void load()
    const onChange = (ev: Event) => {
      const { status } = (ev as CustomEvent<ChangeEventDetail>).detail
      if (status === 'pending' || status === 'rejected' || status === 'applying') return
      // A run that has started may have read the bucket before this change.
      me.again = true
      if (me.busy || me.hidden || me.soon) return
      me.soon = window.setTimeout(
        () => {
          me.soon = 0
          me.last = Date.now()
          if (!me.busy && !me.hidden) void load()
        },
        Math.max(0, me.last + 1000 - Date.now()),
      )
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => {
      me.gone = true
      window.clearTimeout(me.timer)
      window.clearTimeout(me.soon)
      window.removeEventListener(CHANGE_EVENT, onChange)
    }
  }, [load])

  // What is stored is on screen at once. Only buckets that were not read for a while are read again.
  const shown = useShown()
  const wasShown = useRef(shown)
  live.current.hidden = !shown
  useEffect(() => {
    if (!shown) {
      window.clearTimeout(live.current.timer)
      window.clearTimeout(live.current.soon)
      live.current.soon = 0
    } else if (!wasShown.current && !live.current.busy) {
      void load()
    }
    wasShown.current = shown
  }, [shown, load])

  // A run that has started does not know a connection that was added since.
  const before = useRef(connections)
  useEffect(() => {
    if (before.current === connections) return
    before.current = connections
    live.current.again = true
    if (!live.current.busy) void load()
  }, [connections, load])
  /** Something that answers with the new state, and may go on in the background. */
  const act = useCallback(
    async (work: () => Promise<Overview>) => {
      try {
        const next = await work()
        if (live.current.gone) return
        setData(next)
        if (!live.current.busy) void load('watch')
      } catch (err) {
        live.current.onError(messageOf(err))
      }
    },
    [load],
  )
  return { data, error, load, act }
}

function BucketLine(props: {
  lang: Lang
  b: GoalBucket
  many: boolean
  onOpen: () => void
  children?: ReactNode
}) {
  const { b, lang } = props
  const why = b.status === 'exempt' ? (b.reason ? [b.reason] : []) : b.why.map(serverText)
  const notes = b.status === 'met' ? b.notes.map(serverText) : []
  return (
    <li
      data-testid="goal-bucket"
      className="flex flex-wrap items-start gap-x-3 gap-y-1.5 border-t py-2 text-xs sm:flex-nowrap"
      style={edge}
    >
      <span
        className={`mt-px shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${GOAL_STATUS[b.status].cls}`}
      >
        {GOAL_STATUS[b.status][lang]}
      </span>
      <div className="min-w-0 flex-1 basis-48">
        <button
          type="button"
          onClick={props.onOpen}
          className="break-all text-left font-mono-num font-medium hover:underline"
        >
          {b.bucket}
        </button>
        {props.many && b.connection && <span style={muted}> · {b.connection}</span>}
        {b.publicNow && (
          <span className="font-medium text-rose-600 dark:text-rose-400">
            {lang === 'zh' ? ' · 现在公开' : ' · public now'}
          </span>
        )}
        {[...why, ...notes].map((text, i) => (
          <div key={i} className="break-words" style={muted}>
            {text}
          </div>
        ))}
      </div>
      {props.children}
    </li>
  )
}

function GoalCard(props: {
  lang: Lang
  goal: GoalReport
  /** Its button is the main one of the page. */
  main: boolean
  many: boolean
  checking: boolean
  /** Connections it is about whose buckets could not be listed. */
  unread: number
  canAsk: boolean
  onOpenBucket: (conn: string, bucket: string) => void
  onEdit: () => void
  onExcept: (b: GoalBucket) => void
  onFindUnmanaged: (buckets: GoalBucket[]) => void
  onAskCopilot: (prompt: string) => void
}) {
  const { goal: g, lang } = props
  const zh = lang === 'zh'
  const changes = useChanges()
  const [open, setOpen] = useState(false)
  const [all, setAll] = useState(false)
  const [busy, setBusy] = useState(false)
  const unmet = g.buckets.filter((b) => b.status === 'unmet')
  const publicNow = unmet.filter((b) => b.publicNow).length
  const shown = all ? g.buckets : g.buckets.filter((b) => b.status !== 'met').slice(0, ROWS)
  const sentence = serverText(g.text)
  // No setting limits the size of a bucket, so this one needs a decision about the data.
  const fixable = g.input.kind !== 'capacity'

  const fix = async (buckets: GoalBucket[]) => {
    if (busy) return
    setBusy(true)
    try {
      await changes.meetGoal(
        g.id,
        buckets.map((b) => ({ conn: b.connection, bucket: b.bucket })),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="goal" className="surface-card py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 basis-64 items-start gap-1.5 text-left"
        >
          {open ? (
            <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" />
          ) : (
            <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" />
          )}
          <span className="min-w-0 break-words">{sentence}</span>
        </button>
        <div className="flex flex-wrap items-center gap-1.5 font-mono-num text-[11px]">
          {publicNow > 0 && (
            <span
              data-testid="goal-public"
              className="rounded-md bg-rose-600 px-1.5 py-0.5 font-medium text-white"
            >
              {zh ? `${publicNow} 个现在公开` : `${publicNow} public now`}
            </span>
          )}
          {ORDER.filter((s) => g.counts[s] > 0).map((s) => (
            <span
              key={s}
              data-testid={`goal-${s}`}
              className={`rounded-md px-1.5 py-0.5 font-medium ${GOAL_STATUS[s].cls}`}
            >
              {g.counts[s]} {GOAL_STATUS[s][lang]}
            </span>
          ))}
          {props.unread > 0 && (
            <span className={`rounded-md px-1.5 py-0.5 font-medium ${GOAL_STATUS.unknown.cls}`}>
              {zh
                ? `${props.unread} 个连接读不到`
                : `${props.unread} connection${props.unread === 1 ? '' : 's'} not read`}
            </span>
          )}
          {g.buckets.length === 0 && (
            <span style={muted}>
              {props.checking
                ? zh
                  ? '正在读取…'
                  : 'Reading…'
                : zh
                  ? '没有匹配的桶'
                  : 'No bucket matches'}
            </span>
          )}
        </div>
        {unmet.length > 0 &&
          (fixable ? (
            <button
              type="button"
              data-testid="goal-fix"
              disabled={busy}
              onClick={() => void fix(unmet)}
              className={props.main ? 'btn-primary' : 'btn'}
            >
              {busy
                ? zh
                  ? '正在准备…'
                  : 'Preparing…'
                : unmet.length > MAX_FIX
                  ? zh
                    ? `处理前 ${MAX_FIX} 个桶`
                    : `Fix the first ${MAX_FIX}`
                  : zh
                    ? `处理 ${unmet.length} 个桶`
                    : `Fix ${unmet.length} bucket${unmet.length === 1 ? '' : 's'}`}
            </button>
          ) : (
            <>
              <button
                type="button"
                data-testid="goal-unmanaged"
                onClick={() => props.onFindUnmanaged(unmet)}
                className={ghost}
              >
                {zh ? '找没有规则管的数据' : 'Find data without a rule'}
              </button>
              {props.canAsk && (
                <button
                  type="button"
                  onClick={() =>
                    props.onAskCopilot(
                      zh
                        ? `这些桶超过了目标“${sentence}”：${unmet
                            .slice(0, 20)
                            .map((b) => `${b.connection}/${b.bucket}`)
                            .join(
                              '、',
                            )}。请先查没有规则管的目录，再说明容量主要在哪里，并给出处理方案。`
                        : `These buckets exceed the goal "${g.text}": ${unmet
                            .slice(0, 20)
                            .map((b) => `${b.connection}/${b.bucket}`)
                            .join(
                              ', ',
                            )}. Look for unmanaged folders first, then find out what takes the space and propose a plan.`,
                    )
                  }
                  className={ghost}
                  style={edge}
                >
                  {zh ? '让 Agent 分析' : 'Ask the Agent'}
                </button>
              )}
            </>
          ))}
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={props.onEdit}
            className="icon-btn"
            aria-label={zh ? '修改目标' : 'Change goal'}
            title={zh ? '修改目标' : 'Change goal'}
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void changes.goal(null, g.id, g.input)}
            className="icon-btn"
            aria-label={zh ? '移除目标' : 'Remove goal'}
            title={zh ? '移除目标' : 'Remove goal'}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      {open && (
        <div className="mt-1 pl-5">
          {g.input.kind !== 'capacity' && g.input.kind !== 'private' && (
            <div className="pb-2 text-xs" style={muted}>
              {zh
                ? '“符合”指设置正确。云厂商按自己的时间执行生命周期规则，已有的对象可能过几天才处理。'
                : '"Met" is about the settings. The provider runs lifecycle rules on its own schedule, so old objects can stay for some days.'}
            </div>
          )}
          <ul>
            {shown.map((b) => (
              <BucketLine
                key={keyOf(b)}
                lang={lang}
                b={b}
                many={props.many}
                onOpen={() => props.onOpenBucket(b.connection, b.bucket)}
              >
                {b.status === 'unmet' && (
                  <div className="flex shrink-0 gap-1.5">
                    {fixable && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void fix([b])}
                        className={ghost}
                        style={edge}
                      >
                        {zh ? '处理' : 'Fix'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => props.onExcept(b)}
                      className={ghost}
                      style={edge}
                    >
                      {zh ? '设为例外' : 'Make an exception'}
                    </button>
                  </div>
                )}
              </BucketLine>
            ))}
          </ul>
          {shown.length < g.buckets.length && (
            <button
              type="button"
              onClick={() => setAll(true)}
              className="mt-1 text-xs font-medium text-[var(--accent-text)] hover:underline"
            >
              {zh ? `显示全部 ${g.buckets.length} 个桶` : `Show all ${g.buckets.length} buckets`}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

type SortBy = 'bucket' | 'bytes' | 'objects' | 'growth' | 'monthlyUsd'
const rankOf = (b: BucketRow, by: SortBy) => (by === 'growth' ? b.growth?.bytes : b[by])

const usd = (n: number) =>
  n > 0 && n < 0.01
    ? '<$0.01'
    : `$${n.toLocaleString('en-US', { maximumFractionDigits: n < 100 ? 2 : 0 })}`

const signed = (bytes: number) =>
  bytes === 0 ? '0' : `${bytes > 0 ? '+' : '−'}${formatBytes(Math.abs(bytes))}`

function Buckets(props: {
  lang: Lang
  rows: BucketRow[]
  many: boolean
  checking: boolean
  onOpenBucket: (conn: string, bucket: string) => void
  /** What its size is made of. */
  onOpenSize: (conn: string, bucket: string) => void
}) {
  const { lang, rows } = props
  const zh = lang === 'zh'
  const [sort, setSort] = useState<{ by: SortBy; up: boolean }>({ by: 'growth', up: false })
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const q = query.trim().toLowerCase()
  const found = q
    ? rows.filter((b) => `${b.connection} ${b.bucket}`.toLowerCase().includes(q))
    : rows
  const sorted = [...found].sort((a, b) => {
    const x = rankOf(a, sort.by)
    const y = rankOf(b, sort.by)
    // What is not known stays at the end either way. Without a history, larger comes first.
    if (x === undefined || y === undefined) {
      if (x !== y) return x === undefined ? 1 : -1
      return (b.bytes ?? -1) - (a.bytes ?? -1) || a.bucket.localeCompare(b.bucket)
    }
    const n = typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y)
    return sort.up ? n : -n
  })
  const shown = all ? sorted : sorted.slice(0, ROWS)
  const known = rows.filter((b) => b.bytes !== undefined)
  const total = known.reduce((n, b) => n + b.bytes!, 0)
  const priced = rows.filter((b) => b.monthlyUsd !== undefined)
  const cost = priced.reduce((n, b) => n + b.monthlyUsd!, 0)
  const costNote = zh
    ? '按公开价估算的存储费，不含请求和流量。带 ~ 的单价没有核实过。'
    : 'Storage at list price, without requests and traffic. Prices with ~ were not checked.'

  // A phone has room for the name and two numbers.
  const wide = 'hidden sm:table-cell'
  const head = (by: SortBy, label: string, cls = 'text-right') => (
    <th
      scope="col"
      aria-sort={sort.by === by ? (sort.up ? 'ascending' : 'descending') : 'none'}
      className={`whitespace-nowrap h-7 px-3 font-normal first:pl-1 last:pr-1 ${cls}`}
    >
      <button
        type="button"
        onClick={() =>
          setSort((s) => (s.by === by ? { by, up: !s.up } : { by, up: by === 'bucket' }))
        }
        className="inline-flex items-center gap-1 hover:underline"
      >
        {label}
        {sort.by === by &&
          (sort.up ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
      </button>
    </th>
  )
  // One reason for many buckets of a connection is said once, above the table.
  const reasons = new Map<string, { connection: string; error: string; n: number }>()
  const reasonOf = (b: BucketRow) => `${b.connection}\0${b.sizeError}`
  for (const b of rows) {
    if (!b.sizeError) continue
    const r = reasons.get(reasonOf(b)) ?? { connection: b.connection, error: b.sizeError, n: 0 }
    reasons.set(reasonOf(b), { ...r, n: r.n + 1 })
  }
  const ownReason = (b: BucketRow) =>
    b.sizeError && reasons.get(reasonOf(b))!.n === 1 ? serverText(b.sizeError) : ''
  const why = (b: BucketRow, text: string) => (
    <button
      type="button"
      title={zh ? '看容量由什么组成' : 'See what takes the space'}
      onClick={(e) => {
        e.stopPropagation()
        props.onOpenSize(b.connection, b.bucket)
      }}
      className="hover:underline"
    >
      {text}
    </button>
  )
  const unknown = (b: BucketRow) =>
    b.sizeError ? (zh ? '未知' : 'unknown') : props.checking ? '…' : '—'

  return (
    <section>
      <div className="mb-2.5 flex flex-wrap items-end justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h2 className="text-base font-semibold">{zh ? '桶' : 'Buckets'}</h2>
          <div data-testid="buckets-total" style={muted}>
            {rows.length > 0 &&
              (zh ? `${rows.length} 个桶` : `${rows.length} bucket${rows.length === 1 ? '' : 's'}`)}
            {rows.length > 0 &&
              (known.length > 0
                ? zh
                  ? `，合计 ${formatBytes(total)}`
                  : `, ${formatBytes(total)} in total`
                : props.checking
                  ? ''
                  : zh
                    ? '，容量未知'
                    : ', size unknown')}
            {known.length > 0 &&
              known.length < rows.length &&
              (zh
                ? `（不含容量未知的 ${rows.length - known.length} 个）`
                : ` (without ${rows.length - known.length} of unknown size)`)}
            {cost > 0 && (
              <span data-testid="buckets-cost" title={costNote}>
                {zh ? `，存储费约 ${usd(cost)}/月` : `, about ${usd(cost)} a month for storage`}
                {priced.length < known.length &&
                  (zh
                    ? `（${known.length - priced.length} 个没有单价）`
                    : ` (${known.length - priced.length} without a price)`)}
              </span>
            )}
          </div>
          {[...reasons].map(
            ([id, { connection, error, n }]) =>
              n > 1 && (
                <div
                  key={id}
                  data-testid="size-reason"
                  className="w-full break-words"
                  style={muted}
                >
                  {zh
                    ? `${connection}（${n} 个桶）：${serverText(error)}`
                    : `${connection} (${n} buckets): ${serverText(error)}`}
                </div>
              ),
          )}
        </div>
        {rows.length > 8 && (
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={zh ? '按名称查找' : 'Find by name'}
            aria-label={zh ? '查找桶' : 'Find a bucket'}
            className="field w-44"
          />
        )}
      </div>
      <div className="overflow-x-auto">
        <table data-testid="buckets" className="w-full">
          <thead style={muted} className="text-[11px]">
            <tr>
              {head('bucket', zh ? '桶' : 'Bucket', 'text-left')}
              {head('bytes', zh ? '容量' : 'Size')}
              {head('objects', zh ? '对象数' : 'Objects', `text-right ${wide}`)}
              {head('growth', zh ? '近 30 天增长' : 'Growth, 30 days')}
              {head('monthlyUsd', zh ? '每月存储费' : 'Storage a month', `text-right ${wide}`)}
              <th
                scope="col"
                className={`h-7 whitespace-nowrap px-3 pr-1 text-right font-normal ${wide}`}
              >
                {zh ? '统计时间' : 'Measured'}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((b) => (
              <tr
                key={keyOf(b)}
                data-testid="bucket-row"
                onClick={() => props.onOpenBucket(b.connection, b.bucket)}
                className="cursor-pointer border-t hover:bg-[var(--bg-hover)]"
                style={edge}
              >
                <td className="h-7 w-[45%] min-w-40 max-w-0 py-1 pr-3 pl-1">
                  <button
                    type="button"
                    className="flex max-w-full items-center gap-2 text-left"
                    title={b.bucket}
                  >
                    <Database className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate">{b.bucket}</span>
                  </button>
                  {(props.many || ownReason(b)) && (
                    <div className="truncate pl-6 text-[11px]" style={muted} title={ownReason(b)}>
                      {[props.many && b.connection, ownReason(b)].filter(Boolean).join(' · ')}
                    </div>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 text-right font-mono-num">
                  {b.bytes === undefined ? unknown(b) : why(b, formatBytes(b.bytes))}
                </td>
                <td className={`whitespace-nowrap px-3 text-right font-mono-num ${wide}`}>
                  {b.objects === undefined ? unknown(b) : formatCount(b.objects)}
                </td>
                <td className="whitespace-nowrap px-3 text-right font-mono-num">
                  {b.growth ? why(b, signed(b.growth.bytes)) : '—'}
                  {b.growth && b.growth.days < 25 && (
                    <span style={muted}>
                      {zh ? `（${b.growth.days} 天）` : ` (${b.growth.days} d)`}
                    </span>
                  )}
                </td>
                <td
                  className={`whitespace-nowrap px-3 text-right font-mono-num ${wide}`}
                  title={costNote}
                >
                  {b.monthlyUsd !== undefined
                    ? `${b.roughCost ? '~' : ''}${usd(b.monthlyUsd)}`
                    : b.bytes === undefined
                      ? unknown(b)
                      : zh
                        ? '未知'
                        : 'unknown'}
                </td>
                <td
                  className={`whitespace-nowrap px-3 text-right pr-1 ${wide}`}
                  style={muted}
                  title={b.source && serverText(b.source)}
                >
                  {b.asOf ? formatTimeAgo(b.asOf, lang) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && (
          <div className="px-3 py-8 text-center text-[13px]" style={muted}>
            {props.checking
              ? zh
                ? '正在读取桶列表…'
                : 'Reading the buckets…'
              : zh
                ? '没有桶'
                : 'No buckets'}
          </div>
        )}
      </div>
      {shown.length < sorted.length && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="mt-2 text-xs font-medium text-[var(--accent-text)] hover:underline"
        >
          {zh ? `显示全部 ${sorted.length} 个桶` : `Show all ${sorted.length} buckets`}
        </button>
      )}
      {rows.some((b) => !b.growth && b.bytes !== undefined) && (
        <div className="mt-2 text-xs" style={muted}>
          {zh
            ? '没有增长数字的桶：云厂商不提供历史，本工具会从现在起每次打开时记录。'
            : 'No growth: the provider keeps no history. It is recorded here from now on, each time you open this page.'}
        </div>
      )}
    </section>
  )
}

export function HomeView(props: {
  lang: Lang
  connections: ConnectionSummary[]
  onOpenBucket: (conn: string, bucket: string) => void
  onOpenSize: (conn: string, bucket: string) => void
  onAskCopilot: (prompt: string) => void
  onConnect: () => void
  /** Credentials on this computer that nothing uses yet. Using them is for the person to say. */
  ambient?: AmbientConnection
  onImport: (suggestedName: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const { lang } = props
  const { canAsk } = useShell()
  const zh = lang === 'zh'
  const { data, error, load, act } = useOverview(JSON.stringify(props.connections), (msg) =>
    props.onNotify(msg, 'err'),
  )
  const unmanagedAt = useRef<HTMLDivElement>(null)
  const [wish, setWish] = useState('')
  const [form, setForm] = useState<{
    id?: string
    goal: GoalInput
    except?: { connection: string; bucket: string }
  } | null>(null)

  const progress = data?.progress
  const checking = !error && (!data || Boolean(progress?.running))
  const many = new Set(data?.buckets.map((b) => b.connection)).size > 1
  const goals = data?.goals ?? []
  /** One main button on the page: connecting, or the first goal that can be fixed. */
  const mainGoal = data?.demo
    ? undefined
    : goals.find((g) => g.input.kind !== 'capacity' && g.counts.unmet > 0)?.id

  const ask = () => {
    const text = wish.trim()
    if (!text) return
    setWish('')
    props.onAskCopilot(
      zh
        ? `把这个要求变成目标，提交给我确认：${text}`
        : `Turn this into a goal and propose it to me: ${text}`,
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <Toolbar
        title={
          <>
            <h1 className="px-1 font-semibold">{zh ? '首页' : 'Home'}</h1>
            <span data-testid="overview-progress" className="truncate px-1" style={muted}>
              {progress?.running
                ? progress.total > 0
                  ? zh
                    ? `已检查 ${progress.done}/${progress.total} 个桶`
                    : `${progress.done} of ${progress.total} buckets checked`
                  : zh
                    ? '正在读取…'
                    : 'Reading…'
                : data?.readAt
                  ? zh
                    ? `${formatTimeAgo(data.readAt, lang)}读取`
                    : `Read ${formatTimeAgo(data.readAt, lang)}`
                  : ''}
            </span>
          </>
        }
      >
        <button
          type="button"
          disabled={checking}
          onClick={() => void load('all')}
          className="icon-btn"
          aria-label={zh ? '重新检查所有桶' : 'Check all buckets again'}
          title={zh ? '重新检查所有桶' : 'Check all buckets again'}
        >
          <RefreshCw className={`h-4 w-4 ${checking ? 'animate-spin' : ''}`} />
        </button>
      </Toolbar>
      <div className="flex-1 space-y-6 overflow-y-auto px-4 py-5 sm:px-6">
        {error && <div className="text-rose-700 dark:text-rose-300">{error}</div>}
        {data?.demo && props.ambient && (
          <div data-testid="ambient" className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span>
              {zh
                ? `在这台电脑上找到了 AWS 密钥（${props.ambient.profile ?? '环境变量'}）。要用它连接吗？`
                : `There are AWS credentials on this computer (${props.ambient.profile ?? 'environment variables'}). Connect with them?`}
            </span>
            <button
              type="button"
              onClick={() => props.onImport(props.ambient!.suggestedName)}
              className="btn"
            >
              {zh ? '连接' : 'Connect'}
            </button>
          </div>
        )}
        {data?.failures.map((f) => (
          <div
            key={f.connection}
            data-testid="overview-failure"
            className="break-words text-amber-800 dark:text-amber-300"
          >
            <b>{zh ? `连接 ${f.connection} 的桶读不到：` : `The buckets of ${f.connection}: `}</b>
            {serverText(f.error)}
          </div>
        ))}

        <NewsSection
          lang={lang}
          news={data?.news ?? []}
          many={many}
          canAsk={canAsk}
          onAccept={(list) => void act(() => acceptNews(list))}
          onGoal={(goal) => setForm({ goal })}
          onOpenBucket={props.onOpenBucket}
          onAskCopilot={props.onAskCopilot}
        />

        <section>
          <div className="mb-1 flex min-h-7 items-center justify-between gap-2">
            <h2 className="text-base font-semibold">{zh ? '目标' : 'Goals'}</h2>
            <button
              type="button"
              onClick={() =>
                setForm({
                  goal: { kind: 'private', ...(data?.demo ? { connections: ['sandbox'] } : {}) },
                })
              }
              className={ghost}
              style={edge}
            >
              <Plus className="h-3.5 w-3.5" />
              {zh ? '添加目标' : 'Add a goal'}
            </button>
          </div>
          <div>
            {canAsk && (
              <form
                className="flex gap-2 pb-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  ask()
                }}
              >
                <input
                  value={wish}
                  onChange={(e) => setWish(e.target.value)}
                  placeholder={
                    zh
                      ? '用一句话说要求，例如：日志目录 30 天后删除'
                      : 'Say what you want, e.g. logs go after 30 days'
                  }
                  aria-label={zh ? '用一句话说要求' : 'Say what you want'}
                  className="field min-w-0 flex-1"
                />
                <button type="submit" disabled={!wish.trim()} className="btn">
                  {zh ? '变成目标' : 'Make it a goal'}
                </button>
              </form>
            )}
            {data && goals.length === 0 && (
              <div className="surface-card py-3" style={{ color: 'var(--text-secondary)' }}>
                {zh
                  ? '目标是你对桶的长期要求，例如“所有桶都不公开”“日志 30 天后删除”。定下后，这里会一直显示哪些桶不符合，可以一次处理完；违反目标的操作会被拦下（容量只提醒）。'
                  : 'A goal is what must stay true, such as "no bucket is public" or "logs go after 30 days". This page then shows which buckets do not meet it, fixes them in one go, and stops changes that would break it (a size goal only warns).'}
              </div>
            )}
            {goals.map((g) => (
              <GoalCard
                key={g.id}
                lang={lang}
                goal={g}
                main={g.id === mainGoal}
                many={many}
                checking={checking}
                unread={
                  data!.failures.filter(
                    ({ connection }) =>
                      !g.input.connections?.length || g.input.connections.includes(connection),
                  ).length
                }
                canAsk={canAsk}
                onOpenBucket={props.onOpenBucket}
                onEdit={() => setForm({ id: g.id, goal: g.input })}
                onExcept={(b) => setForm({ id: g.id, goal: g.input, except: b })}
                onFindUnmanaged={(buckets) => {
                  void act(() =>
                    findUnmanaged(
                      buckets.map(({ connection, bucket }) => ({ connection, bucket })),
                    ),
                  )
                  unmanagedAt.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }}
                onAskCopilot={props.onAskCopilot}
              />
            ))}
          </div>
        </section>

        {data && (
          <div ref={unmanagedAt}>
            <UnmanagedSection
              lang={lang}
              data={data.unmanaged}
              many={many}
              canAsk={canAsk}
              onFind={() => void act(() => findUnmanaged())}
              onGoal={(goal) => setForm({ goal })}
              onDismiss={(...what) => void act(() => dismissUnmanaged(...what))}
              onAskCopilot={props.onAskCopilot}
            />
          </div>
        )}

        <Buckets
          lang={lang}
          rows={data?.buckets ?? []}
          many={many}
          checking={checking}
          onOpenBucket={props.onOpenBucket}
          onOpenSize={props.onOpenSize}
        />
      </div>
      <StatusBar>
        {data && !data.demo && !checking && data.news.length === 0 && data.buckets.length > 0 && (
          <span data-testid="no-news">
            {zh
              ? '能读到的设置和你上次看到的一样。'
              : 'The settings that could be read are as you last saw them.'}
          </span>
        )}
        {data?.demo && (
          <>
            <span>{zh ? '现在是演示数据，可以随便试。' : 'This is demo data. Try anything.'}</span>
            <button type="button" onClick={props.onConnect} className="link">
              {zh ? '连接云存储…' : 'Connect storage…'}
            </button>
          </>
        )}
      </StatusBar>
      {form && (
        <GoalDialog
          lang={lang}
          id={form.id}
          initial={form.goal}
          except={form.except}
          connections={props.connections}
          onClose={() => setForm(null)}
        />
      )}
    </div>
  )
}
