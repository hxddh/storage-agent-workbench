/**
 * What a bucket holds and costs. The whole-bucket numbers come from the provider's own monitoring.
 * The open folder is read at once when it is small; a big one only when the person asks, with a
 * fixed number of requests. Numbers of a read that stopped are lower bounds and are shown as such.
 */
import {
  AlertTriangle,
  BarChart3,
  ChevronRight,
  FileSpreadsheet,
  Folder,
  RefreshCw,
  Sparkles,
  Square,
  Table2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, fetchOverview, messageOf, qs, serverText } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type {
  ClassCost,
  DiscoveredInventoryRef,
  FolderReport,
  InventoryReport,
  ReadState,
  SpaceReport,
  UnmanagedFolder,
} from '../types'
import { Kept } from './Kept'
import { LakehouseView } from './LakehouseView'
import { TrendLine } from './TrendLine'

/** Enough for about 20,000 objects. */
const FIRST_LOOK = 20
const FULL_READ = 1000
const FOLDERS_FIRST = 24
const CAUSES = 5

type Numbers = Omit<FolderReport, 'requestBudget'>

/** The server rounds, so 0 for something that is there means "very little". */
const usd = (n: number, state: ReadState = 'complete') =>
  n < 0.01 && state === 'complete' ? '< $0.01' : `$${n.toFixed(2)}`

const subtle = { borderColor: 'var(--border-subtle)' }
const muted = { color: 'var(--text-muted)' }
const secondary = { color: 'var(--text-secondary)' }

/** A number with its certainty: "12", or "at least 12" when the read stopped. */
const bound = (lang: Lang, state: ReadState, text: string) =>
  state === 'complete' ? text : `${t(lang, 'atLeast')} ${text}`

function Classes(props: { lang: Lang; state: ReadState; classes: ClassCost[] }) {
  const { lang, state } = props
  return (
    <div className="space-y-2">
      {props.classes.map((c) => (
        <div
          key={c.storageClass}
          className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-xl border px-3 py-2 font-mono-num text-[12px]"
          style={{ ...subtle, backgroundColor: 'var(--bg-canvas)' }}
        >
          <span className="font-semibold">{c.storageClass}</span>
          <span style={secondary}>
            {c.objectCount !== undefined &&
              `${bound(lang, state, c.objectCount.toLocaleString())} ${t(lang, 'objectsCount')} · `}
            {bound(lang, state, formatBytes(c.bytes))} ·{' '}
            <strong style={{ color: 'var(--text-primary)' }}>
              {c.monthlyUsd === undefined
                ? lang === 'zh'
                  ? '没有价格数据'
                  : 'no price here'
                : `${bound(lang, state, usd(c.monthlyUsd, state))}${lang === 'zh' ? '/月' : '/mo'}`}
            </strong>
          </span>
        </div>
      ))}
    </div>
  )
}

function Tile(props: { label: string; value: string; note?: string; alert?: boolean }) {
  return (
    <div className="min-w-0 p-4" style={subtle}>
      <div className="text-[11px] font-medium" style={muted}>
        {props.label}
      </div>
      <div
        className={`mt-1.5 break-words text-[20px] font-semibold tracking-tight ${
          props.alert ? 'text-amber-600 dark:text-amber-400' : ''
        }`}
      >
        {props.value}
      </div>
      {props.note && (
        <div className="mt-0.5 text-[11px]" style={muted}>
          {props.note}
        </div>
      )}
    </div>
  )
}

const TILES =
  'surface-card grid grid-cols-1 divide-y overflow-hidden rounded-2xl sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0'

