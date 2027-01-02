import { ArrowUpRight, BarChart3, Database, Wrench } from 'lucide-react'
import { useEffect, useState } from 'react'
import { fetchChange, messageOf, serverText } from '../api'
import { CHANGE_EVENT, type ChangeEventDetail, useChanges } from '../changes'
import type { Lang } from '../i18n'
import type { AgentActionCard, ChangeView, FixCard, InsightCard, SqlCard } from '../types'
import { AgentTable, type ChosenRows } from './AgentTable'
import { ChangeBadge, ChangeBody, changeTitle, placeText } from './ChangeBody'

function formatCell(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 48)
  const s = String(v)
  return s.length > 48 ? `${s.slice(0, 47)}…` : s
}

function ChangeCardView(props: { lang: Lang; changeId: string }) {
  const changes = useChanges()
  const [change, setChange] = useState<ChangeView | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let gone = false
    let seq = 0
    const load = () => {
      const own = ++seq
      return fetchChange(props.changeId).then(
        (c) => {
          if (gone || own !== seq) return
          setError('')
          setChange(c)
        },
        (err) => {
          if (gone || own !== seq) return
          setError(messageOf(err))
        },
      )
    }
    void load()
    const onChange = (ev: Event) => {
      const { id } = (ev as CustomEvent<ChangeEventDetail>).detail
      if (!id || id === props.changeId) void load()
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => {
      gone = true
      window.removeEventListener(CHANGE_EVENT, onChange)
    }
  }, [props.changeId])

  const zh = props.lang === 'zh'
  return (
    <div
      data-action-card="change"
      className="space-y-2 border-y py-3"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      {change ? (
        <>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="break-all font-semibold leading-snug">
                {changeTitle(props.lang, change)}
              </div>
              <div
                className="truncate font-mono-num text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {placeText(change)}
              </div>
            </div>
            <ChangeBadge lang={props.lang} status={change.status} />
          </div>
          <ChangeBody lang={props.lang} change={change} compact />
          <button
            type="button"
            onClick={() => changes.open(change.id)}
            className={`${change.status === 'pending' ? 'btn-primary' : 'btn'}`}
          >
            {change.status === 'pending'
              ? zh
                ? '查看并决定'
                : 'Review'
              : change.undoable
                ? zh
                  ? '查看 / 撤销'
                  : 'View / undo'
                : zh
                  ? '查看详情'
                  : 'Details'}
          </button>
        </>
      ) : (
        <span style={{ color: 'var(--text-muted)' }}>{error || '…'}</span>
      )}
    </div>
  )
}

const SEVERITY: Record<string, { zh: string; en: string }> = {
  critical: { zh: '严重', en: 'critical' },
  high: { zh: '高危', en: 'high' },
  medium: { zh: '中危', en: 'medium' },
  info: { zh: '提示', en: 'info' },
}

const VIEW_TITLE: Record<InsightCard['view'], { zh: string; en: string }> = {
  space: { zh: '空间洞察', en: 'Insights' },
  lakehouse: { zh: '数据湖透视', en: 'Lakehouse' },
  inventory: { zh: '清单分析', en: 'Inventory' },
}

export function AgentActionCardView(props: {
  lang: Lang
  card: AgentActionCard
  onFix: (card: FixCard) => void
  onOpenSqlStudio: (card: SqlCard) => void
  onOpenInsight: (card: InsightCard) => void
  onOpenPlace?: (connection: string, bucket: string, key: string) => void
  onChoose: (chosen: ChosenRows) => void
}) {
  const { card } = props
  const zh = props.lang === 'zh'

  if (card.kind === 'change') return <ChangeCardView lang={props.lang} changeId={card.changeId} />

  if (card.kind === 'table') {
    return (
      <AgentTable
        lang={props.lang}
        card={card}
        onOpen={props.onOpenPlace}
        onChoose={props.onChoose}
      />
    )
  }

  if (card.kind === 'fix') {
    const sevCls =
      card.severity === 'critical'
        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
        : card.severity === 'high'
          ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
          : 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
    return (
      <div
        data-action-card="fix"
        className="space-y-2 border-y py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-1.5">
          <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${sevCls}`}>
            {SEVERITY[card.severity]?.[props.lang] ?? card.severity}
          </span>
          <span className="truncate font-mono-num text-[11px] opacity-70">{card.bucket}</span>
        </div>
        <div className="font-semibold leading-snug">{serverText(card.title)}</div>
        <button
          type="button"
          onClick={() => props.onFix(card)}
          className="btn-primary inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium"
        >
          <Wrench className="h-3 w-3" />
          {zh ? '查看并修复' : 'Review & fix'}
        </button>
      </div>
    )
  }

  if (card.kind === 'sql') {
    const visibleCols = card.columns.slice(0, 5)
    const visibleRows = card.rows.slice(0, 4)
    return (
      <div
        data-action-card="sql"
        className="space-y-2 border-y py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-medium">
            <Database className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" />
            <span className="truncate font-mono-num text-[11px]">
              {card.key.split('/').pop() || card.key}
            </span>
          </div>
          <span
            className="shrink-0 font-mono-num text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            {card.rows.length} {zh ? '行' : 'rows'}
            {card.partial ? (zh ? ' · 仅部分' : ' · partial') : ''}
          </span>
        </div>

        {visibleCols.length > 0 && visibleRows.length > 0 && (
          <div
            className="overflow-x-auto rounded-lg border"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <table className="w-full border-collapse text-left font-mono-num text-[11px]">
              <thead>
                <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                  {visibleCols.map((c) => (
                    <th
                      key={c}
                      className="whitespace-nowrap border-b px-2 py-1 font-semibold"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    className="border-b last:border-b-0"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {visibleCols.map((c) => (
                      <td key={c} className="max-w-[140px] truncate px-2 py-1">
                        {formatCell(row[c])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <button
          type="button"
          onClick={() => props.onOpenSqlStudio(card)}
          className="btn-ghost inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium text-[var(--accent-text)]"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <Database className="h-3 w-3" />
          {zh ? '在 SQL Studio 中打开' : 'Open in SQL Studio'}
          <ArrowUpRight className="h-3 w-3" />
        </button>
      </div>
    )
  }

  return (
    <div
      data-action-card="insight"
      className="flex items-center justify-between gap-2 border-y py-3"
    >
      <div className="flex min-w-0 items-center gap-1.5 font-semibold">
        <BarChart3 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" />
        <span className="shrink-0">{VIEW_TITLE[card.view][props.lang]}</span>
        <span className="truncate font-mono-num text-[11px] font-normal opacity-70">
          {card.bucket}
          {card.prefix ? `/${card.prefix}` : ''}
        </span>
      </div>
      <button
        type="button"
        onClick={() => props.onOpenInsight(card)}
        className="btn-ghost inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        {zh ? '打开' : 'Open'}
        <ArrowUpRight className="h-3 w-3" />
      </button>
    </div>
  )
}
