import { ArrowDown, ArrowUp, Maximize2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { apiJson, messageOf, serverText } from '../api'
import { formatBytes, formatDateTime, type Lang } from '../i18n'
import type { AgentTask, TableCard } from '../types'
import { Dialog } from './Dialog'

/** Rows a person chose in an answer, for the next message. */
export interface ChosenRows {
  title: string
  sql: string
  columns: string[]
  rows: unknown[][]
  /** Every row of the answer. */
  all: boolean
}

const FEW = 8
/** More than this is said with the query, not one by one. */
const MAX_LISTED = 500
const STEP = 200

const NAMES: Record<string, string> = {
  connection: '连接',
  bucket: '桶',
  provider: '云',
  region: '地区',
  bytes: '容量',
  objects: '对象数',
  usd_per_month: '每月美元',
  growth_bytes: '增长',
  growth_days: '增长天数',
  measured_at: '统计时间',
  versioning: '版本控制',
  encryption: '加密',
  public: '公开',
  public_now: '现在公开',
  logging: '日志',
  lifecycle_rules: '规则数',
  prefix: '目录',
  rule: '规则',
  status: '状态',
  goal: '目标',
  why: '原因',
  title: '标题',
  created_at: '时间',
  what: '变化',
  day: '日期',
  key: '文件',
  modified_at: '修改时间',
  storage_class: '存储类型',
}

const VALUES: Record<string, string> = {
  Enabled: '开启',
  Disabled: '未开启',
  Suspended: '已暂停',
  None: '无',
  met: '已达成',
  unmet: '未达成',
  unknown: '未知',
  exempt: '例外',
}

function cellText(column: string, v: unknown, zh: boolean): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'number') {
    if (/(^|_)bytes$/.test(column)) return v < 0 ? `−${formatBytes(-v)}` : formatBytes(v)
    if (/^(public|public_now|logging|enabled|urgent|is_new)$/.test(column)) {
      return v ? (zh ? '是' : 'yes') : zh ? '否' : 'no'
    }
    return v.toLocaleString(undefined, { maximumFractionDigits: 2 })
  }
  if (/_at$/.test(column)) return formatDateTime(String(v))
  if (zh && /^(versioning|encryption|status)$/.test(column) && VALUES[String(v)]) {
    return VALUES[String(v)]!
  }
  return /^(why|what|goal|status|title)$/.test(column) ? serverText(String(v)) : String(v)
}

const compare = (a: unknown, b: unknown) =>
  a === null
    ? b === null
      ? 0
      : 1
    : b === null
      ? -1
      : typeof a === 'number' && typeof b === 'number'
        ? a - b
        : String(a).localeCompare(String(b), undefined, { numeric: true })