/** The whole bucket, as the provider measured it. */
function BucketCard(props: {
  lang: Lang
  bucket: string
  totals: SpaceReport['totals']
  /** Off when the classes are shown further down. */
  classes: boolean
}) {
  const { lang, totals: r } = props
  const zh = lang === 'zh'
  if (r.state === 'unknown') {
    return (
      <div
        data-testid="bucket-totals"
        className="surface-card rounded-2xl px-4 py-3.5 text-[12px] leading-relaxed"
      >
        <span className="font-semibold">
          {zh ? '整个桶的总量：未知' : 'Total of the whole bucket: unknown'}
        </span>
        <div className="break-words" style={secondary}>
          {serverText(r.reason)}
        </div>
      </div>
    )
  }
  const { totals } = r
  return (
    <div data-testid="bucket-totals" className="surface-card overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 pt-3.5">
        <h3 className="text-[13px] font-semibold tracking-tight">
          {zh ? '整个桶' : 'Whole bucket'}
        </h3>
        <span className="text-[11px]" style={muted}>
          {zh
            ? `来自 ${totals.source}，统计时间 ${new Date(totals.asOf).toLocaleString()}`
            : `From ${totals.source}, measured ${new Date(totals.asOf).toLocaleString()}`}
        </span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3">
        <Tile label={zh ? '容量' : 'Size'} value={formatBytes(totals.totalBytes)} />
        <Tile
          label={zh ? '对象数' : 'Objects'}
          value={totals.objectCount?.toLocaleString() ?? (zh ? '未提供' : 'Not reported')}
        />
        <Tile
          label={zh ? '存储费用（按目录价估算）' : 'Storage cost (list price estimate)'}
          value={
            r.monthlyUsd === undefined
              ? zh
                ? '未知'
                : 'Unknown'
              : `${usd(r.monthlyUsd)}${zh ? '/月' : '/mo'}`
          }
        />
      </div>
      {props.classes && r.classes.length > 0 && (
        <div className="px-4 pb-4">
          <Classes lang={lang} state="complete" classes={r.classes} />
        </div>
      )}
      {totals.trend.length > 1 && (
        <div className="border-t px-4 py-4" style={subtle}>
          <TrendLine lang={lang} points={totals.trend} />
        </div>
      )}
      {totals.notes.length > 0 && (
        <div className="px-4 pb-3.5 text-[11px]" style={muted}>
          {totals.notes.map(serverText).join(' ')}
        </div>
      )}
    </div>
  )
}

/** Why the bucket is as large as it is, as far as that is known without reading it in full. */
function Causes(props: {
  lang: Lang
  folders: UnmanagedFolder[]
  old?: FolderReport['oldVersions']
  onDrill: (prefix: string) => void
}) {
  const { lang, folders, old } = props
  const zh = lang === 'zh'
  const versions = (old?.bytes ?? 0) > 0
  if (folders.length === 0 && !versions) return null
  return (
    <div data-testid="size-causes" className="surface-card rounded-2xl px-4 py-3.5 text-[12px]">
      <h3 className="text-[13px] font-semibold tracking-tight">
        {zh ? '可能在占空间的内容' : 'What may take the space'}
      </h3>
      <ul className="mt-1.5 space-y-1" style={secondary}>
        {versions && (
          <li>
            {zh ? '旧版本：' : 'Old versions: '}
            {bound(lang, old!.state, formatBytes(old!.bytes!))}
          </li>
        )}
        {folders.slice(0, CAUSES).map((f) => (
          <li key={f.prefix} className="break-words">
            <button
              type="button"
              onClick={() => props.onDrill(f.prefix)}
              className="break-all font-mono-num font-medium text-indigo-600 hover:underline dark:text-indigo-400"
            >
              {f.prefix || '/'}
            </button>{' '}
            {zh
              ? `按日期存放，最早 ${f.since}，没有删除规则`
              : `is kept by date, from ${f.since} on, and no rule deletes any of it`}
          </li>
        ))}
        {folders.length > CAUSES && (
          <li>
            {zh
              ? `还有 ${folders.length - CAUSES} 个这样的目录，见首页“没有规则管的数据”`
              : `and ${folders.length - CAUSES} more such folders, listed on the first page`}
          </li>
        )}
      </ul>
    </div>
  )
}

