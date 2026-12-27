import {
  AlertTriangle,
  BarChart3,
  ChevronRight,
  DollarSign,
  Folder,
  HardDrive,
  Layers,
  RefreshCw,
  Table2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { apiJson, qs } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type { SpaceAnalyticsReport } from '../types'
import { LakehouseView } from './LakehouseView'

const TILE_PALETTE = [
  {
    card: 'from-indigo-500/[0.11] to-indigo-500/[0.03] border-indigo-500/25 hover:border-indigo-500/45',
    badge: 'text-indigo-700 dark:text-indigo-300',
    icon: 'text-indigo-600 dark:text-indigo-400',
  },
  {
    card: 'from-violet-500/[0.11] to-violet-500/[0.03] border-violet-500/25 hover:border-violet-500/45',
    badge: 'text-violet-700 dark:text-violet-300',
    icon: 'text-violet-600 dark:text-violet-400',
  },
  {
    card: 'from-emerald-500/[0.11] to-emerald-500/[0.03] border-emerald-500/25 hover:border-emerald-500/45',
    badge: 'text-emerald-700 dark:text-emerald-300',
    icon: 'text-emerald-600 dark:text-emerald-400',
  },
  {
    card: 'from-sky-500/[0.11] to-sky-500/[0.03] border-sky-500/25 hover:border-sky-500/45',
    badge: 'text-sky-700 dark:text-sky-300',
    icon: 'text-sky-600 dark:text-sky-400',
  },
  {
    card: 'from-rose-500/[0.11] to-rose-500/[0.03] border-rose-500/25 hover:border-rose-500/45',
    badge: 'text-rose-700 dark:text-rose-300',
    icon: 'text-rose-600 dark:text-rose-400',
  },
  {
    card: 'from-teal-500/[0.11] to-teal-500/[0.03] border-teal-500/25 hover:border-teal-500/45',
    badge: 'text-teal-700 dark:text-teal-300',
    icon: 'text-teal-600 dark:text-teal-400',
  },
]

export function SpaceAnalyticsView(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  initialMode?: { mode: 'space' | 'lakehouse'; nonce: number } | null
  headerLeading?: ReactNode
  headerTrailing?: ReactNode
  onDrillPrefix: (prefix: string) => void
  onJumpToObject: (key: string) => void
  onNotify?: (msg: string) => void
}) {
  const [mode, setMode] = useState<'space' | 'lakehouse'>('space')
  const [lakehouseCount, setLakehouseCount] = useState<number | null>(null)
  const [report, setReport] = useState<SpaceAnalyticsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (props.initialMode) setMode(props.initialMode.mode)
  }, [props.initialMode])

  const load = useCallback(async () => {
    if (!props.bucket) return
    setLoading(true)
    setError('')
    setLakehouseCount(null)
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

  const segments = props.prefix.split('/').filter(Boolean)
  const objUnit = t(props.lang, 'objectsCount')
  const maxHistCount = report ? Math.max(1, ...report.sizeHistogram.map((h) => h.count)) : 1

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Unified 52px Insights Header */}
      <header
        data-tauri-drag-region
        className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
          {props.headerLeading}
          <div
            className="inline-flex shrink-0 items-center gap-0.5 rounded-xl p-1"
            style={{ backgroundColor: 'var(--bg-elevated)' }}
          >
            <button
              type="button"
              onClick={() => setMode('space')}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition-all ${
                mode === 'space' ? 'shadow-xs' : 'opacity-70 hover:opacity-100'
              }`}
              style={{
                backgroundColor: mode === 'space' ? 'var(--bg-panel)' : 'transparent',
                color: mode === 'space' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              <BarChart3
                className={`h-3.5 w-3.5 ${mode === 'space' ? 'text-indigo-600 dark:text-indigo-400' : ''}`}
              />
              {t(props.lang, 'analytics')}
            </button>
            <button
              type="button"
              onClick={() => setMode('lakehouse')}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition-all ${
                mode === 'lakehouse' ? 'shadow-xs' : 'opacity-70 hover:opacity-100'
              }`}
              style={{
                backgroundColor: mode === 'lakehouse' ? 'var(--bg-panel)' : 'transparent',
                color: mode === 'lakehouse' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              <Table2
                className={`h-3.5 w-3.5 ${mode === 'lakehouse' ? 'text-indigo-600 dark:text-indigo-400' : ''}`}
              />
              {t(props.lang, 'lakehouse')}
              {lakehouseCount !== null && lakehouseCount > 0 && (
                <span className="rounded-full bg-indigo-500/15 px-1.5 font-mono-num text-[10px] font-semibold text-indigo-600 dark:text-indigo-300">
                  {lakehouseCount}
                </span>
              )}
            </button>
          </div>

          <div className="hidden min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap sm:flex">
            <button
              type="button"
              onClick={() => props.onDrillPrefix('')}
              className="btn-ghost shrink-0 rounded-lg px-2 py-1 text-[13px] font-semibold tracking-[-0.015em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {props.bucket}
            </button>
            {segments.map((seg, i) => {
              const p = `${segments.slice(0, i + 1).join('/')}/`
              return (
                <span key={p} className="flex min-w-0 items-center gap-0.5">
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-30" />
                  <button
                    type="button"
                    onClick={() => props.onDrillPrefix(p)}
                    className="btn-ghost truncate rounded-lg px-1.5 py-1 text-[13px] font-medium"
                  >
                    {seg}
                  </button>
                </span>
              )
            })}
            {mode === 'space' && report && (
              <span
                className="ml-1.5 shrink-0 rounded-full px-2 py-0.5 font-mono-num text-[11px]"
                style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
              >
                {report.scannedObjects.toLocaleString()} {objUnit}
                {report.truncated ? (props.lang === 'zh' ? ' · 抽样' : ' · sampled') : ''}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {mode === 'space' && (
            <button
              type="button"
              onClick={() => void load()}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {t(props.lang, 'rescan')}
            </button>
          )}
          {props.headerTrailing}
        </div>
      </header>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        {mode === 'lakehouse' ? (
          <LakehouseView
            embedded
            lang={props.lang}
            conn={props.conn}
            bucket={props.bucket}
            prefix=""
            onCountChange={setLakehouseCount}
            onNotify={(m) => props.onNotify?.(m)}
          />
        ) : loading && !report ? (
          <div className="space-y-5">
            <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
              {[0, 1, 2, 3].map((k) => (
                <div key={k} className="surface-card space-y-3 rounded-2xl p-4">
                  <div className="h-3 w-24 animate-pulse rounded bg-current opacity-10" />
                  <div className="h-6 w-28 animate-pulse rounded bg-current opacity-15" />
                  <div className="h-2.5 w-32 animate-pulse rounded bg-current opacity-8" />
                </div>
              ))}
            </div>
            <div className="surface-card h-56 animate-pulse rounded-2xl opacity-60" />
          </div>
        ) : error ? (
          <div className="text-xs text-rose-600 dark:text-rose-400">{error}</div>
        ) : report ? (
          <div className="space-y-5">
            {/* KPI Row */}
            <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
              <div className="surface-card rounded-2xl p-4">
                <div
                  className="flex items-center justify-between text-[11.5px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>{t(props.lang, 'actualBillable')}</span>
                  <span className="rounded-lg bg-indigo-500/10 p-1.5 text-indigo-600 dark:text-indigo-400">
                    <HardDrive className="h-3.5 w-3.5" />
                  </span>
                </div>
                <div className="mt-2 font-mono-num text-xl font-semibold tracking-tight">
                  {formatBytes(report.totalBytes)}
                </div>
                <div
                  className="mt-0.5 font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t(props.lang, 'billable')}: {formatBytes(report.totalBillableBytes)}
                </div>
              </div>

              <div className="surface-card rounded-2xl p-4">
                <div
                  className="flex items-center justify-between text-[11.5px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>
                    {t(props.lang, 'estMonthlyCost')} ({report.provider.toUpperCase()})
                  </span>
                  <span className="rounded-lg bg-emerald-500/10 p-1.5 text-emerald-600 dark:text-emerald-400">
                    <DollarSign className="h-3.5 w-3.5" />
                  </span>
                </div>
                <div className="mt-2 font-mono-num text-xl font-semibold tracking-tight text-emerald-600 dark:text-emerald-400">
                  ${report.estimatedMonthlyUsd.toFixed(4)}/mo
                </div>
                <div
                  className="mt-0.5 font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  STD ${report.pricing.standardPerGbMonth}/GB · IA ${report.pricing.iaPerGbMonth}/GB
                </div>
              </div>

              <div className="surface-card rounded-2xl p-4">
                <div
                  className="flex items-center justify-between text-[11.5px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>{t(props.lang, 'smallFiles')}</span>
                  <span className="rounded-lg bg-amber-500/10 p-1.5 text-amber-600 dark:text-amber-400">
                    <AlertTriangle className="h-3.5 w-3.5" />
                  </span>
                </div>
                <div className="mt-2 font-mono-num text-xl font-semibold tracking-tight text-amber-600 dark:text-amber-400">
                  {report.smallObjectCount.toLocaleString()}
                </div>
                <div
                  className="mt-0.5 font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t(props.lang, 'iaPenalty')}: +{formatBytes(report.smallFileIaPenaltyBytes)}
                </div>
              </div>

              <div className="surface-card rounded-2xl p-4">
                <div
                  className="flex items-center justify-between text-[11.5px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>{t(props.lang, 'hiddenWaste')}</span>
                  <span className="rounded-lg bg-rose-500/10 p-1.5 text-rose-600 dark:text-rose-400">
                    <Layers className="h-3.5 w-3.5" />
                  </span>
                </div>
                <div className="mt-2 font-mono-num text-xl font-semibold tracking-tight text-rose-600 dark:text-rose-400">
                  {report.hiddenWaste.noncurrentVersionCount} {props.lang === 'zh' ? '旧版' : 'old'}{' '}
                  · {report.hiddenWaste.incompleteMultipartCount} MPU
                </div>
                <div
                  className="mt-0.5 font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {report.hiddenWaste.deleteMarkerCount}{' '}
                  {props.lang === 'zh' ? '删除标记' : 'delete marker(s)'} ·{' '}
                  {formatBytes(report.hiddenWaste.noncurrentVersionBytes)}
                </div>
              </div>
            </div>

            {/* Interactive Prefix Treemap */}
            <div className="surface-card rounded-2xl p-5">
              <div className="mb-3.5">
                <h3 className="text-[13.5px] font-semibold tracking-tight">
                  {t(props.lang, 'treemapTitle')}
                </h3>
                <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {t(props.lang, 'treemapSubtitle')}
                </p>
              </div>

              {report.treemap.length === 0 ? (
                <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  {t(props.lang, 'noObjectsInPrefix')}
                </div>
              ) : (
                <div className="flex flex-wrap gap-2.5">
                  {report.treemap.map((node, i) => {
                    const basis = Math.max(18, Math.min(100, Math.round(node.sharePct * 1.4)))
                    const highSmallRatio =
                      node.objectCount >= 5 && node.smallUnder128KiB / node.objectCount > 0.7
                    const palette = highSmallRatio
                      ? {
                          card: 'from-amber-500/[0.15] to-rose-500/[0.06] border-amber-500/35 hover:border-amber-500/55',
                          badge: 'text-amber-700 dark:text-amber-300',
                          icon: 'text-amber-600 dark:text-amber-400',
                        }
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
                        className={`group flex min-w-[175px] flex-col justify-between rounded-xl border bg-gradient-to-br p-3.5 text-left transition-all duration-150 ${palette.card} ${
                          node.isFolder
                            ? 'cursor-pointer hover:-translate-y-0.5 hover:shadow-md'
                            : 'cursor-default'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 truncate font-semibold text-[12.5px] text-slate-900 dark:text-slate-100">
                            {node.isFolder && (
                              <Folder className={`h-3.5 w-3.5 shrink-0 ${palette.icon}`} />
                            )}
                            <span className="truncate">{node.name}</span>
                          </span>
                          <span
                            className={`font-mono-num text-[11.5px] font-semibold ${palette.badge}`}
                          >
                            {node.sharePct}%
                          </span>
                        </div>
                        <div
                          className="mt-2.5 flex items-end justify-between gap-2 font-mono-num text-[11px]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          <span>
                            {formatBytes(node.bytes)} · {node.objectCount} {objUnit}
                          </span>
                          {highSmallRatio && (
                            <span className="shrink-0 whitespace-nowrap rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                              {t(props.lang, 'smallFilesTag')}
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
              <div className="surface-card rounded-2xl p-5">
                <h3 className="mb-3.5 text-[13.5px] font-semibold tracking-tight">
                  {t(props.lang, 'sizeDistribution')}
                </h3>
                <div className="space-y-3">
                  {report.sizeHistogram.map((bucket) => {
                    const pct = Math.round((bucket.count / maxHistCount) * 100)
                    const isTrap = bucket.maxBytes !== null && bucket.maxBytes <= 128 * 1024
                    return (
                      <div key={bucket.label} className="space-y-1.5">
                        <div className="flex justify-between font-mono-num text-[11.5px]">
                          <span
                            className={
                              isTrap
                                ? 'font-medium text-amber-700 dark:text-amber-300'
                                : 'font-medium'
                            }
                          >
                            {bucket.label}
                          </span>
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {bucket.count.toLocaleString()} {objUnit} ({formatBytes(bucket.bytes)})
                          </span>
                        </div>
                        <div
                          className="h-2 w-full overflow-hidden rounded-full"
                          style={{ backgroundColor: 'var(--bg-elevated)' }}
                        >
                          <div
                            className={`h-full rounded-full bg-gradient-to-r transition-all duration-300 ${
                              isTrap
                                ? 'from-amber-500 to-amber-400'
                                : 'from-indigo-500 to-indigo-400'
                            }`}
                            style={{ width: `${bucket.count > 0 ? Math.max(3, pct) : 0}%` }}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div className="surface-card rounded-2xl p-5">
                <h3 className="mb-3.5 text-[13.5px] font-semibold tracking-tight">
                  {t(props.lang, 'storageClassesAndLargest')}
                </h3>
                <div className="mb-5 space-y-2">
                  {report.storageClasses.map((sc) => (
                    <div
                      key={sc.storageClass}
                      className="flex items-center justify-between rounded-xl border px-3 py-2 font-mono-num text-[11.5px]"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <span className="font-semibold">{sc.storageClass}</span>
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {sc.count} {objUnit} · {formatBytes(sc.bytes)} ·{' '}
                        <strong className="text-emerald-600 dark:text-emerald-400">
                          ${sc.estimatedMonthlyUsd.toFixed(4)}/mo
                        </strong>
                      </span>
                    </div>
                  ))}
                </div>

                <div
                  className="text-[10.5px] font-semibold uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t(props.lang, 'topLargest')}
                </div>
                <div className="mt-2 space-y-0.5">
                  {report.topLargestObjects.slice(0, 6).map((obj) => (
                    <button
                      key={obj.key}
                      type="button"
                      onClick={() => props.onJumpToObject(obj.key)}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-mono-num text-[11.5px] transition hover:bg-black/[0.035] dark:hover:bg-white/[0.04]"
                    >
                      <span className="truncate pr-3 text-indigo-600 dark:text-indigo-400">
                        {obj.key}
                      </span>
                      <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                        {formatBytes(obj.size)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
