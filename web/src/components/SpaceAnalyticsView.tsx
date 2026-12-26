import {
  AlertTriangle,
  ChevronRight,
  DollarSign,
  Folder,
  HardDrive,
  Layers,
  RefreshCw,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiJson, qs } from '../api'
import { formatBytes, type Lang } from '../i18n'
import type { SpaceAnalyticsReport } from '../types'

const TILE_PALETTE = [
  'from-sky-500/20 to-sky-600/10 border-sky-500/35 text-sky-200',
  'from-violet-500/20 to-violet-600/10 border-violet-500/35 text-violet-200',
  'from-emerald-500/20 to-emerald-600/10 border-emerald-500/35 text-emerald-200',
  'from-amber-500/20 to-amber-600/10 border-amber-500/35 text-amber-200',
  'from-rose-500/20 to-rose-600/10 border-rose-500/35 text-rose-200',
  'from-cyan-500/20 to-cyan-600/10 border-cyan-500/35 text-cyan-200',
]

export function SpaceAnalyticsView(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  onDrillPrefix: (prefix: string) => void
  onJumpToObject: (key: string) => void
}) {
  const [report, setReport] = useState<SpaceAnalyticsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    if (!props.bucket) return
    setLoading(true)
    setError('')
    try {
      const data = await apiJson<SpaceAnalyticsReport>(
        `/api/analytics/space${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix, maxObjects: 5000 })}`,
      )
      setReport(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  useEffect(() => {
    void load()
  }, [load])

  if (loading && !report) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs opacity-60">
        <RefreshCw className="h-4 w-4 animate-spin" />
        Scanning object sizes, storage classes & hidden version waste...
      </div>
    )
  }

  if (error) {
    return <div className="p-4 text-xs text-rose-400">{error}</div>
  }

  if (!report) return null

  const maxHistCount = Math.max(1, ...report.sizeHistogram.map((h) => h.count))
  const segments = props.prefix.split('/').filter(Boolean)

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      {/* Header & Breadcrumb */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 text-[13px]">
          <button
            type="button"
            onClick={() => props.onDrillPrefix('')}
            className="font-semibold hover:text-sky-400"
          >
            {props.bucket}
          </button>
          {segments.map((seg, i) => {
            const p = `${segments.slice(0, i + 1).join('/')}/`
            return (
              <span key={p} className="flex items-center gap-1">
                <ChevronRight className="h-3.5 w-3.5 opacity-40" />
                <button
                  type="button"
                  onClick={() => props.onDrillPrefix(p)}
                  className="hover:text-sky-400"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {seg}
                </button>
              </span>
            )
          })}
          <span className="ml-2 font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
            ({report.scannedObjects.toLocaleString()} objects{report.truncated ? ' [sampled]' : ''})
          </span>
        </div>

        <button
          type="button"
          onClick={() => void load()}
          className="flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] hover:border-sky-500/50"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Rescan
        </button>
      </div>

      {/* KPI Row */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div
          className="rounded-xl border p-3.5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <div
            className="flex items-center justify-between text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>Actual / Billable Size</span>
            <HardDrive className="h-3.5 w-3.5 text-sky-400" />
          </div>
          <div className="mt-1.5 font-mono-num text-lg font-bold">
            {formatBytes(report.totalBytes)}
          </div>
          <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
            Billable: {formatBytes(report.totalBillableBytes)}
          </div>
        </div>

        <div
          className="rounded-xl border p-3.5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <div
            className="flex items-center justify-between text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>Est. Monthly Cost ({report.provider.toUpperCase()})</span>
            <DollarSign className="h-3.5 w-3.5 text-emerald-400" />
          </div>
          <div className="mt-1.5 font-mono-num text-lg font-bold text-emerald-400">
            ${report.estimatedMonthlyUsd.toFixed(4)}/mo
          </div>
          <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
            STD ${report.pricing.standardPerGbMonth}/GB · IA ${report.pricing.iaPerGbMonth}/GB
          </div>
        </div>

        <div
          className="rounded-xl border p-3.5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <div
            className="flex items-center justify-between text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>Small Files (&lt;128 KiB)</span>
            <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
          </div>
          <div className="mt-1.5 font-mono-num text-lg font-bold text-amber-400">
            {report.smallObjectCount.toLocaleString()}
          </div>
          <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
            IA min-size penalty: +{formatBytes(report.smallFileIaPenaltyBytes)}
          </div>
        </div>

        <div
          className="rounded-xl border p-3.5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <div
            className="flex items-center justify-between text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>Hidden Waste (Versions & MPU)</span>
            <Layers className="h-3.5 w-3.5 text-rose-400" />
          </div>
          <div className="mt-1.5 font-mono-num text-lg font-bold text-rose-400">
            {report.hiddenWaste.noncurrentVersionCount} old ·{' '}
            {report.hiddenWaste.incompleteMultipartCount} MPU
          </div>
          <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {report.hiddenWaste.deleteMarkerCount} delete marker(s) ·{' '}
            {formatBytes(report.hiddenWaste.noncurrentVersionBytes)}
          </div>
        </div>
      </div>

      {/* Interactive Prefix Treemap */}
      <div
        className="rounded-xl border p-4"
        style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
      >
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h3 className="text-[13px] font-semibold">Interactive Prefix Space Treemap</h3>
            <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              Click any folder tile to drill down into sub-prefixes and pinpoint cost hotspots
            </p>
          </div>
        </div>

        {report.treemap.length === 0 ? (
          <div className="py-8 text-center text-xs opacity-50">No objects under this prefix.</div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {report.treemap.map((node, i) => {
              const basis = Math.max(18, Math.min(100, Math.round(node.sharePct * 1.4)))
              const highSmallRatio =
                node.objectCount >= 5 && node.smallUnder128KiB / node.objectCount > 0.7
              const palette = highSmallRatio
                ? 'from-amber-500/25 to-rose-500/15 border-amber-500/45 text-amber-200'
                : TILE_PALETTE[i % TILE_PALETTE.length]!
              return (
                <button
                  key={node.prefix + node.name}
                  type="button"
                  onClick={() => node.isFolder && props.onDrillPrefix(node.prefix)}
                  style={{
                    flexBasis: `${basis}%`,
                    flexGrow: Math.max(1, Math.round(node.sharePct)),
                  }}
                  className={`group flex min-w-[165px] flex-col justify-between rounded-lg border bg-gradient-to-br p-3 text-left transition hover:brightness-110 ${palette} ${
                    node.isFolder ? 'cursor-pointer' : 'cursor-default'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="flex items-center gap-1.5 truncate font-semibold text-[12.5px]">
                      {node.isFolder && <Folder className="h-3.5 w-3.5 shrink-0" />}
                      <span className="truncate">{node.name}</span>
                    </span>
                    <span className="font-mono-num text-[11px] font-bold">{node.sharePct}%</span>
                  </div>
                  <div className="mt-2 flex items-end justify-between font-mono-num text-[11px] opacity-85">
                    <span>
                      {formatBytes(node.bytes)} · {node.objectCount} objs
                    </span>
                    {highSmallRatio && (
                      <span className="shrink-0 whitespace-nowrap rounded bg-amber-500/25 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                        SMALL FILES
                      </span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Histogram + Storage Classes */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div
          className="rounded-xl border p-4"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <h3 className="mb-3 text-[13px] font-semibold">Object Size Distribution</h3>
          <div className="space-y-2.5">
            {report.sizeHistogram.map((bucket) => {
              const pct = Math.round((bucket.count / maxHistCount) * 100)
              const isTrap = bucket.maxBytes !== null && bucket.maxBytes <= 128 * 1024
              return (
                <div key={bucket.label} className="space-y-1">
                  <div className="flex justify-between font-mono-num text-[11.5px]">
                    <span className={isTrap ? 'text-amber-400' : ''}>{bucket.label}</span>
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {bucket.count.toLocaleString()} objs ({formatBytes(bucket.bytes)})
                    </span>
                  </div>
                  <div
                    className="h-2 w-full overflow-hidden rounded-full"
                    style={{ backgroundColor: 'var(--bg-elevated)' }}
                  >
                    <div
                      className={`h-full rounded-full transition-all ${
                        isTrap ? 'bg-amber-400' : 'bg-sky-400'
                      }`}
                      style={{ width: `${bucket.count > 0 ? Math.max(3, pct) : 0}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        <div
          className="rounded-xl border p-4"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
        >
          <h3 className="mb-3 text-[13px] font-semibold">Storage Classes & Largest Objects</h3>
          <div className="mb-4 space-y-1.5">
            {report.storageClasses.map((sc) => (
              <div
                key={sc.storageClass}
                className="flex items-center justify-between rounded-md border px-2.5 py-1.5 font-mono-num text-[11.5px]"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <span className="font-semibold">{sc.storageClass}</span>
                <span>
                  {sc.count} objs · {formatBytes(sc.bytes)} ·{' '}
                  <strong className="text-emerald-400">
                    ${sc.estimatedMonthlyUsd.toFixed(4)}/mo
                  </strong>
                </span>
              </div>
            ))}
          </div>

          <div
            className="text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-muted)' }}
          >
            Top Largest Objects
          </div>
          <div className="mt-1.5 space-y-1">
            {report.topLargestObjects.slice(0, 6).map((obj) => (
              <button
                key={obj.key}
                type="button"
                onClick={() => props.onJumpToObject(obj.key)}
                className="flex w-full items-center justify-between rounded px-2 py-1 text-left font-mono-num text-[11.5px] transition hover:bg-white/[0.04]"
              >
                <span className="truncate pr-2 text-sky-400">{obj.key}</span>
                <span className="shrink-0">{formatBytes(obj.size)}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
