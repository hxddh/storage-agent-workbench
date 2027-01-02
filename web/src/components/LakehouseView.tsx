import { AlertTriangle, Check, CheckCircle2, CircleHelp, Copy, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, copyToClipboard, messageOf, qs, serverText } from '../api'
import { formatBytes, formatCount, formatDateTime, type Lang, t } from '../i18n'
import { uriSchemeOf } from '../platform'
import type { LakehouseTableReport } from '../types'
import { useShown } from './Kept'
import { useShell } from './Shell'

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
  /** When the storage was read. The server keeps an answer for two minutes. */
  readAt?: string
}

/** "12 active files (3 GB)", with unknown parts named as unknown. */
function fileTotals(tbl: LakehouseTableReport, lang: Lang): string {
  if (tbl.activeDataFiles === undefined) return t(lang, 'filesUnknown')
  const count = `${formatCount(tbl.activeDataFiles)} ${lang === 'zh' ? '个活跃文件' : 'active file(s)'}`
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
  onCountChange?: (count: number) => void
  onScanWholeBucket?: () => void
  onAskCopilot?: (prompt: string) => void
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const shown = useShown()
  const [tables, setTables] = useState<LakehouseTableReport[]>([])
  const [meta, setMeta] = useState<{
    apiCost?: ApiCost
    scannedDirs?: number
    scanTruncated?: boolean
    readAt?: string
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [error, setError] = useState('')
  const [copiedSql, setCopiedSql] = useState<string | null>(null)
  const loadSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const loadedScopeRef = useRef('')
  const loadingScopeRef = useRef('')
  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const onCountRef = useRef(props.onCountChange)
  onCountRef.current = props.onCountChange
  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify

  const scopeKey = `${props.conn}\0${props.bucket}\0${props.prefix}`
  const [shownScope, setShownScope] = useState(scopeKey)
  if (shownScope !== scopeKey) {
    setShownScope(scopeKey)
    setTables([])
    setMeta(null)
    setError('')
    setStopped(false)
    loadedScopeRef.current = ''
  }

  const uriScheme = uriSchemeOf(props.provider)
  const zh = props.lang === 'zh'
  const { canAsk } = useShell()

  const load = useCallback(
    async (force = false) => {
      if (!props.bucket) return
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      const seq = ++loadSeqRef.current
      loadingScopeRef.current = scopeKey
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
          readAt: res.readAt,
        })
        loadedScopeRef.current = scopeKey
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
        setError(messageOf(err))
      } finally {
        if (loadSeqRef.current === seq) {
          loadingScopeRef.current = ''
          setLoading(false)
        }
      }
    },
    [props.conn, props.bucket, props.prefix, scopeKey],
  )

  useEffect(() => {
    if (!shown || stopped || loadedScopeRef.current === scopeKey) return
    if (loadingScopeRef.current !== scopeKey) void load(false)
  }, [shown, stopped, scopeKey, load])
  // A scan goes on while another page is open. It ends with the place that it is about.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the place is what ends it.
  useEffect(
    () => () => {
      abortRef.current?.abort()
      loadingScopeRef.current = ''
    },
    [scopeKey],
  )

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce > 0 && nextNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = nextNonce
      if (!shown) loadedScopeRef.current = ''
      else void load(true)
    }
  }, [props.refreshNonce, shown, load])

  const stopScan = () => {
    abortRef.current?.abort()
    loadSeqRef.current += 1
    setLoading(false)
    setStopped(true)
  }

  return (
    <div>
      {/* Body */}
      <div className="space-y-4">
        {/* Compact API Cost & Discovery Telemetry Strip */}
        {meta?.apiCost && !loading && (
          <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <div className="flex flex-wrap items-center gap-2">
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
              {meta.readAt && (
                <>
                  <span className="opacity-40">·</span>
                  <span>
                    {zh ? '读取于 ' : 'read '}
                    {formatDateTime(meta.readAt)}
                  </span>
                </>
              )}
              {meta.scanTruncated && (
                <span className="rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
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
              <RefreshCw className="h-4 w-4 animate-spin text-[var(--accent-text)]" />
              <span>{t(props.lang, 'scanningLakehouse')}</span>
            </div>
            <button type="button" onClick={stopScan} className="btn">
              {zh ? '停止扫描' : 'Stop scan'}
            </button>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
            <AlertTriangle className="h-6 w-6 text-rose-500" />
            <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
              {zh ? '数据湖扫描失败' : 'Lakehouse inspection failed'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
              {error}
            </div>
            <button type="button" onClick={() => void load(true)} className="btn">
              {zh ? '重试扫描' : 'Retry scan'}
            </button>
          </div>
        ) : stopped && tables.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
            <div className="text-[13px] font-semibold">
              {zh ? '数据湖扫描已停止' : 'Lakehouse scan stopped'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-muted)' }}>
              {zh
                ? '本次 Delta / Iceberg / Lance 发现已中止，不代表桶内没有数据湖表。'
                : 'Discovery was stopped before completion; tables may still exist in this prefix.'}
            </div>
            <button type="button" onClick={() => void load(true)} className="btn-primary">
              {zh ? '重新扫描' : 'Rescan'}
            </button>
          </div>
        ) : tables.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-center">
            <div className="text-[13px] font-semibold">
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
              <button type="button" onClick={props.onScanWholeBucket} className="btn-primary">
                {zh ? '扫描整个存储桶 →' : 'Scan entire bucket →'}
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {tables.map((tbl) => (
              <div key={`${tbl.format}-${tbl.tablePath}`} className="surface-card space-y-4 pt-4">
                {/* Table Header */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {tbl.formatVersion || tbl.format}
                      </span>
                      <h3 className="text-base font-semibold ">{tbl.tableName}</h3>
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
                      className="mt-1.5 break-all text-xs"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {uriScheme}://{tbl.bucket}/{tbl.tablePath} · {fileTotals(tbl, props.lang)}
                      {tbl.partitions.length > 0
                        ? ` · ${zh ? '分区' : 'Partitions'}: ${tbl.partitions.join(', ')}`
                        : ''}
                    </div>
                  </div>
                  {canAsk && (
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
                      className="btn"
                    >
                      {t(props.lang, 'askAi')}
                    </button>
                  )}
                </div>

                {!tbl.metadataComplete && (
                  <div className="space-y-1.5 text-amber-800 dark:text-amber-300">
                    <div className="font-semibold">{t(props.lang, 'metadataIncomplete')}</div>
                    {tbl.incompleteReasons.slice(0, 5).map((r, i) => (
                      <div key={i} className="break-all">
                        {t(props.lang, `why_${r.code}`)}
                        <span className="opacity-75"> · {serverText(r.detail)}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Native Lance AI-Dataset Metrics Strip */}
                {tbl.format === 'lance' && tbl.lanceStats && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
                      <div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '活跃行 / 软删除' : 'Live / Deleted Rows'}
                        </div>
                        <div className="mt-0.5 text-[13px] font-semibold">
                          {formatCount(tbl.lanceStats.logicalRows)}
                        </div>
                        <div
                          className={`text-[11px] ${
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
                          {formatCount(tbl.lanceStats.deletedRows)} {zh ? '已删' : 'del'} (
                          {tbl.lanceStats.deletionRatioPct}%)
                        </div>
                      </div>

                      <div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '分片 (Fragments)' : 'Fragments'}
                        </div>
                        <div className="mt-0.5 text-[13px] font-semibold">
                          {formatCount(tbl.lanceStats.fragmentCount)}
                        </div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {tbl.lanceStats.smallFragmentsUnder32MiB} {zh ? '个小分片' : 'small'} · v
                          {tbl.lanceStats.version} ({tbl.lanceStats.namingScheme.toUpperCase()})
                        </div>
                      </div>

                      <div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '向量 / 多模态列' : 'Vector & Blob Cols'}
                        </div>
                        <div className="mt-0.5 truncate text-xs font-semibold text-[var(--accent-text)]">
                          {tbl.lanceStats.vectorColumns.length > 0
                            ? tbl.lanceStats.vectorColumns[0]
                            : zh
                              ? '无向量列'
                              : 'None'}
                        </div>
                        <div
                          className="truncate text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {tbl.lanceStats.blobColumns.length > 0
                            ? `blob: ${tbl.lanceStats.blobColumns.join(', ')}`
                            : tbl.lanceStats.writerVersion || 'Lance Manifest'}
                        </div>
                      </div>

                      <div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '索引覆盖率' : 'Index Coverage'}
                        </div>
                        <div
                          className={`mt-0.5 text-[13px] font-semibold ${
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
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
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
                      <div className="flex flex-wrap gap-1.5 text-[11px]">
                        {tbl.lanceStats.indices.map((idx) => (
                          <span
                            key={idx.name}
                            className={`inline-flex max-w-full flex-wrap items-center gap-1.5 break-all rounded-lg border px-2.5 py-1 ${
                              idx.unindexedFragments !== 0
                                ? 'border-amber-500/35 bg-amber-500/[0.08] text-amber-800 dark:text-amber-200'
                                : 'border-[var(--accent)] bg-[var(--accent)]/[0.07] text-[var(--accent-text)]'
                            }`}
                          >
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
                      <div key={i} className="text-amber-800 dark:text-amber-300">
                        {serverText(rec)}
                      </div>
                    ))}
                  </div>
                )}

                {/* Schema + Snapshots */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold">
                      {zh ? '字段结构' : 'Schema'} ({tbl.schema.length})
                    </div>
                    <div className="max-h-64 overflow-auto">
                      <table className="w-full text-left text-xs">
                        <tbody>
                          {tbl.schema.map((col) => (
                            <tr
                              key={col.name}
                              className="border-b last:border-b-0"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              <td className="px-2 py-1 font-semibold text-[var(--accent-text)]">
                                {col.name}
                              </td>
                              <td className="px-2 py-1 text-[var(--accent-text)]">{col.type}</td>
                              <td
                                className="px-2 py-1 text-right text-[11px]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {col.nullable
                                  ? zh
                                    ? '可空'
                                    : 'nullable'
                                  : zh
                                    ? '非空'
                                    : 'NOT NULL'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold">
                      {zh ? '提交快照' : 'Snapshots'} ({tbl.snapshots.length})
                    </div>
                    <div className="max-h-64 space-y-2 overflow-auto">
                      {tbl.snapshots.map((snap) => (
                        <div key={snap.id} className="text-[11px]">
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
                    <div className="mb-2 text-xs font-semibold">
                      {t(props.lang, 'safeMaintenanceSql')}
                    </div>
                    <div className="space-y-1.5">
                      {tbl.safeSqlCommands.map((sql) => (
                        <div
                          key={sql}
                          className="flex items-center justify-between gap-2 rounded-md bg-[var(--bg-field)] px-2.5 py-1"
                        >
                          <code className="font-code truncate">{sql}</code>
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
                            className="icon-btn"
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
