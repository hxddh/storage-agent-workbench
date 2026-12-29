import {
  AlertTriangle,
  BarChart3,
  ChevronRight,
  DollarSign,
  FileSpreadsheet,
  Folder,
  HardDrive,
  Layers,
  RefreshCw,
  Sparkles,
  Square,
  Table2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, qs } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type { DiscoveredInventoryRef, ReadState, SpaceAnalyticsReport } from '../types'
import { LakehouseView } from './LakehouseView'

export function SpaceAnalyticsView(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  prefix: string
  refreshNonce?: number
  initialMode?: { mode: 'space' | 'lakehouse'; nonce: number } | null
  initialInventory?: { bucket: string; manifestKey: string | null; nonce: number } | null
  onConsumeInitialInventory?: () => void
  headerLeading?: ReactNode
  headerTrailing?: ReactNode
  onDrillPrefix: (prefix: string) => void
  onJumpToObject: (key: string) => void
  onAskCopilot?: (prompt: string) => void
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [mode, setMode] = useState<'space' | 'lakehouse'>(props.initialMode?.mode || 'space')
  const [scanDepth, setScanDepth] = useState<'quick' | 'standard' | 'deep'>('quick')
  const [activeInventory, setActiveInventory] = useState<{
    bucket: string
    manifestKey: string
    sourceBucketScope: string
  } | null>(null)
  const [customInvOpen, setCustomInvOpen] = useState(false)
  const [customInvKey, setCustomInvKey] = useState('')
  const [lakehouseCount, setLakehouseCount] = useState<number | null>(null)
  const [lakehouseRescanNonce, setLakehouseRescanNonce] = useState(0)
  const [report, setReport] = useState<SpaceAnalyticsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [error, setError] = useState('')

  const loadSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const loadedScopeRef = useRef('')
  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const handledInventoryNonceRef = useRef(0)
  const pendingInvKeyRef = useRef<string | null>(null)
  const bucketScopeKey = `${props.conn}\0${props.bucket}`
  const bucketScopeKeyRef = useRef(bucketScopeKey)
  bucketScopeKeyRef.current = bucketScopeKey
  const onConsumeInventoryRef = useRef(props.onConsumeInitialInventory)
  onConsumeInventoryRef.current = props.onConsumeInitialInventory
  const effectiveInventory =
    activeInventory && activeInventory.sourceBucketScope === bucketScopeKey ? activeInventory : null
  const invKey = effectiveInventory
    ? `${effectiveInventory.bucket}\0${effectiveInventory.manifestKey}`
    : ''
  const scopeKey = `${props.conn}\0${props.bucket}\0${props.prefix}\0${scanDepth}\0${invKey}`
  const zh = props.lang === 'zh'

  useEffect(() => {
    if (props.initialMode) setMode(props.initialMode.mode)
  }, [props.initialMode])

  const load = useCallback(
    async (force = false) => {
      if (!props.bucket) return
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      const seq = ++loadSeqRef.current
      const targetScope = scopeKey
      setLoading(true)
      setStopped(false)
      setError('')
      try {
        const data = effectiveInventory
          ? await apiJson<SpaceAnalyticsReport>(
              `/api/analytics/inventory${qs({
                conn: props.conn,
                bucket: props.bucket,
                inventoryBucket:
                  effectiveInventory.bucket !== props.bucket
                    ? effectiveInventory.bucket
                    : undefined,
                key: effectiveInventory.manifestKey,
                prefix: props.prefix,
                force: force ? 1 : undefined,
              })}`,
              { signal: ac.signal },
            )
          : await apiJson<SpaceAnalyticsReport>(
              `/api/analytics/space${qs({
                conn: props.conn,
                bucket: props.bucket,
                prefix: props.prefix,
                mode: scanDepth,
                force: force ? 1 : undefined,
              })}`,
              { signal: ac.signal },
            )
        if (loadSeqRef.current !== seq) return
        loadedScopeRef.current = targetScope
        setReport(data)
      } catch (err) {
        if (loadSeqRef.current !== seq) return
        if (
          ac.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return
        }
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (loadSeqRef.current === seq) setLoading(false)
      }
    },
    [props.conn, props.bucket, props.prefix, scanDepth, effectiveInventory, scopeKey],
  )

  // Reset inventory selection when switching connection/bucket (MUST run before applying external initialInventory)
  const prevBucketScopeRef = useRef(bucketScopeKey)
  useEffect(() => {
    if (prevBucketScopeRef.current === bucketScopeKey) return
    prevBucketScopeRef.current = bucketScopeKey
    setActiveInventory(null)
    setCustomInvOpen(false)
    setCustomInvKey('')
    setLakehouseCount(null)
  }, [bucketScopeKey])

  // Apply external 0-LIST inventory selection (or explicit live-scan reset when manifestKey is null)
  useEffect(() => {
    const req = props.initialInventory
    if (!req || req.nonce === handledInventoryNonceRef.current) return
    handledInventoryNonceRef.current = req.nonce
    if (req.manifestKey === null) {
      if (effectiveInventory !== null) {
        pendingInvKeyRef.current = ''
      }
      setMode('space')
      setActiveInventory(null)
      onConsumeInventoryRef.current?.()
      return
    }
    const nextInv = {
      bucket: req.bucket,
      manifestKey: req.manifestKey,
      sourceBucketScope: bucketScopeKeyRef.current,
    }
    const alreadySame =
      effectiveInventory?.bucket === nextInv.bucket &&
      effectiveInventory?.manifestKey === nextInv.manifestKey &&
      effectiveInventory?.sourceBucketScope === nextInv.sourceBucketScope
    if (!alreadySame) {
      pendingInvKeyRef.current = `${nextInv.bucket}\0${nextInv.manifestKey}`
    }
    setMode('space')
    setActiveInventory(nextInv)
    onConsumeInventoryRef.current?.()
  }, [props.initialInventory, effectiveInventory])

  // Clear stale analytics data immediately when location or mode changes
  const prevScopeRef = useRef(scopeKey)
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return
    prevScopeRef.current = scopeKey
    abortRef.current?.abort()
    loadSeqRef.current += 1
    loadedScopeRef.current = ''
    setLoading(false)
    setStopped(false)
    setReport(null)
    setError('')
  }, [scopeKey])

  // Load space analytics lazily only when space mode is active; abort immediately when switching to Lakehouse
  useEffect(() => {
    if (mode !== 'space') {
      pendingInvKeyRef.current = null
      abortRef.current?.abort()
      setLoading(false)
      return
    }
    if (pendingInvKeyRef.current !== null) {
      if (invKey !== pendingInvKeyRef.current) return
      pendingInvKeyRef.current = null
    }
    if (loadedScopeRef.current !== scopeKey) {
      void load(false)
    }
    return () => {
      abortRef.current?.abort()
    }
  }, [mode, scopeKey, invKey, load])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce > 0 && nextNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = nextNonce
      if (mode === 'space') {
        void load(true)
      } else {
        loadedScopeRef.current = ''
      }
    }
  }, [props.refreshNonce, mode, load])

  const stopScan = () => {
    abortRef.current?.abort()
    loadSeqRef.current += 1
    setLoading(false)
    setStopped(true)
  }

  const runInventory = (inv: DiscoveredInventoryRef) => {
    setActiveInventory({
      bucket: inv.bucket,
      manifestKey: inv.manifestKey,
      sourceBucketScope: bucketScopeKey,
    })
    setCustomInvOpen(false)
  }

  const segments = props.prefix.split('/').filter(Boolean)
  const objUnit = t(props.lang, 'objectsCount')
  const maxHistCount = report ? Math.max(1, ...report.sizeHistogram.map((h) => h.count)) : 1
  const hasSmallAlert = Boolean(report && report.smallObjectCount > 0)
  const hasWasteAlert = Boolean(
    report &&
      ((report.hiddenWaste.noncurrentVersionCount ?? 0) > 0 ||
        (report.hiddenWaste.incompleteMultipartCount ?? 0) > 0),
  )
  /** A count with its certainty: "12", "at least 12", or why it is unknown. */
  const wasteCount = (state: ReadState, count: number | undefined) => {
    if (state === 'unreadable' || count === undefined) {
      return t(props.lang, report?.coverage === 'inventory' ? 'notInInventory' : 'unreadable')
    }
    const n = count.toLocaleString()
    return state === 'partial' ? `${t(props.lang, 'atLeast')} ${n}` : n
  }
  const formatMonthlyCost = (usd: number) => {
    if (usd <= 0) return '$0.00/mo'
    if (usd < 0.01) return '< $0.01/mo'
    return `$${usd.toFixed(2)}/mo`
  }

  const coverage = report?.coverage
  const discoveredInvs = report?.discoveredInventories || []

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
                className="ml-1.5 shrink-0 font-mono-num text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {report.scannedObjects.toLocaleString()} {objUnit}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {mode === 'space' && !effectiveInventory && (
            <select
              aria-label={zh ? '扫描档位' : 'Scan tier'}
              value={scanDepth}
              onChange={(e) => setScanDepth(e.target.value as 'quick' | 'standard' | 'deep')}
              className="rounded-xl border px-2 py-1.5 text-[11.5px] font-medium outline-none"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-canvas)',
                color: 'var(--text-secondary)',
              }}
            >
              <option value="quick">{zh ? '快速' : 'Quick'}</option>
              <option value="standard">{zh ? '标准' : 'Standard'}</option>
              <option value="deep">{zh ? '深度' : 'Deep'}</option>
            </select>
          )}
          {mode === 'space' && loading ? (
            <button
              type="button"
              onClick={stopScan}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border border-rose-500/30 px-2.5 py-1.5 text-[12px] font-medium text-rose-600 dark:text-rose-400"
            >
              <Square className="h-3 w-3 fill-current" />
              <span className="hidden sm:inline">{zh ? '停止' : 'Stop'}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (mode === 'space') void load(true)
                else setLakehouseRescanNonce((n) => n + 1)
              }}
              title={t(props.lang, 'rescan')}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border px-2 py-1.5 text-[12px] font-medium sm:px-3"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${mode === 'space' && loading ? 'animate-spin' : ''}`}
              />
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
            refreshNonce={(props.refreshNonce ?? 0) + lakehouseRescanNonce}
            onCountChange={setLakehouseCount}
            onScanWholeBucket={props.prefix ? () => props.onDrillPrefix('') : undefined}
            onAskCopilot={props.onAskCopilot}
            onNotify={props.onNotify}
          />
        ) : loading && !report ? (
          <div className="space-y-5">
            <div
              className="surface-card grid grid-cols-2 divide-x rounded-2xl lg:grid-cols-4"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {[0, 1, 2, 3].map((k) => (
                <div
                  key={k}
                  className="space-y-2.5 p-4"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <div className="h-3 w-20 animate-pulse rounded bg-current opacity-10" />
                  <div className="h-6 w-24 animate-pulse rounded bg-current opacity-15" />
                  <div className="h-2.5 w-28 animate-pulse rounded bg-current opacity-8" />
                </div>
              ))}
            </div>
            <div className="surface-card h-56 animate-pulse rounded-2xl opacity-60" />
          </div>
        ) : error ? (
          <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
            <AlertTriangle className="h-6 w-6 text-rose-500" />
            <div className="text-[13.5px] font-semibold text-rose-700 dark:text-rose-300">
              {zh ? '空间分析失败' : 'Space analytics failed'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
              {error}
            </div>
            <div className="flex items-center gap-2">
              {effectiveInventory && (
                <button
                  type="button"
                  onClick={() => setActiveInventory(null)}
                  className="btn-ghost rounded-xl border px-3 py-1.5 text-xs font-medium"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  {zh ? '返回实时扫描' : 'Back to live scan'}
                </button>
              )}
              <button
                type="button"
                onClick={() => void load(true)}
                className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-medium"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {zh ? '重试扫描' : 'Retry scan'}
              </button>
            </div>
          </div>
        ) : report ? (
          <div className="space-y-4">
            {/* Compact Confidence, Cost Telemetry & Zero-LIST Inventory Bar */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-[11.5px]"
              style={{
                borderColor:
                  coverage === 'stratified-sample'
                    ? 'rgba(245, 158, 11, 0.35)'
                    : 'var(--border-subtle)',
                backgroundColor:
                  coverage === 'stratified-sample'
                    ? 'rgba(245, 158, 11, 0.06)'
                    : 'var(--bg-elevated)',
              }}
            >
              <div className="flex flex-wrap items-center gap-2">
                {coverage === 'inventory' ? (
                  <span className="inline-flex items-center gap-1 rounded-md bg-violet-500/14 px-2 py-0.5 font-semibold text-violet-700 dark:text-violet-300">
                    <FileSpreadsheet className="h-3 w-3" />
                    {zh ? '离线清单 · 0 LIST' : 'Offline Inventory · 0 LIST'}
                  </span>
                ) : coverage === 'provider-stat' ? (
                  <span className="rounded-md bg-indigo-500/14 px-2 py-0.5 font-semibold text-indigo-700 dark:text-indigo-300">
                    {report.truncated
                      ? zh
                        ? '云原生精确总额 · 明细为分层抽样'
                        : 'Cloud Native Stat (O(1)) · Sampled Breakdown'
                      : zh
                        ? '云原生精确统计 (O(1))'
                        : 'Cloud Native Stat (O(1))'}
                  </span>
                ) : coverage === 'stratified-sample' ? (
                  <span className="rounded-md bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-800 dark:text-amber-300">
                    {zh ? '分层抽样（非全桶总额）' : 'Stratified Sample (Not Full Bucket Total)'}
                  </span>
                ) : coverage === 'objects-only' ? (
                  <span className="rounded-md bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-800 dark:text-amber-300">
                    {t(props.lang, 'objectsOnly')}
                  </span>
                ) : (
                  <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                    {zh ? '精确全量' : 'Exact'}
                  </span>
                )}

                <span
                  className="break-all font-mono-num"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {coverage === 'inventory' && report.inventorySource
                    ? `${report.inventorySource.manifestKey} · ${report.inventorySource.rowsProcessed.toLocaleString()} ${zh ? '行' : 'rows'}`
                    : report.totalTopLevelFolders
                      ? zh
                        ? `已覆盖 ${report.sampledFolders ?? report.totalTopLevelFolders}/${report.totalTopLevelFolders} 个一级目录`
                        : `${report.sampledFolders ?? report.totalTopLevelFolders}/${report.totalTopLevelFolders} top-level folders`
                      : `${report.scannedObjects.toLocaleString()} ${objUnit}`}
                </span>

                {report.apiCost && (
                  <span
                    className="font-mono-num text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    · {report.apiCost.listCalls} LIST · {report.apiCost.getCalls} GET ·{' '}
                    {report.apiCost.elapsedMs}ms
                  </span>
                )}
                {report.cached && (
                  <span className="rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    {zh ? '缓存' : 'cached'}
                  </span>
                )}
                {coverage === 'inventory' && report.truncated && (
                  <span className="rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                    {t(props.lang, 'inventoryPartial')}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {effectiveInventory ? (
                  <button
                    type="button"
                    onClick={() => setActiveInventory(null)}
                    className="btn-ghost rounded-lg border px-2 py-0.5 text-[11px] font-medium"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {zh ? '返回实时扫描' : 'Back to Live Scan'}
                  </button>
                ) : (
                  <>
                    {discoveredInvs.length > 0 && (
                      <button
                        type="button"
                        onClick={() => runInventory(discoveredInvs[0]!)}
                        className="flex items-center gap-1 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-medium text-violet-700 transition hover:bg-violet-500/18 dark:text-violet-300"
                      >
                        <FileSpreadsheet className="h-3 w-3" />
                        {zh ? '离线清单分析 (0 LIST)' : 'Analyze Inventory (0 LIST)'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setCustomInvOpen((v) => !v)}
                      className="btn-ghost rounded-lg px-2 py-0.5 text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {zh ? '指定清单路径' : 'Custom Inventory'}
                    </button>
                  </>
                )}
              </div>
            </div>

            {!effectiveInventory &&
              discoveredInvs.length === 0 &&
              (report?.inventoryProblems?.length ?? 0) > 0 && (
                <div
                  className="text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                  title={report!.inventoryProblems!.join('\n')}
                >
                  {zh
                    ? '没能确认有没有离线清单：部分位置无法读取。'
                    : 'Could not tell if there is an inventory: some places were not readable.'}
                </div>
              )}

            {customInvOpen && !effectiveInventory && (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  const trimmed = customInvKey.trim()
                  if (!trimmed) return
                  setActiveInventory({
                    bucket: props.bucket,
                    manifestKey: trimmed,
                    sourceBucketScope: bucketScopeKey,
                  })
                  setCustomInvOpen(false)
                }}
                className="flex flex-wrap items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-panel)',
                }}
              >
                <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                <input
                  type="text"
                  value={customInvKey}
                  onChange={(e) => setCustomInvKey(e.target.value)}
                  placeholder={
                    zh
                      ? '输入 S3/OSS/COS 清单 manifest.json 或 .csv.gz / .parquet 路径...'
                      : 'Enter S3/OSS/COS Inventory manifest.json, .csv.gz, or .parquet key...'
                  }
                  className="min-w-[220px] flex-1 bg-transparent font-mono-num text-[11.5px] outline-none"
                />
                <button type="submit" className="btn-primary rounded-lg px-3 py-1 text-[11.5px]">
                  {zh ? '零 LIST 分析' : 'Analyze (0 LIST)'}
                </button>
              </form>
            )}

            {/* Serene Linear-Style Metric Strip — hairline dividers, signal color reserved strictly for anomalies */}
            <div
              className="surface-card grid grid-cols-1 divide-y overflow-hidden rounded-2xl sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="p-4" style={{ borderColor: 'var(--border-subtle)' }}>
                <div
                  className="flex items-center gap-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <HardDrive className="h-3.5 w-3.5 opacity-65" />
                  <span>
                    {t(props.lang, 'actualBillable')}
                    {coverage === 'stratified-sample' ? (zh ? ' (抽样)' : ' (Sample)') : ''}
                  </span>
                </div>
                <div className="mt-2 font-mono-num text-[20px] font-semibold tracking-tight">
                  {formatBytes(report.totalBytes)}
                </div>
                <div
                  className="mt-0.5 font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t(props.lang, 'billable')}: {formatBytes(report.totalBillableBytes)}
                </div>
              </div>

              <div className="p-4" style={{ borderColor: 'var(--border-subtle)' }}>
                <div
                  className="flex items-center gap-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <DollarSign className="h-3.5 w-3.5 opacity-65" />
                  <span>
                    {t(props.lang, 'estMonthlyCost')} ({report.provider.toUpperCase()})
                  </span>
                </div>
                <div className="mt-2 font-mono-num text-[20px] font-semibold tracking-tight">
                  {formatMonthlyCost(report.estimatedMonthlyUsd)}
                </div>
                <div
                  className="mt-0.5 font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  STD ${report.pricing.standardPerGbMonth}/GB · IA ${report.pricing.iaPerGbMonth}/GB
                </div>
              </div>

              <div className="p-4" style={{ borderColor: 'var(--border-subtle)' }}>
                <div
                  className="flex items-center gap-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <AlertTriangle
                    className={`h-3.5 w-3.5 ${hasSmallAlert ? 'text-amber-500' : 'opacity-65'}`}
                  />
                  <span>{t(props.lang, 'smallFiles')}</span>
                </div>
                <div
                  className={`mt-2 font-mono-num text-[20px] font-semibold tracking-tight ${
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

              <div className="p-4" style={{ borderColor: 'var(--border-subtle)' }}>
                <div
                  className="flex items-center gap-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Layers
                    className={`h-3.5 w-3.5 ${hasWasteAlert ? 'text-rose-500' : 'opacity-65'}`}
                  />
                  <span>{t(props.lang, 'hiddenWaste')}</span>
                </div>
                <dl className="mt-2 space-y-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  <div>
                    <dt>{t(props.lang, 'oldVersions')}</dt>
                    <dd
                      className={`font-mono-num text-[15px] font-semibold ${
                        (report.hiddenWaste.noncurrentVersionCount ?? 0) > 0
                          ? 'text-rose-600 dark:text-rose-400'
                          : ''
                      }`}
                    >
                      {wasteCount(
                        report.hiddenWaste.versionsRead,
                        report.hiddenWaste.noncurrentVersionCount,
                      )}
                    </dd>
                    {report.hiddenWaste.versionsRead !== 'unreadable' && (
                      <dd className="font-mono-num">
                        {formatBytes(report.hiddenWaste.noncurrentVersionBytes ?? 0)} ·{' '}
                        {formatMonthlyCost(report.hiddenWaste.noncurrentMonthlyUsd ?? 0)} ·{' '}
                        {report.hiddenWaste.deleteMarkerCount} {t(props.lang, 'deleteMarkers')}
                      </dd>
                    )}
                  </div>
                  <div>
                    <dt>{t(props.lang, 'multipartUploads')}</dt>
                    <dd
                      className={`font-mono-num text-[15px] font-semibold ${
                        (report.hiddenWaste.incompleteMultipartCount ?? 0) > 0
                          ? 'text-rose-600 dark:text-rose-400'
                          : ''
                      }`}
                    >
                      {wasteCount(
                        report.hiddenWaste.multipartsRead,
                        report.hiddenWaste.incompleteMultipartCount,
                      )}
                    </dd>
                    {(report.hiddenWaste.incompleteMultipartCount ?? 0) > 0 && (
                      <dd>{t(props.lang, 'uploadSizeUnknown')}</dd>
                    )}
                  </div>
                </dl>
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
                        zh
                          ? `请结合当前桶 ${props.bucket}${props.prefix ? `/${props.prefix}` : ''} 的空间统计（${report.smallObjectCount} 个小文件，低频计费膨胀 +${formatBytes(report.smallFileIaPenaltyBytes)}，历史旧版本：${wasteCount(report.hiddenWaste.versionsRead, report.hiddenWaste.noncurrentVersionCount)}，未完成分片上传：${wasteCount(report.hiddenWaste.multipartsRead, report.hiddenWaste.incompleteMultipartCount)}），给出 Top 3 可直接落地的降本与生命周期优化方案。`
                          : `Based on ${props.bucket}${props.prefix ? `/${props.prefix}` : ''} analytics (${report.smallObjectCount} small files with +${formatBytes(report.smallFileIaPenaltyBytes)} IA billing penalty, noncurrent versions: ${wasteCount(report.hiddenWaste.versionsRead, report.hiddenWaste.noncurrentVersionCount)}, incomplete multipart uploads: ${wasteCount(report.hiddenWaste.multipartsRead, report.hiddenWaste.incompleteMultipartCount)}), recommend the top 3 concrete cost-saving lifecycle actions.`,
                      )
                    }
                    className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium text-indigo-600 hover:border-indigo-500/40 dark:text-indigo-400"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {zh ? 'Agent 降本建议' : 'Agent Cost Plan'}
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
                            <span className="truncate">
                              {node.name === '(other)' ? t(props.lang, 'otherPrefixes') : node.name}
                            </span>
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
                      className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-xl border px-3 py-2 font-mono-num text-[11.5px]"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <span className="font-semibold">{sc.storageClass}</span>
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {sc.count.toLocaleString()} {objUnit} · {formatBytes(sc.bytes)} ·{' '}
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
        ) : stopped ? (
          <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl px-6 py-14 text-center">
            <div
              className="flex h-11 w-11 items-center justify-center rounded-xl"
              style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
            >
              <Square className="h-4 w-4" />
            </div>
            <div className="text-[13.5px] font-semibold">
              {zh ? '空间扫描已停止' : 'Space scan stopped'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-muted)' }}>
              {zh
                ? '已中止当前请求，未产生额外 LIST/GET 费用。可随时重新扫描或切换扫描深度。'
                : 'Scan was cancelled before completion. No further LIST/GET calls were issued.'}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void load(true)}
                className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {zh ? '重新扫描' : 'Rescan'}
              </button>
              {effectiveInventory && (
                <button
                  type="button"
                  onClick={() => setActiveInventory(null)}
                  className="btn-ghost rounded-xl border px-3 py-1.5 text-xs font-medium"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  {zh ? '返回实时采样' : 'Back to Live Scan'}
                </button>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
