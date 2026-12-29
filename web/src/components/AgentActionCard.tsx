import {
  ArrowRightLeft,
  ArrowUpRight,
  BarChart3,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Database,
  FileSpreadsheet,
  History,
  Wrench,
} from 'lucide-react'
import { useState } from 'react'
import type { Lang } from '../i18n'
import type {
  AgentActionCard,
  InsightSummaryActionCard,
  SafeFixActionCard,
  SqlResultActionCard,
  TransferJobActionCard,
} from '../types'

function formatCell(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 48)
  const s = String(v)
  return s.length > 48 ? `${s.slice(0, 47)}…` : s
}

export function AgentActionCardView(props: {
  lang: Lang
  card: AgentActionCard
  onPreviewSafeFix?: (card: SafeFixActionCard) => void
  onOpenSnapshots?: () => void
  onOpenSqlStudio?: (card: SqlResultActionCard) => void
  onOpenInsight?: (card: InsightSummaryActionCard, useInventory?: boolean) => void
  onOpenTransfers?: (card: TransferJobActionCard) => void
}) {
  const { card } = props
  const zh = props.lang === 'zh'
  const [inlinePreview, setInlinePreview] = useState<'none' | 'diff' | 'hcl'>('none')
  const [copiedHcl, setCopiedHcl] = useState(false)

  if (card.kind === 'safe_fix') {
    const sevCls =
      card.severity === 'critical'
        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
        : card.severity === 'high'
          ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
          : 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
    const hasDiff = Boolean(card.diff?.trim())
    const hasHcl = Boolean(card.terraformHcl?.trim())
    return (
      <div
        data-action-card="safe_fix"
        className="surface-card space-y-2 rounded-xl p-3 text-[11.5px]"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              {card.applied ? (
                <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/14 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" />
                  {card.rollback ? (zh ? '已回滚' : 'Rolled Back') : zh ? '已安全应用' : 'Applied'}
                </span>
              ) : (
                <span
                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase ${sevCls}`}
                >
                  {card.rollback ? 'ROLLBACK' : card.severity || 'SAFE FIX'}
                </span>
              )}
              <span className="truncate font-mono-num text-[10.5px] opacity-70">{card.bucket}</span>
              {card.snapshotId && (
                <span className="truncate font-mono-num text-[9.5px] opacity-50">
                  {card.snapshotId}
                </span>
              )}
            </div>
            <div className="mt-1 font-semibold leading-snug">{card.title}</div>
            {card.summary && card.summary !== card.title && (
              <div
                className="mt-0.5 text-[11px] leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                {card.summary}
              </div>
            )}
          </div>
        </div>

        {inlinePreview !== 'none' && (
          <div
            className="overflow-hidden rounded-lg border"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <div
              className="flex items-center justify-between border-b px-2.5 py-1 text-[10px] font-medium"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
            >
              <div className="flex items-center gap-1">
                {hasDiff && (
                  <button
                    type="button"
                    onClick={() => setInlinePreview('diff')}
                    className={`rounded px-1.5 py-0.5 transition ${
                      inlinePreview === 'diff'
                        ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                        : 'opacity-65 hover:opacity-100'
                    }`}
                  >
                    Diff
                  </button>
                )}
                {hasHcl && (
                  <button
                    type="button"
                    onClick={() => setInlinePreview('hcl')}
                    className={`rounded px-1.5 py-0.5 transition ${
                      inlinePreview === 'hcl'
                        ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                        : 'opacity-65 hover:opacity-100'
                    }`}
                  >
                    Terraform HCL
                  </button>
                )}
              </div>
              {inlinePreview === 'hcl' && card.terraformHcl && (
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(card.terraformHcl || '')
                      .then(() => {
                        setCopiedHcl(true)
                        setTimeout(() => setCopiedHcl(false), 1500)
                      })
                      .catch(() => {})
                  }}
                  className="inline-flex items-center gap-1 text-indigo-600 hover:underline dark:text-indigo-400"
                >
                  {copiedHcl ? <Check className="h-2.5 w-2.5" /> : <Copy className="h-2.5 w-2.5" />}
                  {copiedHcl ? (zh ? '已复制' : 'Copied') : 'HCL'}
                </button>
              )}
            </div>
            <pre className="max-h-44 overflow-auto p-2.5 font-mono-num text-[10.5px] leading-relaxed">
              {inlinePreview === 'diff' && card.diff
                ? card.diff.split('\n').map((ln, idx) => (
                    <div
                      key={idx}
                      className={
                        ln.startsWith('+ ')
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : ln.startsWith('- ')
                            ? 'text-rose-600 dark:text-rose-400'
                            : 'opacity-75'
                      }
                    >
                      {ln}
                    </div>
                  ))
                : card.terraformHcl}
            </pre>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {!card.applied && props.onPreviewSafeFix && (card.snapshotId || card.actionId) && (
            <button
              type="button"
              onClick={() => props.onPreviewSafeFix?.(card)}
              className="btn-primary inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium"
            >
              {card.rollback ? <History className="h-3 w-3" /> : <Wrench className="h-3 w-3" />}
              {card.rollback
                ? zh
                  ? '预览回滚 Diff & HCL'
                  : 'Preview Rollback Diff'
                : zh
                  ? '预览 Diff 并修复'
                  : 'Preview Diff & Fix'}
            </button>
          )}
          {(hasDiff || hasHcl) && (
            <button
              type="button"
              onClick={() =>
                setInlinePreview((cur) => (cur === 'none' ? (hasDiff ? 'diff' : 'hcl') : 'none'))
              }
              className="btn-ghost inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <Code2 className="h-3 w-3" />
              {inlinePreview === 'none'
                ? zh
                  ? '展开 Diff / HCL'
                  : 'Inspect Diff / HCL'
                : zh
                  ? '收起代码'
                  : 'Hide'}
            </button>
          )}
          {card.applied && props.onOpenSnapshots && (
            <button
              type="button"
              onClick={() => props.onOpenSnapshots?.()}
              className="btn-ghost inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <History className="h-3 w-3" />
              {zh ? '查看快照 / 回滚' : 'View Snapshots / Rollback'}
            </button>
          )}
        </div>
      </div>
    )
  }

  if (card.kind === 'sql_result') {
    const visibleCols = card.columns.slice(0, 5)
    const visibleRows = card.rows.slice(0, 4)
    return (
      <div
        data-action-card="sql_result"
        className="surface-card space-y-2 rounded-xl p-3 text-[11.5px]"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-medium">
            <Database className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
            <span className="truncate font-mono-num text-[11px]">
              {card.key.split('/').pop() || card.key}
            </span>
          </div>
          <span
            className="shrink-0 font-mono-num text-[10px]"
            style={{ color: 'var(--text-muted)' }}
          >
            {card.totalMatched.toLocaleString()} {zh ? '行' : 'rows'}
            {card.sourceTruncated ? (zh ? ' · 源截断' : ' · truncated') : ''}
          </span>
        </div>

        {visibleCols.length > 0 && visibleRows.length > 0 && (
          <div
            className="overflow-x-auto rounded-lg border"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <table className="w-full border-collapse text-left font-mono-num text-[10.5px]">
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

        {props.onOpenSqlStudio && (
          <button
            type="button"
            onClick={() => props.onOpenSqlStudio?.(card)}
            className="btn-ghost inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <Database className="h-3 w-3" />
            {zh ? '在 SQL Studio 中打开' : 'Open in SQL Studio'}
            <ArrowUpRight className="h-3 w-3" />
          </button>
        )}
      </div>
    )
  }

  if (card.kind === 'insight_summary') {
    return (
      <div
        data-action-card="insight_summary"
        className="surface-card space-y-2 rounded-xl p-3 text-[11.5px]"
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <BarChart3 className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
          <span className="truncate font-mono-num text-[11.5px]">{card.title}</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {card.metrics.map((m) => (
            <div
              key={m.label}
              className={`rounded-lg border px-2 py-1 font-mono-num text-[10.5px] ${
                m.tone === 'warn'
                  ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                  : m.tone === 'good'
                    ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : ''
              }`}
              style={
                !m.tone || m.tone === 'default'
                  ? { borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }
                  : undefined
              }
            >
              <span className="opacity-65">{m.label}: </span>
              <span className="font-semibold">{m.value}</span>
            </div>
          ))}
        </div>
        {props.onOpenInsight && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={() => props.onOpenInsight?.(card, false)}
              className="btn-ghost inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {card.subtype === 'lakehouse'
                ? zh
                  ? '打开数据湖透视'
                  : 'Open Lakehouse'
                : zh
                  ? '打开空间洞察'
                  : 'Open Insights'}
              <ArrowUpRight className="h-3 w-3" />
            </button>
            {card.hasInventoryOption && card.inventoryManifestKey && (
              <button
                type="button"
                onClick={() => props.onOpenInsight?.(card, true)}
                className="btn-ghost inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
              >
                <FileSpreadsheet className="h-3 w-3" />
                {zh ? '0-LIST 离线清点' : '0-LIST Inventory'}
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      data-action-card="transfer_job"
      className="surface-card space-y-2 rounded-xl p-3 text-[11.5px]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold">
          <ArrowRightLeft className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
          <span className="truncate">{card.title}</span>
        </div>
        <span className="shrink-0 rounded-md bg-indigo-500/12 px-1.5 py-0.5 font-mono-num text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
          {card.status}
        </span>
      </div>
      <div className="truncate font-mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
        {card.source ? `${card.source} → ` : ''}
        {card.destination}
        {card.itemsTotal > 0 ? ` · ${card.itemsTotal} obj` : ''}
      </div>
      {props.onOpenTransfers && (
        <button
          type="button"
          onClick={() => props.onOpenTransfers?.(card)}
          className="btn-ghost inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {zh ? '查看传输进度' : 'View Transfers'}
          <ArrowUpRight className="h-3 w-3" />
        </button>
      )}
    </div>
  )
}