/** The folders as tiles. Shares are only shown when everything was read. */
function Folders(props: { lang: Lang; report: Numbers; onDrill: (prefix: string) => void }) {
  const { lang, report } = props
  const [all, setAll] = useState(false)
  const zh = lang === 'zh'
  const exact = report.state === 'complete'
  const shown = all ? report.folders : report.folders.slice(0, FOLDERS_FIRST)
  if (report.folders.length === 0) {
    return (
      <div className="py-10 text-center text-xs" style={muted}>
        {t(lang, 'noObjectsInPrefix')}
      </div>
    )
  }
  return (
    <>
      <div className="flex flex-wrap gap-2.5">
        {shown.map((f) => {
          const share = exact && report.bytes > 0 ? (f.bytes / report.bytes) * 100 : 0
          const small = f.objectCount >= 5 && f.smallUnder128KiB / f.objectCount > 0.7
          const pct = share >= 10 ? share.toFixed(0) : share.toFixed(1)
          return (
            <button
              key={f.prefix + f.name}
              type="button"
              data-testid="folder-tile"
              disabled={!f.isFolder}
              onClick={() => props.onDrill(f.prefix)}
              style={{
                flexBasis: exact
                  ? `${Math.max(18, Math.min(100, Math.round(share * 1.4)))}%`
                  : '18%',
                flexGrow: exact ? Math.max(1, Math.round(share)) : 1,
                maxWidth: exact ? undefined : 340,
                ...(small ? {} : { ...subtle, backgroundColor: 'var(--bg-canvas)' }),
              }}
              className={`relative flex min-w-[175px] flex-col justify-between overflow-hidden rounded-xl border p-3.5 text-left transition-colors ${
                small ? 'border-amber-500/35 bg-amber-500/[0.06]' : ''
              } ${f.isFolder ? 'hover:border-indigo-500/50' : 'cursor-default'}`}
            >
              {exact && (
                <span
                  className={`absolute top-0 left-0 h-[2px] ${small ? 'bg-amber-500/80' : 'bg-indigo-500/70'}`}
                  style={{ width: `${Math.max(2, share)}%` }}
                />
              )}
              <div className="flex w-full items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold">
                  {f.isFolder && <Folder className="h-3.5 w-3.5 shrink-0 text-indigo-500/80" />}
                  <span className="truncate">
                    {f.name === '(other)'
                      ? t(lang, 'otherPrefixes')
                      : f.name === '(files here)'
                        ? zh
                          ? '本层文件'
                          : 'Files here'
                        : f.name}
                  </span>
                </span>
                {exact ? (
                  <span className="font-mono-num text-[12px] font-semibold">{pct}%</span>
                ) : (
                  f.state !== 'complete' && (
                    <span className="shrink-0 text-[11px] text-amber-700 dark:text-amber-300">
                      {f.state === 'unreadable'
                        ? zh
                          ? '无法读取'
                          : 'Unreadable'
                        : zh
                          ? '没读完'
                          : 'Not all read'}
                    </span>
                  )
                )}
              </div>
              <div
                className="mt-2.5 flex items-end justify-between gap-2 font-mono-num text-[11px]"
                style={secondary}
              >
                <span>
                  {f.state !== 'complete' && f.objectCount === 0
                    ? zh
                      ? '大小未知'
                      : 'Size unknown'
                    : `${bound(lang, f.state, formatBytes(f.bytes))} · ${f.objectCount.toLocaleString()} ${t(lang, 'objectsCount')}`}
                </span>
                {small && (
                  <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                    {t(lang, 'smallFilesTag')}
                  </span>
                )}
              </div>
            </button>
          )
        })}
      </div>
      {report.folders.length > shown.length && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="btn-ghost mt-3 rounded-lg border px-3 py-1 text-[12px] font-medium"
          style={subtle}
        >
          {zh ? `显示全部 ${report.folders.length} 项` : `Show all ${report.folders.length}`}
        </button>
      )}
    </>
  )
}

