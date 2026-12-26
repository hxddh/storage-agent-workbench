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
import { useCallback, useEffect, useState } from 'react'
import { apiJson, qs } from '../api'
import { formatBytes, type Lang } from '../i18n'
import type { LakehouseTableReport } from '../types'

export function LakehouseView(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  onNotify: (msg: string) => void
}) {
  const [tables, setTables] = useState<LakehouseTableReport[]>([])
  const [loading, setLoading] = useState(false)
  const [copiedSql, setCopiedSql] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!props.bucket) return
    setLoading(true)
    try {
      const res = await apiJson<{ tables: LakehouseTableReport[] }>(
        `/api/lakehouse/inspect${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix })}`,
      )
      setTables(res.tables || [])
    } finally {
      setLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="h-full overflow-y-auto px-6 py-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[14.5px] font-semibold tracking-tight">
            Cloud Lakehouse Inspector (Delta Lake & Apache Iceberg)
          </h2>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Reads _delta_log and Iceberg metadata.json directly from cloud storage — zero local
            download required
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="btn-ghost flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Scan Bucket
        </button>
      </div>

      {loading && tables.length === 0 ? (
        <div
          className="flex h-44 items-center justify-center gap-2.5 text-xs"
          style={{ color: 'var(--text-muted)' }}
        >
          <RefreshCw className="h-4 w-4 animate-spin text-indigo-500" />
          Discovering Delta Lake & Iceberg metadata on {props.bucket}...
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
            No Delta Lake or Iceberg tables found in {props.bucket}
          </div>
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Select a bucket containing{' '}
            <code
              className="rounded px-1.5 py-0.5 font-mono-num text-[11px]"
              style={{ backgroundColor: 'var(--bg-elevated)' }}
            >
              _delta_log/*.json
            </code>{' '}
            or{' '}
            <code
              className="rounded px-1.5 py-0.5 font-mono-num text-[11px]"
              style={{ backgroundColor: 'var(--bg-elevated)' }}
            >
              metadata/*.metadata.json
            </code>
          </div>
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
                    <h3 className="text-[14.5px] font-semibold tracking-tight">{tbl.tableName}</h3>
                    {tbl.healthStatus === 'healthy' ? (
                      <span className="flex items-center gap-1 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                        <CheckCircle2 className="h-3 w-3" /> Healthy
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 rounded-full bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                        <AlertTriangle className="h-3 w-3" />
                        {tbl.healthStatus === 'orphan-risk'
                          ? 'Orphan Files Detected'
                          : 'Needs Compaction'}
                      </span>
                    )}
                  </div>
                  <div
                    className="mt-1.5 font-mono-num text-[11.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    s3://{tbl.bucket}/{tbl.tablePath} · {tbl.activeDataFiles} active file(s) (
                    {formatBytes(tbl.activeBytes)})
                    {tbl.partitions.length > 0 ? ` · Partitions: ${tbl.partitions.join(', ')}` : ''}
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
                    Schema ({tbl.schema.length} columns)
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
                    Snapshots ({tbl.snapshots.length})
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
                    Unreferenced / Orphan Parquet Files ({tbl.orphanCandidates.length})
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
                  Engine-Native Safe Maintenance SQL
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
                          void navigator.clipboard.writeText(sql)
                          setCopiedSql(sql)
                          props.onNotify('SQL copied to clipboard')
                          setTimeout(() => setCopiedSql(null), 1500)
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
  )
}