/** An answer as rows: sort by any column, open a bucket or file, choose some and go on with them. */
export function AgentTable(props: {
  lang: Lang
  card: TableCard
  onOpen?: (connection: string, bucket: string, key: string) => void
  onChoose: (chosen: ChosenRows) => void
}) {
  const { card } = props
  const zh = props.lang === 'zh'
  const [data, setData] = useState({ columns: card.columns, rows: card.rows, whole: false })
  /** Undefined when nobody counted the rows. */
  const [total, setTotal] = useState(card.total ?? (card.more ? undefined : card.rows.length))
  const [sort, setSort] = useState<{ at: number; down: boolean } | null>(null)
  const [chosen, setChosen] = useState<ReadonlySet<unknown[]>>(new Set())
  const [large, setLarge] = useState(false)
  const [shown, setShown] = useState(STEP)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const more = total === undefined || total > data.rows.length

  const open = async () => {
    setLarge(true)
    if (data.whole || !more) return
    setBusy(true)
    setError('')
    try {
      const res = await apiJson<{
        columns: string[]
        rows: unknown[][]
        total?: number
        more?: true
      }>('/api/query', { method: 'POST', body: JSON.stringify({ sql: card.sql }) })
      setData({ columns: res.columns, rows: res.rows, whole: true })
      setTotal(res.total ?? (res.more ? undefined : res.rows.length))
      setChosen(new Set())
      setSort(null)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const rows = useMemo(() => {
    if (!sort) return data.rows
    const { at, down } = sort
    return [...data.rows].sort((a, b) =>
      a[at] === null || b[at] === null || a[at] === undefined || b[at] === undefined
        ? compare(a[at] ?? null, b[at] ?? null)
        : compare(a[at], b[at]) * (down ? -1 : 1),
    )
  }, [data, sort])

  const at = (name: string) => data.columns.indexOf(name)
  const [conn, bucket, key] = [at('connection'), at('bucket'), at('key')]
  const canOpen = props.onOpen && conn >= 0 && bucket >= 0
  const everything = chosen.size === data.rows.length && chosen.size > 0
  const whole = everything && !more
  const tooMany = chosen.size > MAX_LISTED && !whole

  /** Beside the conversation there is little room, so what is the same in every row waits for the large one. */
  const shownColumns = data.columns.flatMap((c, i) =>
    large || i !== conn || data.rows.some((r) => r[conn] !== data.rows[0]![conn])
      ? [[c, i] as const]
      : [],
  )

  const toggle = (row: unknown[]) =>
    setChosen((was) => {
      const next = new Set(was)
      if (!next.delete(row)) next.add(row)
      return next
    })

  const table = (count: number) => (
    <div
      className="overflow-auto rounded-lg border"
      style={{ borderColor: 'var(--border-subtle)', maxHeight: large ? '60vh' : undefined }}
    >
      <table className="w-full border-collapse text-left text-[12px]">
        <thead className="sticky top-0 z-10">
          <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
            <th className="w-7 px-2 py-1">
              <input
                type="checkbox"
                aria-label={zh ? '全选' : 'Choose all'}
                checked={everything}
                onChange={() => setChosen(everything ? new Set() : new Set(data.rows))}
              />
            </th>
            {shownColumns.map(([c, i]) => (
              <th
                key={c}
                aria-sort={sort?.at === i ? (sort.down ? 'descending' : 'ascending') : 'none'}
                className="whitespace-nowrap px-2 py-1 font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                <button
                  type="button"
                  className="inline-flex items-center gap-1"
                  onClick={() =>
                    setSort((s) =>
                      s?.at === i ? { at: i, down: !s.down } : { at: i, down: false },
                    )
                  }
                >
                  {(zh && NAMES[c]) || c}
                  {sort?.at === i &&
                    (sort.down ? (
                      <ArrowDown className="h-3 w-3" />
                    ) : (
                      <ArrowUp className="h-3 w-3" />
                    ))}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, count).map((row, r) => (
            <tr
              key={r}
              aria-selected={chosen.has(row)}
              className={`border-t ${chosen.has(row) ? 'bg-[var(--accent-soft)]' : ''}`}
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <td className="px-2 py-1">
                <input
                  type="checkbox"
                  aria-label={zh ? '选择这一行' : 'Choose this row'}
                  checked={chosen.has(row)}
                  onChange={() => toggle(row)}
                />
              </td>
              {shownColumns.map(([c, i]) => {
                const text = cellText(c, row[i], zh)
                const link = canOpen && (i === key || (i === bucket && key < 0)) && row[i]
                return (
                  <td
                    key={c}
                    title={text}
                    className={`truncate px-2 py-1 ${large ? 'max-w-[360px]' : 'max-w-[160px]'} ${
                      typeof row[i] === 'number' ? 'font-mono-num' : ''
                    }`}
                  >
                    {link ? (
                      <button
                        type="button"
                        className="link max-w-full truncate"
                        onClick={() => {
                          setLarge(false)
                          props.onOpen!(
                            String(row[conn]),
                            String(row[bucket]),
                            key >= 0 ? String(row[key] ?? '') : '',
                          )
                        }}
                      >
                        {text}
                      </button>
                    ) : (
                      text
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  const choose = (
    <button
      type="button"
      disabled={chosen.size === 0 || tooMany || busy}
      className="btn-primary"
      onClick={() => {
        setLarge(false)
        props.onChoose({
          title: card.title,
          sql: card.sql,
          columns: data.columns,
          rows: data.rows.filter((r) => chosen.has(r)),
          all: whole,
        })
        setChosen(new Set())
      }}
    >
      {zh ? '处理选中的' : 'Use these'}
      {chosen.size > 0 ? ` (${chosen.size.toLocaleString()})` : ''}
    </button>
  )
  const note = tooMany
    ? zh
      ? `一次最多单独选 ${MAX_LISTED} 行，或者全选。`
      : `Choose up to ${MAX_LISTED} rows, or all of them.`
    : ''

  return (
    <div
      data-action-card="table"
      className="space-y-2 border-y py-3"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 break-words font-semibold">{card.title}</span>
        <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {total === undefined
            ? zh
              ? `超过 ${data.rows.length.toLocaleString()} 行`
              : `over ${data.rows.length.toLocaleString()} rows`
            : `${total.toLocaleString()} ${zh ? '行' : 'rows'}`}
        </span>
      </div>
      {data.rows.length > 0 && (
        <>
          {!large && table(FEW)}
          <div className="flex flex-wrap items-center gap-1.5">
            {choose}
            <button
              type="button"
              onClick={() => void open()}
              className="btn inline-flex items-center gap-1"
            >
              <Maximize2 className="h-3 w-3" />
              {data.rows.length > FEW || more
                ? zh
                  ? '查看全部'
                  : 'Show all'
                : zh
                  ? '放大'
                  : 'Enlarge'}
            </button>
          </div>
          {note && !large && <div style={{ color: 'var(--text-muted)' }}>{note}</div>}
        </>
      )}
      {large && (
        <Dialog
          label={card.title}
          title={card.title}
          width="max-w-5xl"
          footer={
            <div className="flex flex-wrap items-center gap-1.5">
              {choose}
              {rows.length > shown && (
                <button type="button" className="btn" onClick={() => setShown((n) => n + STEP)}>
                  {zh ? `再显示 ${STEP} 行` : `${STEP} more`}
                </button>
              )}
              <button type="button" className="btn" onClick={() => setLarge(false)}>
                {zh ? '关闭' : 'Close'}
              </button>
              <span style={{ color: 'var(--text-muted)' }}>
                {note ||
                  (total === undefined
                    ? zh
                      ? `只显示前 ${data.rows.length.toLocaleString()} 行，还有更多。`
                      : `The first ${data.rows.length.toLocaleString()} rows. There are more.`
                    : data.rows.length < total
                      ? zh
                        ? `只显示前 ${data.rows.length.toLocaleString()} 行，共 ${total.toLocaleString()} 行。`
                        : `The first ${data.rows.length.toLocaleString()} of ${total.toLocaleString()} rows.`
                      : '')}
              </span>
            </div>
          }
          onClose={() => setLarge(false)}
        >
          <div className="space-y-3 px-5 py-4">
            {error && <div className="text-rose-700 dark:text-rose-300">{error}</div>}
            {busy ? (
              <div style={{ color: 'var(--text-muted)' }}>{zh ? '正在读取…' : 'Loading…'}</div>
            ) : (
              table(shown)
            )}
          </div>
        </Dialog>
      )}
    </div>
  )
}

/** The rows as text for the agent. All of them are named by the query, so there is no limit then. */
export function chosenText({ title, sql, columns, rows, all }: ChosenRows): string {
  return [
    `[Chosen rows] from ${JSON.stringify(title)}`,
    ...(all
      ? [`All ${rows.length} rows of: ${sql}`]
      : [
          `Exactly these ${rows.length}, no others. Columns: ${columns.join(', ')}`,
          ...rows.map((r) => JSON.stringify(r)),
        ]),
    '[End of the chosen rows]',
  ].join('\n')
}

/** What a stored message said in the person's own words, and how many rows went with it. */
export function splitChosen(text: string): { text: string; chosen: string } {
  const found =
    /^\[Chosen rows\] from ("(?:[^"\\]|\\.)*")\n(?:All|Exactly these) (\d+)[\s\S]*?\n\[End of the chosen rows\]\n*/.exec(
      text,
    )
  if (!found) return { text, chosen: '' }
  return {
    text: text.slice(found[0].length),
    chosen: `${JSON.parse(found[1]!) as string} (${found[2]})`,
  }
}

const MARK: Record<AgentTask['steps'][number]['state'], string> = {
  todo: '○',
  doing: '▸',
  done: '✓',
  blocked: '!',
}

/** What the agent is working on. It stays in view while the conversation goes on. */
export function TaskList(props: {
  lang: Lang
  task: AgentTask
  /** Waits for a decision or for the end of a change. */
  waiting: boolean
  onContinue?: () => void
}) {
  const { task } = props
  const zh = props.lang === 'zh'
  const done = task.steps.filter((s) => s.state === 'done').length
  const [folded, setFolded] = useState(false)
  return (
    <div
      data-testid="agent-task"
      className="border-b px-4 py-2"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          aria-expanded={!folded}
          onClick={() => setFolded((f) => !f)}
          className="min-w-0 break-words text-left font-semibold"
        >
          {task.goal}
          <span className="ml-2 font-normal" style={{ color: 'var(--text-muted)' }}>
            {done}/{task.steps.length}
          </span>
        </button>
        {props.onContinue && (
          <button type="button" onClick={props.onContinue} className="btn-primary shrink-0">
            {zh ? '继续' : 'Continue'}
          </button>
        )}
      </div>
      {!folded && (
        <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto">
          {task.steps.map((s, i) => (
            <li
              key={i}
              data-state={s.state}
              className={`flex gap-2 ${s.state === 'doing' ? 'font-medium' : ''}`}
              style={{ color: s.state === 'done' ? 'var(--text-muted)' : undefined }}
            >
              <span aria-hidden className="w-3 shrink-0 text-center">
                {MARK[s.state]}
              </span>
              <span className="min-w-0 break-words">{s.what}</span>
            </li>
          ))}
        </ul>
      )}
      {props.waiting && (
        <div className="mt-1" style={{ color: 'var(--text-muted)' }}>
          {zh ? '改动完成后接着做。' : 'Goes on when the change is done.'}
        </div>
      )}
    </div>
  )
}