export function SpaceAnalyticsView(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  prefix: string
  refreshNonce?: number
  initialMode?: { mode: 'space' | 'lakehouse'; nonce: number } | null
  onConsumeInitialMode?: () => void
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
  const [activeInventory, setActiveInventory] = useState<{
    bucket: string
    manifestKey: string
    sourceBucketScope: string
  } | null>(null)
  /** The folder the person asked to read in full. Every other one gets the first look only. */
  const [fullFor, setFullFor] = useState('')
  const [found, setFound] = useState<{
    inventories: DiscoveredInventoryRef[]
    problems: string[]
  } | null>(null)
  const [customInvOpen, setCustomInvOpen] = useState(false)
  const [customInvKey, setCustomInvKey] = useState('')
  const [lakehouseCount, setLakehouseCount] = useState<number | null>(null)
  const [lakehouseRescanNonce, setLakehouseRescanNonce] = useState(0)
  const [space, setSpace] = useState<SpaceReport | null>(null)
  const [inventory, setInventory] = useState<InventoryReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [stopped, setStopped] = useState(false)
  /** Something was changed after a full read, which is too expensive to repeat unasked. */
  const [outdated, setOutdated] = useState(false)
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
  const onConsumeModeRef = useRef(props.onConsumeInitialMode)
  onConsumeModeRef.current = props.onConsumeInitialMode
  const effectiveInventory =
    activeInventory && activeInventory.sourceBucketScope === bucketScopeKey ? activeInventory : null
  const invKey = effectiveInventory
    ? `${effectiveInventory.bucket}\0${effectiveInventory.manifestKey}`
    : ''
  const folderKey = `${bucketScopeKey}\0${props.prefix}`
  const full = fullFor === folderKey
  const scopeKey = `${folderKey}\0${full}\0${invKey}`
  const zh = props.lang === 'zh'

  useEffect(() => {
    if (!props.initialMode) return
    setMode(props.initialMode.mode)
    // Coming back later starts at the numbers again.
    onConsumeModeRef.current?.()
  }, [props.initialMode])

  /** Folders of this bucket that only grow. Found on the first page, and only read from there. */
  const [growing, setGrowing] = useState<UnmanagedFolder[]>([])
  useEffect(() => {
    let gone = false
    setGrowing([])
    if (props.bucket && mode === 'space')
      fetchOverview().then(
        ({ unmanaged }) => {
          if (gone) return
          setGrowing(
            unmanaged.folders.filter(
              (f) => f.connection === props.conn && f.bucket === props.bucket,
            ),
          )
        },
        () => {
          // Only a hint. The numbers below do not need it.
        },
      )
    return () => {
      gone = true
    }
  }, [props.conn, props.bucket, mode])

  const load = useCallback(
    async (force = false) => {
      if (!props.bucket) return
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      const seq = ++loadSeqRef.current
      setLoading(true)
      setStopped(false)
      setOutdated(false)
      setError('')
      const at = {
        conn: props.conn,
        bucket: props.bucket,
        prefix: props.prefix,
        force: force ? 1 : undefined,
      }
      try {
        if (effectiveInventory) {
          const { bucket, manifestKey } = effectiveInventory
          const data = await apiJson<InventoryReport>(
            `/api/analytics/inventory${qs({
              ...at,
              inventoryBucket: bucket !== props.bucket ? bucket : undefined,
              key: manifestKey,
            })}`,
            { signal: ac.signal },
          )
          if (loadSeqRef.current !== seq) return
          setInventory(data)
        } else {
          const data = await apiJson<SpaceReport>(
            `/api/analytics/space${qs({ ...at, folder: 1, budget: full ? undefined : FIRST_LOOK })}`,
            { signal: ac.signal },
          )
          if (loadSeqRef.current !== seq) return
          setSpace(data)
        }
        loadedScopeRef.current = scopeKey
      } catch (err) {
        if (loadSeqRef.current !== seq || ac.signal.aborted) return
        setError(messageOf(err))
      } finally {
        if (loadSeqRef.current === seq) setLoading(false)
      }
    },
    [props.conn, props.bucket, props.prefix, full, effectiveInventory, scopeKey],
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
    setFound(null)
    setFullFor('')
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

  // Clear stale numbers immediately when the place or the source changes.
  const prevScopeRef = useRef(scopeKey)
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return
    prevScopeRef.current = scopeKey
    abortRef.current?.abort()
    loadSeqRef.current += 1
    loadedScopeRef.current = ''
    setLoading(false)
    setStopped(false)
    setOutdated(false)
    setSpace(null)
    setInventory(null)
    setError('')
  }, [scopeKey])

  // Only while it is looked at; a scan nobody waits for is stopped.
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
    if (loadedScopeRef.current !== scopeKey) void load()
    return () => abortRef.current?.abort()
  }, [mode, scopeKey, invKey, load])

  // An inventory answers for a bucket of any size, so look for one once per bucket.
  useEffect(() => {
    if (mode !== 'space' || !props.bucket) return
    const ac = new AbortController()
    void apiJson<{ inventories: DiscoveredInventoryRef[]; problems: string[] }>(
      `/api/analytics/inventories${qs({ conn: props.conn, bucket: props.bucket })}`,
      { signal: ac.signal },
    ).then(setFound, (err) => {
      if (!ac.signal.aborted) setFound({ inventories: [], problems: [messageOf(err)] })
    })
    return () => ac.abort()
  }, [mode, props.conn, props.bucket])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce === 0 || nextNonce === lastRefreshNonceRef.current) return
    lastRefreshNonceRef.current = nextNonce
    if (mode !== 'space') loadedScopeRef.current = ''
    else if (full || effectiveInventory) setOutdated(true)
    else void load(true)
  }, [props.refreshNonce, mode, full, effectiveInventory, load])

  const stopScan = () => {
    abortRef.current?.abort()
    loadSeqRef.current += 1
    setLoading(false)
    setStopped(true)
  }

  // Empty segments are real: "a//b/" is not "a/b/".
  const segments = props.prefix.split('/').slice(0, -1)
  const totals = effectiveInventory ? undefined : space?.totals
  const report: Numbers | undefined = effectiveInventory ? (inventory ?? undefined) : space?.folder
  const readAt = (effectiveInventory ? inventory : space)?.readAt
  const exact = report?.state === 'complete'
  /** Too big for the first look: the person decides what to read. */
  const firstLookStopped = Boolean(report && !exact && !full && !effectiveInventory)
  const inv = found?.inventories[0]
  const place = props.prefix ? `${props.bucket}/${props.prefix}` : props.bucket
  const knownClasses = !props.prefix && totals?.state === 'known' ? totals.classes : undefined

  const count = (part: { state: ReadState; count?: number }) =>
    part.state === 'unreadable' || part.count === undefined
      ? t(props.lang, effectiveInventory ? 'notInInventory' : 'unreadable')
      : bound(props.lang, part.state, part.count.toLocaleString())

  const askForPlan = () => {
    if (!report) return
    const facts = `${bound(props.lang, report.state, report.smallUnder128KiB.toLocaleString())} ${zh ? '个小文件' : 'small files'}, ${zh ? '旧版本' : 'old versions'}: ${count(report.oldVersions)}, ${zh ? '未完成的分片上传' : 'incomplete uploads'}: ${count(report.unfinishedUploads)}`
    props.onAskCopilot?.(
      zh
        ? `目录 ${place} 的统计：${facts}。请给出最值得做的 3 项降本和生命周期优化。`
        : `Numbers for ${place}: ${facts}. Recommend the 3 most worthwhile cost and lifecycle actions.`,
    )
  }

  const back = (
    <button
      type="button"
      onClick={() => setActiveInventory(null)}
      className="btn-ghost rounded-xl border px-3 py-1 text-[12px] font-medium"
      style={subtle}
    >
      {zh ? '返回实时读取' : 'Back to the live read'}
    </button>
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Unified 52px Insights Header */}
      <header
        data-tauri-drag-region="deep"
        className="flex h-[52px] shrink-0 items-center justify-between gap-1.5 border-b px-3 sm:gap-3 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-1.5 text-[13px] sm:gap-2">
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
                <span className="rounded-full bg-indigo-500/15 px-1.5 font-mono-num text-[11px] font-semibold text-indigo-600 dark:text-indigo-300">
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
                    {seg || (zh ? '(空)' : '(empty)')}
                  </button>
                </span>
              )
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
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
              <RefreshCw className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t(props.lang, 'rescan')}</span>
            </button>
          )}
          {props.headerTrailing}
        </div>
      </header>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
        <Kept active={mode === 'lakehouse'}>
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
        </Kept>
        {mode === 'space' && (
          <div className="space-y-4">
            {totals && (
              <BucketCard
                lang={props.lang}
                bucket={props.bucket}
                totals={totals}
                classes={!exact || !knownClasses}
              />
            )}

            {props.prefix === '' && !effectiveInventory && (
              <Causes
                lang={props.lang}
                folders={growing}
                old={report?.oldVersions}
                onDrill={props.onDrillPrefix}
              />
            )}

            {/* Where the numbers below come from, and other ways to get them. */}
            {(!loading || report) && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="break-all font-mono-num font-semibold">
                    {place.replace(/\/?$/, '/')}
                  </span>
                  {effectiveInventory && inventory ? (
                    <>
                      <span className="inline-flex items-center gap-1 rounded-md bg-violet-500/14 px-2 py-0.5 font-semibold text-violet-700 dark:text-violet-300">
                        <FileSpreadsheet className="h-3 w-3" />
                        {zh ? '离线清单 · 0 LIST' : 'Offline inventory · 0 LIST'}
                      </span>
                      <span className="break-all font-mono-num" style={muted}>
                        {inventory.source.manifestKey} ·{' '}
                        {inventory.source.rowsProcessed.toLocaleString()} {zh ? '行' : 'rows'}
                      </span>
                      {!exact && (
                        <span className="text-amber-700 dark:text-amber-300">
                          {t(props.lang, 'inventoryPartial')}
                        </span>
                      )}
                    </>
                  ) : exact && report ? (
                    <>
                      <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                        {zh ? '精确全量' : 'Exact'}
                      </span>
                      <span className="font-mono-num" style={muted}>
                        {report.requests} {zh ? '次请求' : 'requests'}
                      </span>
                    </>
                  ) : null}
                  {readAt && (
                    <span data-testid="read-at" style={muted}>
                      {zh ? '读取于 ' : 'Read '}
                      {new Date(readAt).toLocaleString()}
                    </span>
                  )}
                  {outdated && (
                    <span className="text-amber-700 dark:text-amber-300">
                      {zh ? '之后有过改动，可重新读取' : 'Something changed since. Read it again.'}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {effectiveInventory ? (
                    back
                  ) : (
                    <>
                      {inv && (
                        <button
                          type="button"
                          onClick={() =>
                            setActiveInventory({
                              bucket: inv.bucket,
                              manifestKey: inv.manifestKey,
                              sourceBucketScope: bucketScopeKey,
                            })
                          }
                          className="flex items-center gap-1 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-medium text-violet-700 transition hover:bg-violet-500/18 dark:text-violet-300"
                        >
                          <FileSpreadsheet className="h-3 w-3" />
                          {zh ? '离线清单分析 (0 LIST)' : 'Analyze inventory (0 LIST)'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setCustomInvOpen((v) => !v)}
                        title={
                          !inv && found?.problems.length
                            ? found.problems.map(serverText).join('\n')
                            : undefined
                        }
                        className="btn-ghost rounded-lg px-2 py-0.5 text-[11px]"
                        style={muted}
                      >
                        {zh ? '指定清单路径' : 'Use an inventory file'}
                      </button>
                    </>
                  )}
                </div>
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
                  className="min-w-[220px] flex-1 bg-transparent font-mono-num text-[12px] outline-none"
                />
                <button type="submit" className="btn-primary rounded-lg px-3 py-1 text-[12px]">
                  {zh ? '零 LIST 分析' : 'Analyze (0 LIST)'}
                </button>
              </form>
            )}
            {loading && !report ? (
              <div className="space-y-4" aria-busy="true">
                {full && (
                  <div className="text-xs" style={secondary}>
                    {zh
                      ? `正在读取，最多 ${FULL_READ} 次请求…`
                      : `Reading, at most ${FULL_READ} requests…`}
                  </div>
                )}
                <div className="surface-card h-24 animate-pulse rounded-2xl opacity-60" />
                <div className="surface-card h-56 animate-pulse rounded-2xl opacity-60" />
              </div>
            ) : error ? (
              <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
                <AlertTriangle className="h-6 w-6 text-rose-500" />
                <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
                  {zh ? '空间分析失败' : 'Space analytics failed'}
                </div>
                <div className="max-w-md break-words text-xs" style={secondary}>
                  {error}
                </div>
                <button
                  type="button"
                  onClick={() => void load(true)}
                  className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-medium"
                  style={subtle}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {zh ? '重试扫描' : 'Retry scan'}
                </button>
              </div>
            ) : stopped && !report ? (
              <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl px-6 py-14 text-center">
                <div className="text-[13px] font-semibold">
                  {zh ? '空间扫描已停止' : 'Space scan stopped'}
                </div>
                <button
                  type="button"
                  onClick={() => (full ? setFullFor('') : void load(true))}
                  className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {zh ? '重新扫描' : 'Rescan'}
                </button>
              </div>
            ) : report?.state === 'unreadable' ? (
              <div className="surface-card rounded-2xl px-4 py-3.5 text-xs">
                <span className="font-semibold text-rose-700 dark:text-rose-300">
                  {zh ? '这个目录无法读取' : 'This folder could not be read'}
                </span>
                <div className="break-words" style={secondary}>
                  {serverText(report.reason ?? '')}
                </div>
              </div>
            ) : report ? (
              <>
                {!exact && !effectiveInventory && (
                  <div
                    data-testid="folder-stopped"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/8 px-4 py-3 text-xs"
                  >
                    <div className="min-w-0 max-w-2xl space-y-0.5">
                      <div className="font-semibold">
                        {firstLookStopped
                          ? zh
                            ? '这个目录太大，没有一次读完'
                            : 'This folder is too big to read at once'
                          : zh
                            ? '仍没有读完'
                            : 'Still not all read'}
                      </div>
                      <div style={secondary}>
                        {firstLookStopped
                          ? zh
                            ? '点下面的子目录进去看，或完整读取这一层。'
                            : 'Open one of the folders below, or read this one in full.'
                          : zh
                            ? '下面的“至少”都是下限，真实数字可能更大。'
                            : 'Every "at least" below is a lower bound. The real numbers can be higher.'}
                        {!firstLookStopped && report.reason && (
                          <div className="break-words">{serverText(report.reason)}</div>
                        )}
                      </div>
                    </div>
                    {firstLookStopped && (
                      <button
                        type="button"
                        onClick={() => setFullFor(folderKey)}
                        className="btn-primary shrink-0 rounded-xl px-3.5 py-1.5 font-medium"
                      >
                        {zh
                          ? `完整读取（最多 ${FULL_READ} 次 LIST 请求）`
                          : `Read in full (up to ${FULL_READ} LIST requests)`}
                      </button>
                    )}
                  </div>
                )}

                {!firstLookStopped && (
                  <div className={TILES} style={subtle}>
                    <Tile
                      label={zh ? '目录容量' : 'Folder size'}
                      value={bound(props.lang, report.state, formatBytes(report.bytes))}
                      note={`${bound(props.lang, report.state, report.objectCount.toLocaleString())} ${t(props.lang, 'objectsCount')}`}
                    />
                    <Tile
                      label={zh ? '存储费用（按目录价估算）' : 'Storage cost (list price estimate)'}
                      value={
                        report.monthlyUsd === undefined
                          ? zh
                            ? '未知'
                            : 'Unknown'
                          : `${bound(props.lang, report.state, usd(report.monthlyUsd, report.state))}${zh ? '/月' : '/mo'}`
                      }
                    />
                    <Tile
                      label={t(props.lang, 'smallFiles')}
                      value={bound(
                        props.lang,
                        report.state,
                        report.smallUnder128KiB.toLocaleString(),
                      )}
                      note={
                        report.minimumSizeExtraBytes > 0
                          ? `${zh ? '按最小计费单位多计' : 'Billed extra for minimum size'}: ${bound(props.lang, report.state, formatBytes(report.minimumSizeExtraBytes))}`
                          : undefined
                      }
                      alert={report.smallUnder128KiB > 0}
                    />
                    <div className="min-w-0 space-y-2 p-4 text-[11px]" style={subtle}>
                      <div style={muted}>
                        {t(props.lang, 'oldVersions')}
                        <div
                          className="text-[14px] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {count(report.oldVersions)}
                        </div>
                        {(report.oldVersions.count ?? 0) > 0 && (
                          <div>
                            {bound(
                              props.lang,
                              report.oldVersions.state,
                              formatBytes(report.oldVersions.bytes ?? 0),
                            )}
                            {report.oldVersions.monthlyUsd !== undefined &&
                              ` · ${usd(report.oldVersions.monthlyUsd)}${zh ? '/月' : '/mo'}`}
                          </div>
                        )}
                        {(report.oldVersions.deleteMarkers ?? 0) > 0 && (
                          <div>
                            {report.oldVersions.deleteMarkers!.toLocaleString()}{' '}
                            {t(props.lang, 'deleteMarkers')}
                          </div>
                        )}
                      </div>
                      <div style={muted}>
                        {t(props.lang, 'multipartUploads')}
                        <div
                          className="text-[14px] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {count(report.unfinishedUploads)}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <div className="surface-card rounded-2xl p-5">
                  <div className="mb-3.5 flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h3 className="text-[13px] font-semibold tracking-tight">
                        {firstLookStopped
                          ? zh
                            ? '找到的目录'
                            : 'Folders found'
                          : t(props.lang, 'treemapTitle')}
                      </h3>
                      <p className="mt-0.5 text-[12px]" style={muted}>
                        {exact
                          ? t(props.lang, 'treemapSubtitle')
                          : zh
                            ? '没读完时不显示占比。'
                            : 'No shares are shown while part of it is unread.'}
                      </p>
                    </div>
                    {props.onAskCopilot && !firstLookStopped && (
                      <button
                        type="button"
                        onClick={askForPlan}
                        className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium text-indigo-600 dark:text-indigo-400"
                        style={{ ...subtle, backgroundColor: 'var(--bg-canvas)' }}
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {zh ? 'Agent 降本建议' : 'Agent cost plan'}
                      </button>
                    )}
                  </div>
                  <Folders lang={props.lang} report={report} onDrill={props.onDrillPrefix} />
                </div>

                {!firstLookStopped && (
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className="surface-card rounded-2xl p-5">
                      <h3 className="mb-3.5 text-[13px] font-semibold tracking-tight">
                        {t(props.lang, 'sizeDistribution')}
                      </h3>
                      <div className="space-y-3">
                        {report.sizes.map((s, i) => {
                          const top = Math.max(1, ...report.sizes.map((x) => x.count))
                          // The first two ranges are below the minimum billed size of most classes.
                          const small = i < 2
                          return (
                            <div key={s.label} className="space-y-1.5">
                              <div className="flex justify-between gap-2 font-mono-num text-[12px]">
                                <span className="font-medium">{s.label}</span>
                                <span style={secondary}>
                                  {bound(props.lang, report.state, s.count.toLocaleString())}{' '}
                                  {t(props.lang, 'objectsCount')} ({formatBytes(s.bytes)})
                                </span>
                              </div>
                              <div
                                className="h-1.5 w-full overflow-hidden rounded-full"
                                style={{ backgroundColor: 'var(--bg-elevated)' }}
                              >
                                <div
                                  className={`h-full rounded-full ${small ? 'bg-amber-500/85' : 'bg-indigo-500/80'}`}
                                  style={{
                                    width: `${s.count > 0 ? Math.max(3, (s.count / top) * 100) : 0}%`,
                                  }}
                                />
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>

                    <div className="surface-card rounded-2xl p-5">
                      <h3 className="text-[13px] font-semibold tracking-tight">
                        {t(props.lang, 'storageClassesAndLargest')}
                      </h3>
                      {/* The provider's numbers for the whole bucket are complete at any size. */}
                      <div className="mt-3.5 mb-5">
                        {knownClasses && exact ? (
                          <Classes lang={props.lang} state="complete" classes={knownClasses} />
                        ) : (
                          <Classes
                            lang={props.lang}
                            state={report.state}
                            classes={report.classes}
                          />
                        )}
                      </div>
                      <div className="text-[11px] font-semibold" style={muted}>
                        {exact
                          ? t(props.lang, 'topLargest')
                          : zh
                            ? '已读到的最大对象'
                            : 'Largest objects read so far'}
                      </div>
                      <div className="mt-2 space-y-0.5">
                        {report.largest.slice(0, 6).map((obj) => (
                          <button
                            key={obj.key}
                            type="button"
                            onClick={() => props.onJumpToObject(obj.key)}
                            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-mono-num text-[12px] transition hover:bg-black/[0.035] dark:hover:bg-white/[0.04]"
                          >
                            <span className="truncate pr-3 text-indigo-600 dark:text-indigo-400">
                              {obj.key}
                            </span>
                            <span className="shrink-0" style={secondary}>
                              {formatBytes(obj.size)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}
