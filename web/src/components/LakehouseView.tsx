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
    <div className="h-full overflow-y-auto p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-[14px] font-semibold">
            Cloud Lakehouse Inspector (Delta Lake & Apache Iceberg)
          </h2>
          <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Reads _delta_log and Iceberg metadata.json directly from cloud storage — zero local
            download required
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] hover:border-sky-500/50"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Scan Bucket
        </button>
      </div>

      {loading && tables.length === 0 ? (
        <div className="flex h-40 items-center justify-center gap-2 text-xs opacity-60">
          <RefreshCw className="h-4 w-4 animate-spin" />
          Discovering Delta Lake & Iceberg metadata on {props.bucket}...
        </div>
      ) : tables.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center gap-2 rounded-xl border py-14 text-center"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <Table2 className="h-8 w-8 opacity-35" />
          <div className="text-sm font-medium">
            No Delta Lake or Iceberg tables found in {props.bucket}
          </div>
          <div className="text-xs opacity-60">
            Select a bucket containing <code>_delta_log/*.json</code> or{' '}
            <code>metadata/*.metadata.json</code>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {tables.map((tbl) => (
            <div
              key={`${tbl.format}-${tbl.tablePath}`}
              className="rounded-xl border p-4 space-y-4"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
            >
              {/* Table Header */}
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`rounded px-2 py-0.5 font-mono-num text-[10.5px] font-bold uppercase ${
                        tbl.format === 'delta'
                          ? 'bg-sky-500/15 text-sky-300'
                          : 'bg-cyan-500/15 text-cyan-300'
                      }`}
                    >
                      {tbl.formatVersion || tbl.format}
                    </span>
                    <h3 className="text-[14px] font-bold">{tbl.tableName}</h3>
                    {tbl.healthStatus === 'healthy' ? (
                      <span className="flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-400">
                        <CheckCircle2 className="h-3 w-3" /> Healthy
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-400">
                        <AlertTriangle className="h-3 w-3" />
                        {tbl.healthStatus === 'orphan-risk'
                          ? 'Orphan Files Detected'
                          : 'Needs Compaction'}
                      </span>
                    )}
                  </div>
                  <div
                    className="mt-1 font-mono-num text-[11.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    s3://{tbl.bucket}/{tbl.tablePath} · {tbl.activeDataFiles} active file(s) (
                    {formatBytes(tbl.activeBytes)})
                    {tbl.partitions.length > 0 ? ` · Partitions: ${tbl.partitions.join(', ')}` : ''}
                  </div>
                </div>
              </div>

              {/* Recommendations */}
              <div className="space-y-1">
                {tbl.recommendations.map((rec, i) => (
                  <div
                    key={i}
                    className="rounded-md border border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[12px] text-amber-200"
                  >
                    {rec}
                  </div>
                ))}
              </div>

              {/* Schema + Snapshots */}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold">
                    <Database className="h-3.5 w-3.5 text-sky-400" />
                    Schema ({tbl.schema.length} columns)
                  </div>
                  <div
                    className="max-h-64 overflow-auto rounded-lg border"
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
                            className="border-b"
                            style={{ borderColor: 'var(--border-subtle)' }}
                          >
                            <td className="px-2.5 py-1.5 font-semibold text-sky-300">{col.name}</td>
                            <td className="px-2.5 py-1.5 text-violet-300">{col.type}</td>
                            <td className="px-2.5 py-1.5 text-right opacity-60">
                              {col.nullable ? 'nullable' : 'NOT NULL'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold">
                    <GitCommitHorizontal className="h-3.5 w-3.5 text-emerald-400" />
                    Snapshots ({tbl.snapshots.length})
                  </div>
                  <div className="max-h-48 space-y-1.5 overflow-auto">
                    {tbl.snapshots.map((snap) => (
                      <div
                        key={snap.id}
                        className="rounded-md border px-2.5 py-1.5 font-mono-num text-[11px]"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        <div className="flex justify-between">
                          <span className="font-semibold text-emerald-400">
                            {snap.id} · {snap.operation}
                          </span>
                          <span className="opacity-60">{snap.timestamp.slice(0, 19)}</span>
                        </div>
                        <div className="mt-0.5 opacity-80">{snap.summary}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Orphan Candidates */}
              {tbl.orphanCandidates.length > 0 && (
                <div>
                  <div className="mb-1 text-[11.5px] font-semibold text-amber-400">
                    Unreferenced / Orphan Parquet Files ({tbl.orphanCandidates.length})
                  </div>
                  <div className="flex flex-wrap gap-1.5 font-mono-num text-[11px]">
                    {tbl.orphanCandidates.map((o) => (
                      <span
                        key={o.key}
                        className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-200"
                      >
                        {o.key.split('/').pop()} ({formatBytes(o.size)})
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Safe SQL Commands */}
              <div>
                <div className="mb-1.5 text-[11.5px] font-semibold">
                  Engine-Native Safe Maintenance SQL
                </div>
                <div className="space-y-1.5">
                  {tbl.safeSqlCommands.map((sql) => (
                    <div
                      key={sql}
                      className="flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 font-mono-num text-[11.5px]"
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
                        className="shrink-0 rounded p-1 opacity-70 hover:text-sky-400 hover:opacity-100"
                      >
                        {copiedSql === sql ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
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
