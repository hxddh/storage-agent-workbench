import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Database,
  GitCommitHorizontal,
  RefreshCw,
  Table2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, copyToClipboard, qs } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type { LakehouseTableReport } from '../types'

export function LakehouseView(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  prefix: string
  refreshNonce?: number
  embedded?: boolean
  headerLeading?: ReactNode
  headerTrailing?: ReactNode
  onCountChange?: (count: number) => void
  onScanWholeBucket?: () => void
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [tables, setTables] = useState<LakehouseTableReport[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [copiedSql, setCopiedSql] = useState<string | null>(null)
  const loadSeqRef = useRef(0)
  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const onCountRef = useRef(props.onCountChange)
  onCountRef.current = props.onCountChange
  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify

  const uriScheme = props.provider === 'oss' ? 'oss' : props.provider === 'cos' ? 'cos' : 's3'

  const load = useCallback(async () => {
    if (!props.bucket) return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError('')
    try {
      const res = await apiJson<{ tables: LakehouseTableReport[] }>(
        `/api/lakehouse/inspect${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix })}`,
      )
      if (loadSeqRef.current !== seq) return
      const list = res.tables || []
      setTables(list)
      onCountRef.current?.(list.length)
    } catch (err) {
      if (loadSeqRef.current !== seq) return
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      onNotifyRef.current?.(msg, 'err')
    } finally {
      if (loadSeqRef.current === seq) setLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  useEffect(() => {
    setTables([])
    setError('')
    void load()
  }, [load])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce > 0 && nextNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = nextNonce
      void load()
    }
  }, [props.refreshNonce, load])

  return (
    <div className={props.embedded ? 'space-y-5' : 'flex h-full flex-col overflow-hidden'}>
      {/* Standalone Header (omitted when embedded inside unified Insights view) */}
      {!props.embedded && (
        <header
          data-tauri-drag-region="deep"
          className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b px-3 sm:gap-3 sm:px-5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2">
            {props.headerLeading}
            <h2 className="truncate text-[13.5px] font-semibold tracking-[-0.015em]">
              {t(props.lang, 'lakehouse')} · {props.bucket}
            </h2>
            <span
              className="hidden truncate text-[11.5px] md:inline"
              style={{ color: 'var(--text-muted)' }}
            >
              Delta Lake &amp; Apache Iceberg
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void load()}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {t(props.lang, 'scanBucket')}
            </button>
            {props.headerTrailing}
          </div>
        </header>
      )}

      {/* Body */}
      <div className={props.embedded ? 'space-y-5' : 'flex-1 overflow-y-auto px-6 py-5 space-y-5'}>
        {loading && tables.length === 0 ? (
          <div
            className="flex h-44 items-center justify-center gap-2.5 text-xs"
            style={{ color: 'var(--text-muted)' }}
          >
            <RefreshCw className="h-4 w-4 animate-spin text-indigo-500" />
            {t(props.lang, 'scanningLakehouse')}
          </div>
        ) : error ? (
          <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
            <AlertTriangle className="h-6 w-6 text-rose-500" />
            <div className="text-[13.5px] font-semibold text-rose-700 dark:text-rose-300">
              {props.lang === 'zh' ? '数据湖扫描失败' : 'Lakehouse inspection failed'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
              {error}
            </div>
            <button
              type="button"
              onClick={() => void load()}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {props.lang === 'zh' ? '重试扫描' : 'Retry scan'}
            </button>
          </div>
        ) : tables.length === 0 ? (
          <div className="surface-card flex flex-col items-center justify-center gap-2.5 rounded-2xl py-16 text-center">
            <div
              className="flex h-11 w-11 items-center justify-center rounded-xl"
              style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
            >
              <Table2 className="h-5 w-5" />
            </div>
            <div className="text-[13.5px] font-semibold">
              {t(props.lang, 'noLakehouse')} ({props.bucket}
              {props.prefix ? `/${props.prefix}` : ''})
            </div>
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, 'noLakehouseHint')}
            </div>
            {props.prefix && props.onScanWholeBucket && (
              <button
                type="button"
                onClick={props.onScanWholeBucket}
                className="btn-primary mt-1 rounded-xl px-3.5 py-1.5 text-xs font-medium"
              >
                {props.lang === 'zh' ? '扫描整个存储桶 →' : 'Scan entire bucket →'}
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {tables.map((tbl) => (
              <div
                key={`${tbl.format}-${tbl.tablePath}`}
                className="surface-card rounded-2xl p-5 space-y-4"
              >
                {/* Table Header */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-md px-2 py-0.5 font-mono-num text-[10.5px] font-semibold uppercase ${
                          tbl.format === 'delta'
                            ? 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
                            : 'bg-cyan-500/12 text-cyan-700 dark:text-cyan-300'
                        }`}
                      >
                        {tbl.formatVersion || tbl.format}
                      </span>
                      <h3 className="text-[14.5px] font-semibold tracking-tight">
                        {tbl.tableName}
                      </h3>
                      {tbl.healthStatus === 'healthy' ? (
                        <span className="flex items-center gap-1 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                          <CheckCircle2 className="h-3 w-3" /> {t(props.lang, 'healthy')}
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 rounded-full bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                          <AlertTriangle className="h-3 w-3" />
                          {tbl.healthStatus === 'orphan-risk'
                            ? t(props.lang, 'orphanRisk')
                            : t(props.lang, 'needsCompaction')}
                        </span>
                      )}
                    </div>
                    <div
                      className="mt-1.5 break-all font-mono-num text-[11.5px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {uriScheme}://{tbl.bucket}/{tbl.tablePath} · {tbl.activeDataFiles}{' '}
                      {props.lang === 'zh' ? '个活跃文件' : 'active file(s)'} (
                      {formatBytes(tbl.activeBytes)})
                      {tbl.partitions.length > 0
                        ? ` · ${props.lang === 'zh' ? '分区' : 'Partitions'}: ${tbl.partitions.join(', ')}`
                        : ''}
                    </div>
                  </div>
                </div>

                {/* Recommendations */}
                {tbl.recommendations.length > 0 && (
                  <div className="space-y-1.5">
                    {tbl.recommendations.map((rec, i) => (
                      <div
                        key={i}
                        className="rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-3.5 py-2 text-[12px] text-amber-900 dark:text-amber-200"
                      >
                        {rec}
                      </div>
                    ))}
                  </div>
                )}

                {/* Schema + Snapshots */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold">
                      <Database className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      {props.lang === 'zh' ? '字段结构' : 'Schema'} ({tbl.schema.length})
                    </div>
                    <div
                      className="max-h-64 overflow-auto rounded-xl border"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <table className="w-full text-left font-mono-num text-[11.5px]">
                        <tbody>
                          {tbl.schema.map((col) => (
                            <tr
                              key={col.name}
                              className="border-b last:border-b-0"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              <td className="px-3 py-2 font-semibold text-indigo-700 dark:text-indigo-300">
                                {col.name}
                              </td>
                              <td className="px-3 py-2 text-violet-700 dark:text-violet-300">
                                {col.type}
                              </td>
                              <td
                                className="px-3 py-2 text-right text-[11px]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {col.nullable ? 'nullable' : 'NOT NULL'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold">
                      <GitCommitHorizontal className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      {props.lang === 'zh' ? '提交快照' : 'Snapshots'} ({tbl.snapshots.length})
                    </div>
                    <div className="max-h-64 space-y-2 overflow-auto">
                      {tbl.snapshots.map((snap) => (
                        <div
                          key={snap.id}
                          className="rounded-xl border px-3 py-2 font-mono-num text-[11px]"
                          style={{
                            borderColor: 'var(--border-subtle)',
                            backgroundColor: 'var(--bg-canvas)',
                          }}
                        >
                          <div className="flex justify-between gap-2">
                            <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                              {snap.id} · {snap.operation}
                            </span>
                            <span style={{ color: 'var(--text-muted)' }}>
                              {snap.timestamp.slice(0, 19)}
                            </span>
                          </div>
                          <div className="mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                            {snap.summary}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Orphan Candidates */}
                {tbl.orphanCandidates.length > 0 && (
                  <div>
                    <div className="mb-1.5 text-[11.5px] font-semibold text-amber-700 dark:text-amber-300">
                      {t(props.lang, 'orphanFiles')} ({tbl.orphanCandidates.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5 font-mono-num text-[11px]">
                      {tbl.orphanCandidates.map((o) => (
                        <span
                          key={o.key}
                          className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-amber-800 dark:text-amber-200"
                        >
                          {o.key.split('/').pop()} ({formatBytes(o.size)})
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* Safe SQL Commands */}
                <div>
                  <div className="mb-2 text-[12px] font-semibold">
                    {t(props.lang, 'safeMaintenanceSql')}
                  </div>
                  <div className="space-y-1.5">
                    {tbl.safeSqlCommands.map((sql) => (
                      <div
                        key={sql}
                        className="flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2 font-mono-num text-[11.5px]"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        <code className="truncate">{sql}</code>
                        <button
                          type="button"
                          onClick={() => {
                            void copyToClipboard(sql).then((ok) => {
                              if (ok) {
                                setCopiedSql(sql)
                                onNotifyRef.current?.(t(props.lang, 'copied'))
                                setTimeout(() => setCopiedSql(null), 1500)
                              } else {
                                onNotifyRef.current?.(
                                  props.lang === 'zh' ? '剪贴板写入失败' : 'Copy failed',
                                  'err',
                                )
                              }
                            })
                          }}
                          className="btn-ghost shrink-0 rounded-md p-1.5"
                        >
                          {copiedSql === sql ? (
                            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
