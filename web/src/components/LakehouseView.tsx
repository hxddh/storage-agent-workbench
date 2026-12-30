import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleHelp,
  Copy,
  Database,
  GitCommitHorizontal,
  Layers,
  RefreshCw,
  Square,
  Table2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, copyToClipboard, qs, serverText } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type { LakehouseTableReport } from '../types'
import { BrandMark } from './BrandMark'

interface ApiCost {
  listCalls: number
  getCalls: number
  elapsedMs: number
}

interface LakehouseApiResponse {
  tables: LakehouseTableReport[]
  apiCost?: ApiCost
  scannedDirs?: number
  scanTruncated?: boolean
  cached?: boolean
}

/** "12 active files (3 GB)", with unknown parts named as unknown. */
function fileTotals(tbl: LakehouseTableReport, lang: Lang): string {
  if (tbl.activeDataFiles === undefined) return t(lang, 'filesUnknown')
  const count = `${tbl.activeDataFiles.toLocaleString()} ${lang === 'zh' ? '个活跃文件' : 'active file(s)'}`
  const size = tbl.activeBytes === undefined ? t(lang, 'sizeUnknown') : formatBytes(tbl.activeBytes)
  return `${count} (${size})`
}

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
  onAskCopilot?: (prompt: string) => void
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [tables, setTables] = useState<LakehouseTableReport[]>([])
  const [meta, setMeta] = useState<{
    apiCost?: ApiCost
    scannedDirs?: number
    scanTruncated?: boolean
    cached?: boolean
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [error, setError] = useState('')
  const [copiedSql, setCopiedSql] = useState<string | null>(null)
  const loadSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const onCountRef = useRef(props.onCountChange)
  onCountRef.current = props.onCountChange
  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify

  const uriScheme = props.provider === 'oss' ? 'oss' : props.provider === 'cos' ? 'cos' : 's3'
  const zh = props.lang === 'zh'

  const load = useCallback(
    async (force = false) => {
      if (!props.bucket) return
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      const seq = ++loadSeqRef.current
      setLoading(true)
      setStopped(false)
      setError('')
      try {
        const res = await apiJson<LakehouseApiResponse>(
          `/api/lakehouse/inspect${qs({
            conn: props.conn,
            bucket: props.bucket,
            prefix: props.prefix,
            force: force ? 1 : undefined,
          })}`,
          { signal: ac.signal },
        )
        if (loadSeqRef.current !== seq) return
        const list = res.tables || []
        setTables(list)
        setMeta({
          apiCost: res.apiCost,
          scannedDirs: res.scannedDirs,
          scanTruncated: res.scanTruncated,
          cached: res.cached,
        })
        onCountRef.current?.(list.length)
      } catch (err) {
        if (loadSeqRef.current !== seq) return
        if (
          ac.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        setError(msg)
        onNotifyRef.current?.(msg, 'err')
      } finally {
        if (loadSeqRef.current === seq) setLoading(false)
      }
    },
    [props.conn, props.bucket, props.prefix],
  )

  useEffect(() => {
    setTables([])
    setMeta(null)
    setError('')
    setStopped(false)
    void load(false)
    return () => {
      abortRef.current?.abort()
    }
  }, [load])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce > 0 && nextNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = nextNonce
      void load(true)
    }
  }, [props.refreshNonce, load])

  const stopScan = () => {
    abortRef.current?.abort()
    loadSeqRef.current += 1
    setLoading(false)
    setStopped(true)
  }

  return (
    <div className={props.embedded ? 'space-y-4' : 'flex h-full flex-col overflow-hidden'}>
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
              Delta Lake · Apache Iceberg · Lance
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {loading ? (
              <button
                type="button"
                onClick={stopScan}
                className="btn-ghost flex items-center gap-1.5 rounded-xl border border-rose-500/30 px-3 py-1.5 text-[12px] font-medium text-rose-600 dark:text-rose-400"
              >
                <Square className="h-3 w-3 fill-current" />
                {zh ? '停止' : 'Stop'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void load(true)}
                className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t(props.lang, 'scanBucket')}
              </button>
            )}
            {props.headerTrailing}
          </div>
        </header>
      )}

      {/* Body */}
      <div className={props.embedded ? 'space-y-4' : 'flex-1 overflow-y-auto px-6 py-5 space-y-4'}>
        {/* Compact API Cost & Discovery Telemetry Strip */}
        {meta?.apiCost && !loading && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-[11.5px]"
            style={{
              borderColor: 'var(--border-subtle)',
              backgroundColor: 'var(--bg-elevated)',
              color: 'var(--text-secondary)',
            }}
          >
            <div className="flex flex-wrap items-center gap-2 font-mono-num">
              <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                Delta · Iceberg · Lance
              </span>
              <span className="opacity-40">·</span>
              <span>
                {meta.apiCost.listCalls} LIST · {meta.apiCost.getCalls} GET ·{' '}
                {meta.apiCost.elapsedMs}ms
              </span>
              {meta.scannedDirs !== undefined && (
                <>
                  <span className="opacity-40">·</span>
                  <span>
                    {meta.scannedDirs} {zh ? '个目录' : 'dirs'}
                  </span>
                </>
              )}
              {meta.cached && (
                <span className="rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  {zh ? '缓存命中' : 'cached'}
                </span>
              )}
              {meta.scanTruncated && (
                <span className="rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                  {zh
                    ? '目录深度/预算达上限，可下钻子目录精准定位'
                    : 'BFS budget cap reached — drill into prefix for deeper tables'}
                </span>
              )}
            </div>
          </div>
        )}

        {loading && tables.length === 0 ? (
          <div
            className="flex h-44 flex-col items-center justify-center gap-2.5 text-xs"
            style={{ color: 'var(--text-muted)' }}
          >
            <div className="flex items-center gap-2.5">
              <RefreshCw className="h-4 w-4 animate-spin text-indigo-500" />
              <span>{t(props.lang, 'scanningLakehouse')}</span>
            </div>
            <button
              type="button"
              onClick={stopScan}
              className="btn-ghost flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              {zh ? '停止扫描' : 'Stop scan'}
            </button>
          </div>
        ) : error ? (
          <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
            <AlertTriangle className="h-6 w-6 text-rose-500" />
            <div className="text-[13.5px] font-semibold text-rose-700 dark:text-rose-300">
              {zh ? '数据湖扫描失败' : 'Lakehouse inspection failed'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
              {error}
            </div>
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
        ) : stopped && tables.length === 0 ? (
          <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl px-6 py-14 text-center">
            <div
              className="flex h-11 w-11 items-center justify-center rounded-xl"
              style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
            >
              <Square className="h-4 w-4" />
            </div>
            <div className="text-[13.5px] font-semibold">
              {zh ? '数据湖扫描已停止' : 'Lakehouse scan stopped'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-muted)' }}>
              {zh
                ? '本次 Delta / Iceberg / Lance 发现已中止，不代表桶内没有数据湖表。'
                : 'Discovery was stopped before completion; tables may still exist in this prefix.'}
            </div>
            <button
              type="button"
              onClick={() => void load(true)}
              className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {zh ? '重新扫描' : 'Rescan'}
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
              {meta?.scanTruncated
                ? zh
                  ? '扫描未覆盖全部目录'
                  : 'Not all folders were scanned'
                : t(props.lang, 'noLakehouse')}{' '}
              ({props.bucket}
              {props.prefix ? `/${props.prefix}` : ''})
            </div>
            <div className="max-w-lg px-4 text-xs" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, meta?.scanTruncated ? 'noLakehousePartial' : 'noLakehouseHint')}
            </div>
            {props.prefix && props.onScanWholeBucket && (
              <button
                type="button"
                onClick={props.onScanWholeBucket}
                className="btn-primary mt-1 rounded-xl px-3.5 py-1.5 text-xs font-medium"
              >
                {zh ? '扫描整个存储桶 →' : 'Scan entire bucket →'}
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
                          tbl.format === 'lance'
                            ? 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
                            : tbl.format === 'delta'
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
                      ) : tbl.healthStatus === 'needs-compaction' ? (
                        <span className="flex items-center gap-1 rounded-full bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                          <AlertTriangle className="h-3 w-3" />
                          {t(props.lang, 'needsCompaction')}
                        </span>
                      ) : (
                        <span
                          className="flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <CircleHelp className="h-3 w-3" /> {t(props.lang, 'healthUnknown')}
                        </span>
                      )}
                    </div>
                    <div
                      className="mt-1.5 break-all font-mono-num text-[11.5px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {uriScheme}://{tbl.bucket}/{tbl.tablePath} · {fileTotals(tbl, props.lang)}
                      {tbl.partitions.length > 0
                        ? ` · ${zh ? '分区' : 'Partitions'}: ${tbl.partitions.join(', ')}`
                        : ''}
                    </div>
                  </div>
                  {props.onAskCopilot && (
                    <button
                      type="button"
                      onClick={() => {
                        const uri = `${uriScheme}://${tbl.bucket}/${tbl.tablePath}`
                        const known = (n: number | undefined) => n ?? (zh ? '未知' : 'unknown')
                        const lanceDetail =
                          tbl.format === 'lance' && tbl.lanceStats
                            ? zh
                              ? `，软删除率 ${tbl.lanceStats.deletionRatioPct}%，未建索引分片 ${known(tbl.lanceStats.unindexedFragments)} 个`
                              : `, deletion ratio ${tbl.lanceStats.deletionRatioPct}%, unindexed fragments: ${known(tbl.lanceStats.unindexedFragments)}`
                            : ''
                        const incomplete = tbl.metadataComplete
                          ? ''
                          : zh
                            ? `元数据未能完整读取（${tbl.incompleteReasons.map((r) => serverText(r.detail)).join('；')}）。`
                            : `Its metadata could not be read completely (${tbl.incompleteReasons.map((r) => r.detail).join('; ')}). `
                        props.onAskCopilot?.(
                          zh
                            ? `诊断数据湖表 ${tbl.tableName} (${tbl.formatVersion || tbl.format}, ${uri})：${incomplete}${fileTotals(tbl, props.lang)}，小文件 ${known(tbl.smallFilesUnder32MiB)} 个${lanceDetail}。请给出安全的压缩与维护方案。`
                            : `Diagnose ${tbl.formatVersion || tbl.format} table ${tbl.tableName} (${uri}): ${incomplete}${fileTotals(tbl, props.lang)}, small files: ${known(tbl.smallFilesUnder32MiB)}${lanceDetail}. Provide a safe compaction and maintenance plan.`,
                        )
                      }}
                      className="btn-ghost flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[12px] font-medium"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <BrandMark className="h-3.5 w-3.5" />
                      {t(props.lang, 'askAi')}
                    </button>
                  )}
                </div>

                {!tbl.metadataComplete && (
                  <div className="space-y-1.5 rounded-xl border border-amber-500/35 bg-amber-500/[0.08] px-3.5 py-2.5 text-[12px] text-amber-900 dark:text-amber-200">
                    <div className="font-semibold">{t(props.lang, 'metadataIncomplete')}</div>
                    {tbl.incompleteReasons.slice(0, 5).map((r, i) => (
                      <div key={i} className="break-all">
                        {t(props.lang, `why_${r.code}`)}
                        <span className="font-mono-num opacity-75"> · {serverText(r.detail)}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Native Lance AI-Dataset Metrics Strip */}
                {tbl.format === 'lance' && tbl.lanceStats && (
                  <div className="space-y-3">
                    <div
                      className="grid grid-cols-2 gap-2.5 rounded-xl border p-3 sm:grid-cols-4"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <div>
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '活跃行 / 软删除' : 'Live / Deleted Rows'}
                        </div>
                        <div className="mt-0.5 font-mono-num text-[13px] font-semibold">
                          {tbl.lanceStats.logicalRows.toLocaleString()}
                        </div>
                        <div
                          className={`font-mono-num text-[10.5px] ${
                            tbl.lanceStats.deletionRatioPct >= 10
                              ? 'font-medium text-amber-600 dark:text-amber-400'
                              : ''
                          }`}
                          style={
                            tbl.lanceStats.deletionRatioPct >= 10
                              ? undefined
                              : { color: 'var(--text-muted)' }
                          }
                        >
                          {tbl.lanceStats.deletedRows.toLocaleString()} {zh ? '已删' : 'del'} (
                          {tbl.lanceStats.deletionRatioPct}%)
                        </div>
                      </div>

                      <div>
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '分片 (Fragments)' : 'Fragments'}
                        </div>
                        <div className="mt-0.5 font-mono-num text-[13px] font-semibold">
                          {tbl.lanceStats.fragmentCount.toLocaleString()}
                        </div>
                        <div
                          className="font-mono-num text-[10.5px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {tbl.lanceStats.smallFragmentsUnder32MiB} {zh ? '个小分片' : 'small'} · v
                          {tbl.lanceStats.version} ({tbl.lanceStats.namingScheme.toUpperCase()})
                        </div>
                      </div>

                      <div>
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '向量 / 多模态列' : 'Vector & Blob Cols'}
                        </div>
                        <div className="mt-0.5 truncate font-mono-num text-[12px] font-semibold text-violet-700 dark:text-violet-300">
                          {tbl.lanceStats.vectorColumns.length > 0
                            ? tbl.lanceStats.vectorColumns[0]
                            : zh
                              ? '无向量列'
                              : 'None'}
                        </div>
                        <div
                          className="truncate font-mono-num text-[10.5px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {tbl.lanceStats.blobColumns.length > 0
                            ? `blob: ${tbl.lanceStats.blobColumns.join(', ')}`
                            : tbl.lanceStats.writerVersion || 'Lance Manifest'}
                        </div>
                      </div>

                      <div>
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '索引覆盖率' : 'Index Coverage'}
                        </div>
                        <div
                          className={`mt-0.5 font-mono-num text-[13px] font-semibold ${
                            (tbl.lanceStats.unindexedFragments ?? 0) > 0
                              ? 'text-amber-600 dark:text-amber-400'
                              : ''
                          }`}
                        >
                          {!tbl.lanceStats.indices
                            ? t(props.lang, 'coverageUnknown')
                            : `${tbl.lanceStats.indices.length} ${
                                zh
                                  ? '个索引'
                                  : tbl.lanceStats.indices.length === 1
                                    ? 'index'
                                    : 'indices'
                              }`}
                        </div>
                        <div
                          className="font-mono-num text-[10.5px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {!tbl.lanceStats.indices
                            ? zh
                              ? '索引列表未能读取'
                              : 'Index list could not be read'
                            : tbl.lanceStats.indices.length === 0
                              ? zh
                                ? '未建索引'
                                : 'No indices'
                              : tbl.lanceStats.unindexedFragments === undefined
                                ? t(props.lang, 'coverageUnknown')
                                : tbl.lanceStats.unindexedFragments > 0
                                  ? zh
                                    ? `${tbl.lanceStats.unindexedFragments} 个分片未建索引`
                                    : `${tbl.lanceStats.unindexedFragments} unindexed frag(s)`
                                  : zh
                                    ? '全部分片已覆盖'
                                    : 'All fragments indexed'}
                        </div>
                      </div>
                    </div>

                    {tbl.lanceStats.indices && tbl.lanceStats.indices.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 font-mono-num text-[11px]">
                        {tbl.lanceStats.indices.map((idx) => (
                          <span
                            key={idx.name}
                            className={`inline-flex max-w-full flex-wrap items-center gap-1.5 break-all rounded-lg border px-2.5 py-1 ${
                              idx.unindexedFragments !== 0
                                ? 'border-amber-500/35 bg-amber-500/[0.08] text-amber-800 dark:text-amber-200'
                                : 'border-violet-500/25 bg-violet-500/[0.07] text-violet-800 dark:text-violet-200'
                            }`}
                          >
                            <Layers className="h-3 w-3 shrink-0" />
                            <span className="font-semibold">{idx.name}</span>
                            <span className="opacity-75">{idx.indexType}</span>
                            <span className="opacity-65">
                              ({idx.columns.join(', ') || 'all'} ·{' '}
                              {idx.indexedFragments === undefined
                                ? t(props.lang, 'coverageUnknown')
                                : `${idx.indexedFragments}/${idx.totalFragments} frags`}
                              {idx.sizeBytes > 0 ? ` · ${formatBytes(idx.sizeBytes)}` : ''})
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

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
                      {zh ? '字段结构' : 'Schema'} ({tbl.schema.length})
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
                      {zh ? '提交快照' : 'Snapshots'} ({tbl.snapshots.length})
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
                              {snap.timestamp.slice(0, 19) || '—'}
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

                {/* Safe Maintenance Commands */}
                {tbl.safeSqlCommands.length > 0 && (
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
                                    zh ? '剪贴板写入失败' : 'Copy failed',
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
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
