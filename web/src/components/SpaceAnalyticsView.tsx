import {
  AlertTriangle,
  BarChart3,
  ChevronRight,
  DollarSign,
  Folder,
  HardDrive,
  Layers,
  RefreshCw,
  Sparkles,
  Table2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, qs } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type { SpaceAnalyticsReport } from '../types'
import { LakehouseView } from './LakehouseView'

export function SpaceAnalyticsView(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  prefix: string
  refreshNonce?: number
  initialMode?: { mode: 'space' | 'lakehouse'; nonce: number } | null
  headerLeading?: ReactNode
  headerTrailing?: ReactNode
  onDrillPrefix: (prefix: string) => void
  onJumpToObject: (key: string) => void
  onAskCopilot?: (prompt: string) => void
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [mode, setMode] = useState<'space' | 'lakehouse'>(props.initialMode?.mode || 'space')
  const [lakehouseCount, setLakehouseCount] = useState<number | null>(null)
  const [report, setReport] = useState<SpaceAnalyticsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const loadSeqRef = useRef(0)
  const loadedScopeRef = useRef('')
  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const scopeKey = `${props.conn}\0${props.bucket}\0${props.prefix}`

  useEffect(() => {
    if (props.initialMode) setMode(props.initialMode.mode)
  }, [props.initialMode])

  const load = useCallback(async () => {
    if (!props.bucket) return
    const seq = ++loadSeqRef.current
    const targetScope = `${props.conn}\0${props.bucket}\0${props.prefix}`
    setLoading(true)
    setError('')
    try {
      const data = await apiJson<SpaceAnalyticsReport>(
        `/api/analytics/space${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix, maxObjects: 5000 })}`,
      )
      if (loadSeqRef.current !== seq) return
      loadedScopeRef.current = targetScope
      setReport(data)
    } catch (err) {
      if (loadSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (loadSeqRef.current === seq) setLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  // Clear stale analytics data immediately when location changes
  const prevScopeRef = useRef(scopeKey)
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return
    prevScopeRef.current = scopeKey
    loadSeqRef.current += 1
    loadedScopeRef.current = ''
    setLoading(false)
    setReport(null)
    setError('')
    setLakehouseCount(null)
  }, [scopeKey])

  // Load space analytics lazily only when space mode is active
  useEffect(() => {
    if (mode === 'space' && loadedScopeRef.current !== scopeKey) {
      void load()
    }
  }, [mode, scopeKey, load])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce > 0 && nextNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = nextNonce
      if (mode === 'space') void load()
    }
  }, [props.refreshNonce, mode, load])

  const segments = props.prefix.split('/').filter(Boolean)
  const objUnit = t(props.lang, 'objectsCount')
  const maxHistCount = report ? Math.max(1, ...report.sizeHistogram.map((h) => h.count)) : 1
  const hasSmallAlert = Boolean(report && report.smallObjectCount > 0)
  const hasWasteAlert = Boolean(
    report &&
      (report.hiddenWaste.noncurrentVersionCount > 0 ||
        report.hiddenWaste.incompleteMultipartCount > 0),
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Unified 52px Insights Header */}
      <header
        data-tauri-drag-region="deep"
        className="flex h-[52px] shrink-0 items-center justify-between gap-1.5 border-b px-3 sm:gap-3 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-1.5 text-[13.5px] sm:gap-2">
          {props.headerLeading}
          <div
            className="inline-flex shrink-0 items-center gap-0.5 rounded-xl p-1"
            style={{ backgroundColor: 'var(--bg-elevated)' }}
          >
            <button
              type="button"
              onClick={() => setMode('space')}
              className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-all sm:px-2.5 ${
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
              className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-all sm:px-2.5 ${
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

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {mode === 'space' && (
            <button
              type="button"
              onClick={() => void load()}
              title={t(props.lang, 'rescan')}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border px-2 py-1.5 text-[12px] font-medium sm:px-3"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{t(props.lang, 'rescan')}</span>
            </button>
          )}
          {props.headerTrailing}
        </div>
      </header>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
        {mode === 'lakehouse' ? (
          <LakehouseView
            embedded
            lang={props.lang}
            conn={props.conn}
            provider={props.provider}
            bucket={props.bucket}
            prefix={props.prefix}
            refreshNonce={props.refreshNonce}
            onCountChange={setLakehouseCount}
            onScanWholeBucket={props.prefix ? () => props.onDrillPrefix('') : undefined}
            onNotify={props.onNotify}
          />
        ) : loading && !report ? (
          <div className="space-y-5">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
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
          <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
            <AlertTriangle className="h-6 w-6 text-rose-500" />
            <div className="text-[13.5px] font-semibold text-rose-700 dark:text-rose-300">
              {props.lang === 'zh' ? '空间分析失败' : 'Space analytics failed'}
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
        ) : report ? (
          <div className="space-y-5">
            {/* Serene KPI Row — monochrome chrome, signal color reserved strictly for anomalies */}
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
              <div className="surface-card rounded-2xl p-4">
                <div
                  className="flex items-center justify-between text-[11.5px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>{t(props.lang, 'actualBillable')}</span>
                  <span
                    className="rounded-lg p-1.5"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      color: 'var(--text-secondary)',
                    }}
                  >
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
                  <span
                    className="rounded-lg p-1.5"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <DollarSign className="h-3.5 w-3.5" />
                  </span>
                </div>
                <div className="mt-2 font-mono-num text-xl font-semibold tracking-tight">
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
                  <span
                    className={`rounded-lg p-1.5 ${
                      hasSmallAlert ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400' : ''
                    }`}
                    style={
                      hasSmallAlert
                        ? undefined
                        : { backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }
                    }
                  >
                    <AlertTriangle className="h-3.5 w-3.5" />
                  </span>
                </div>
                <div
                  className={`mt-2 font-mono-num text-xl font-semibold tracking-tight ${
                    hasSmallAlert ? 'text-amber-600 dark:text-amber-400' : ''
                  }`}
                >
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
                  <span
                    className={`rounded-lg p-1.5 ${
                      hasWasteAlert ? 'bg-rose-500/12 text-rose-600 dark:text-rose-400' : ''
                    }`}
                    style={
                      hasWasteAlert
                        ? undefined
                        : { backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }
                    }
                  >
                    <Layers className="h-3.5 w-3.5" />
                  </span>
                </div>
                <div
                  className={`mt-2 font-mono-num text-xl font-semibold tracking-tight ${
                    hasWasteAlert ? 'text-rose-600 dark:text-rose-400' : ''
                  }`}
                >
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

            {/* Restrained Proportional Prefix Treemap */}
            <div className="surface-card rounded-2xl p-5">
              <div className="mb-3.5 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-[13.5px] font-semibold tracking-tight">
                    {t(props.lang, 'treemapTitle')}
                  </h3>
                  <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t(props.lang, 'treemapSubtitle')}
                  </p>
                </div>
                {props.onAskCopilot && (hasSmallAlert || hasWasteAlert) && (
                  <button
                    type="button"
                    onClick={() =>
                      props.onAskCopilot?.(
                        props.lang === 'zh'
                          ? `请结合当前桶 ${props.bucket}${props.prefix ? `/${props.prefix}` : ''} 的空间统计（${report.smallObjectCount} 个小文件，低频计费膨胀 +${formatBytes(report.smallFileIaPenaltyBytes)}，${report.hiddenWaste.noncurrentVersionCount} 个历史旧版，${report.hiddenWaste.incompleteMultipartCount} 个未完成分片），给出 Top 3 可直接落地的降本与生命周期优化方案。`
                          : `Based on ${props.bucket}${props.prefix ? `/${props.prefix}` : ''} analytics (${report.smallObjectCount} small files with +${formatBytes(report.smallFileIaPenaltyBytes)} IA billing penalty, ${report.hiddenWaste.noncurrentVersionCount} noncurrent versions, ${report.hiddenWaste.incompleteMultipartCount} incomplete MPUs), recommend the top 3 concrete cost-saving lifecycle actions.`,
                      )
                    }
                    className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium text-indigo-600 hover:border-indigo-500/40 dark:text-indigo-400"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {props.lang === 'zh' ? 'AI 降本建议' : 'AI Cost Plan'}
                  </button>
                )}
              </div>

              {report.treemap.length === 0 ? (
                <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  {t(props.lang, 'noObjectsInPrefix')}
                </div>
              ) : (
                <div className="flex flex-wrap gap-2.5">
                  {report.treemap.map((node) => {
                    const basis = Math.max(18, Math.min(100, Math.round(node.sharePct * 1.4)))
                    const highSmallRatio =
                      node.objectCount >= 5 && node.smallUnder128KiB / node.objectCount > 0.7
                    const barWidth = Math.max(4, Math.min(100, node.sharePct))
                    return (
                      <button
                        key={node.prefix + node.name}
                        type="button"
                        onClick={() => node.isFolder && props.onDrillPrefix(node.prefix)}
                        style={{
                          flexBasis: `${basis}%`,
                          flexGrow: Math.max(1, Math.round(node.sharePct)),
                          borderColor: highSmallRatio ? undefined : 'var(--border-subtle)',
                          backgroundColor: highSmallRatio ? undefined : 'var(--bg-canvas)',
                        }}
                        className={`group relative flex min-w-[175px] flex-col justify-between overflow-hidden rounded-xl border p-3.5 text-left transition-all duration-150 ${
                          highSmallRatio
                            ? 'border-amber-500/35 bg-amber-500/[0.06] hover:border-amber-500/55'
                            : 'hover:border-indigo-500/40'
                        } ${
                          node.isFolder
                            ? 'cursor-pointer hover:-translate-y-0.5 hover:shadow-sm'
                            : 'cursor-default'
                        }`}
                      >
                        {/* Top proportional hairline */}
                        <span
                          className={`absolute top-0 left-0 h-[2px] transition-all ${
                            highSmallRatio
                              ? 'bg-amber-500/80'
                              : 'bg-indigo-500/55 group-hover:bg-indigo-500'
                          }`}
                          style={{ width: `${barWidth}%` }}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 truncate font-semibold text-[12.5px]">
                            {node.isFolder && (
                              <Folder
                                className={`h-3.5 w-3.5 shrink-0 ${
                                  highSmallRatio
                                    ? 'text-amber-600 dark:text-amber-400'
                                    : 'text-indigo-500/80 dark:text-indigo-400/85'
                                }`}
                              />
                            )}
                            <span className="truncate">{node.name}</span>
                          </span>
                          <span
                            className={`font-mono-num text-[11.5px] font-semibold ${
                              highSmallRatio
                                ? 'text-amber-700 dark:text-amber-300'
                                : 'text-indigo-600 dark:text-indigo-400'
                            }`}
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
                          className="h-1.5 w-full overflow-hidden rounded-full"
                          style={{ backgroundColor: 'var(--bg-elevated)' }}
                        >
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${
                              isTrap ? 'bg-amber-500/85' : 'bg-indigo-500/80'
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
                        <strong style={{ color: 'var(--text-primary)' }}>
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
