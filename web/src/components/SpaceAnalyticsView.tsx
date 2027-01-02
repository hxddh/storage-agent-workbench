/**
 * What a bucket holds and costs. The whole-bucket numbers come from the provider's own monitoring.
 * The open folder is read at once when it is small; a big one only when the person asks, with a
 * fixed number of requests. Numbers of a read that stopped are lower bounds and are shown as such.
 */
import { AlertTriangle, ChevronRight, Folder, RefreshCw, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, fetchOverview, messageOf, qs, serverText } from '../api'
import { classLabel, formatBytes, formatCount, formatDateTime, type Lang, t } from '../i18n'
import type {
  ClassCost,
  DiscoveredInventoryRef,
  FolderReport,
  InventoryReport,
  ReadState,
  SpaceReport,
  UnmanagedFolder,
} from '../types'
import { Kept, useShown } from './Kept'
import { LakehouseView } from './LakehouseView'
import { StatusBar, Toolbar, useShell } from './Shell'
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
  const zh = lang === 'zh'
  return (
    <table className="w-full">
      <thead className="text-[11px]" style={muted}>
        <tr>
          <th className="h-6 text-left font-normal">{t(lang, 'storageClass')}</th>
          <th className="h-6 text-right font-normal">{zh ? '容量' : 'Size'}</th>
          <th className="hidden h-6 text-right font-normal sm:table-cell">
            {t(lang, 'objectsCount')}
          </th>
          <th className="h-6 text-right font-normal">{zh ? '每月' : 'A month'}</th>
        </tr>
      </thead>
      <tbody>
        {props.classes.map((c) => (
          <tr key={c.storageClass} className="h-7 border-t" style={subtle}>
            <td>{classLabel(c.storageClass, lang)}</td>
            <td className="text-right">{bound(lang, state, formatBytes(c.bytes))}</td>
            <td className="hidden text-right sm:table-cell" style={secondary}>
              {c.objectCount === undefined ? '—' : bound(lang, state, formatCount(c.objectCount))}
            </td>
            <td className="text-right">
              {c.monthlyUsd === undefined
                ? zh
                  ? '没有价格数据'
                  : 'no price here'
                : bound(lang, state, usd(c.monthlyUsd, state))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Tile(props: { label: string; value: string; note?: string; alert?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px]" style={muted}>
        {props.label}
      </div>
      <div
        className={`break-words text-2xl font-semibold ${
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

const TILES = 'surface-card grid grid-cols-2 gap-x-6 gap-y-3 pt-4 lg:grid-cols-4'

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
      <div data-testid="bucket-totals">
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
    <div data-testid="bucket-totals" className="space-y-4">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h3 className="text-base font-semibold">{zh ? '整个桶' : 'Whole bucket'}</h3>
        <span className="text-[11px]" style={muted}>
          {zh
            ? `来自 ${serverText(totals.source)}，统计时间 ${formatDateTime(totals.asOf)}`
            : `From ${totals.source}, measured ${formatDateTime(totals.asOf)}`}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
        <Tile label={zh ? '容量' : 'Size'} value={formatBytes(totals.totalBytes)} />
        <Tile
          label={zh ? '对象数' : 'Objects'}
          value={
            totals.objectCount === undefined
              ? zh
                ? '未提供'
                : 'Not reported'
              : formatCount(totals.objectCount)
          }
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
        <Classes lang={lang} state="complete" classes={r.classes} />
      )}
      {totals.trend.length > 1 && <TrendLine lang={lang} points={totals.trend} />}
      {totals.notes.length > 0 && (
        <div className="text-[11px]" style={muted}>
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
    <div data-testid="size-causes" className="surface-card pt-4">
      <h3 className="font-semibold">{zh ? '可能在占空间的内容' : 'What may take the space'}</h3>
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
              className="link break-all"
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
  const top = Math.max(1, ...report.folders.map((f) => f.bytes))
  return (
    <>
      <div>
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
              style={subtle}
              className="flex min-h-7 w-full flex-wrap items-center gap-x-4 border-t px-1 text-left enabled:hover:bg-[var(--bg-hover)]"
            >
              <span className="flex min-w-0 flex-1 basis-40 items-center gap-2">
                {f.isFolder ? (
                  <Folder className="h-4 w-4 shrink-0 text-[var(--accent-text)]" />
                ) : (
                  <span className="w-4 shrink-0" />
                )}
                <span className="truncate">
                  {f.name === '(other)'
                    ? t(lang, 'otherPrefixes')
                    : f.name === '(files here)'
                      ? zh
                        ? '本层文件'
                        : 'Files here'
                      : f.name}
                </span>
                {small && (
                  <span className="shrink-0 text-[11px] text-amber-700 dark:text-amber-400">
                    {t(lang, 'smallFilesTag')}
                  </span>
                )}
              </span>
              {exact && (
                <span className="hidden h-1.5 w-40 shrink-0 overflow-hidden rounded-full bg-[var(--bg-field)] md:block">
                  <span
                    className="block h-full rounded-full bg-[var(--accent)]"
                    style={{ width: `${f.bytes > 0 ? Math.max(2, (f.bytes / top) * 100) : 0}%` }}
                  />
                </span>
              )}
              <span className="shrink-0 text-right" style={secondary}>
                {f.state !== 'complete' && f.objectCount === 0
                  ? zh
                    ? '大小未知'
                    : 'Size unknown'
                  : `${bound(lang, f.state, formatBytes(f.bytes))} · ${formatCount(f.objectCount)} ${t(lang, 'objectsCount')}`}
              </span>
              <span className="w-16 shrink-0 text-right">
                {exact
                  ? `${pct}%`
                  : f.state !== 'complete' && (
                      <span className="text-[11px] text-amber-700 dark:text-amber-300">
                        {f.state === 'unreadable'
                          ? zh
                            ? '无法读取'
                            : 'Unreadable'
                          : zh
                            ? '没读完'
                            : 'Not all read'}
                      </span>
                    )}
              </span>
            </button>
          )
        })}
      </div>
      {report.folders.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="link mt-2">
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
  onDrillPrefix: (prefix: string) => void
  onJumpToObject: (key: string) => void
  onAskCopilot?: (prompt: string) => void
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const shown = useShown()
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
  const { canAsk } = useShell()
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
  const loadingScopeRef = useRef('')
  const foundScopeRef = useRef('')
  const growingScopeRef = useRef('')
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

  // Reset synchronously on bucket or scope change so stale numbers never flash for 1 frame.
  const [shownBucketScope, setShownBucketScope] = useState(bucketScopeKey)
  if (shownBucketScope !== bucketScopeKey) {
    setShownBucketScope(bucketScopeKey)
    foundScopeRef.current = ''
    growingScopeRef.current = ''
    setActiveInventory(null)
    setCustomInvOpen(false)
    setCustomInvKey('')
    setLakehouseCount(null)
    setFound(null)
    setFullFor('')
  }
  const [shownScopeKey, setShownScopeKey] = useState(scopeKey)
  if (shownScopeKey !== scopeKey) {
    setShownScopeKey(scopeKey)
    loadedScopeRef.current = ''
    setLoading(false)
    setStopped(false)
    setOutdated(false)
    setSpace(null)
    setInventory(null)
    setError('')
  }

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
    if (!props.bucket) {
      setGrowing([])
      return
    }
    if (!shown || mode !== 'space' || growingScopeRef.current === bucketScopeKey) return
    setGrowing([])
    fetchOverview().then(
      ({ unmanaged }) => {
        if (gone) return
        growingScopeRef.current = bucketScopeKey
        setGrowing(
          unmanaged.folders.filter((f) => f.connection === props.conn && f.bucket === props.bucket),
        )
      },
      () => {
        // Only a hint. The numbers below do not need it.
      },
    )
    return () => {
      gone = true
    }
  }, [shown, props.conn, props.bucket, bucketScopeKey, mode])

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
        if (loadSeqRef.current === seq) {
          loadingScopeRef.current = ''
          setLoading(false)
        }
      }
    },
    [props.conn, props.bucket, props.prefix, full, effectiveInventory, scopeKey],
  )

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

  // A scan goes on while another page is open. It ends with the place that it is about.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the place is what ends it.
  useEffect(
    () => () => {
      abortRef.current?.abort()
      loadSeqRef.current += 1
      loadingScopeRef.current = ''
    },
    [scopeKey],
  )

  const spaceVisible = shown && mode === 'space'
  useEffect(() => {
    if (mode === 'space') return
    pendingInvKeyRef.current = null
    abortRef.current?.abort()
    loadSeqRef.current += 1
    loadingScopeRef.current = ''
    setLoading(false)
  }, [mode])
  useEffect(() => {
    if (!spaceVisible) return
    if (pendingInvKeyRef.current !== null) {
      if (invKey !== pendingInvKeyRef.current) return
      pendingInvKeyRef.current = null
    }
    if (stopped || loadedScopeRef.current === scopeKey) return
    if (loadingScopeRef.current !== scopeKey) void load()
  }, [spaceVisible, stopped, scopeKey, invKey, load])

  // An inventory answers for a bucket of any size, so look for one once per bucket.
  useEffect(() => {
    if (!spaceVisible || !props.bucket || foundScopeRef.current === bucketScopeKey) return
    const ac = new AbortController()
    void apiJson<{ inventories: DiscoveredInventoryRef[]; problems: string[] }>(
      `/api/analytics/inventories${qs({ conn: props.conn, bucket: props.bucket })}`,
      { signal: ac.signal },
    ).then(
      (res) => {
        if (ac.signal.aborted) return
        foundScopeRef.current = bucketScopeKey
        setFound(res)
      },
      (err) => {
        if (!ac.signal.aborted) setFound({ inventories: [], problems: [messageOf(err)] })
      },
    )
    return () => ac.abort()
  }, [spaceVisible, props.conn, props.bucket, bucketScopeKey])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce === 0 || nextNonce === lastRefreshNonceRef.current) return
    lastRefreshNonceRef.current = nextNonce
    if (!spaceVisible) loadedScopeRef.current = ''
    else if (full || effectiveInventory) setOutdated(true)
    else void load(true)
  }, [props.refreshNonce, spaceVisible, full, effectiveInventory, load])

  const stopScan = () => {
    abortRef.current?.abort()
    loadSeqRef.current += 1
    setLoading(false)
    setStopped(true)
  }

  // Empty segments are real: "a//b/" is not "a/b/".
  const segments = props.prefix.split('/').slice(0, -1)
  const totals = effectiveInventory ? undefined : space?.totals
  // Once seen in this bucket, the way to it stays.
  const [tablesIn, setTablesIn] = useState('')
  const seen = Boolean((effectiveInventory ? inventory : space?.folder)?.tables)
  useEffect(() => {
    if (seen || lakehouseCount) setTablesIn(bucketScopeKey)
  }, [seen, lakehouseCount, bucketScopeKey])
  const hasTables = tablesIn === bucketScopeKey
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
      : bound(props.lang, part.state, formatCount(part.count))

  const askForPlan = () => {
    if (!report) return
    const facts = `${bound(props.lang, report.state, formatCount(report.smallUnder128KiB))} ${zh ? '个小文件' : 'small files'}, ${zh ? '旧版本' : 'old versions'}: ${count(report.oldVersions)}, ${zh ? '未完成的分片上传' : 'incomplete uploads'}: ${count(report.unfinishedUploads)}`
    props.onAskCopilot?.(
      zh
        ? `目录 ${place} 的统计：${facts}。请给出最值得做的 3 项降本和生命周期优化。`
        : `Numbers for ${place}: ${facts}. Recommend the 3 most worthwhile cost and lifecycle actions.`,
    )
  }

  const back = (
    <button type="button" onClick={() => setActiveInventory(null)} className="btn">
      {zh ? '返回实时读取' : 'Back to the live read'}
    </button>
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <Toolbar
        tabs
        title={
          <div className="flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap">
            <button
              type="button"
              onClick={() => props.onDrillPrefix('')}
              className={`btn-ghost shrink-0 rounded px-1 ${segments.length === 0 ? 'font-semibold !text-[var(--text-primary)]' : ''}`}
            >
              {props.bucket}
            </button>
            {segments.map((seg, i) => {
              const p = `${segments.slice(0, i + 1).join('/')}/`
              return (
                <span key={p} className="flex min-w-0 items-center gap-1">
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-40" />
                  <button
                    type="button"
                    onClick={() => props.onDrillPrefix(p)}
                    className={`btn-ghost truncate rounded px-1 ${i === segments.length - 1 ? 'font-semibold !text-[var(--text-primary)]' : ''}`}
                  >
                    {seg || (zh ? '(空)' : '(empty)')}
                  </button>
                </span>
              )
            })}
          </div>
        }
      >
        {mode === 'space' && loading ? (
          <button
            type="button"
            onClick={stopScan}
            title={zh ? '停止' : 'Stop'}
            aria-label={zh ? '停止' : 'Stop'}
            className="icon-btn"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              if (mode === 'space') void load(true)
              else setLakehouseRescanNonce((n) => n + 1)
            }}
            title={t(props.lang, 'rescan')}
            aria-label={t(props.lang, 'rescan')}
            className="icon-btn"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        )}
      </Toolbar>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        {(hasTables || mode === 'lakehouse') && (
          <div className="mb-4 flex">
            <div className="segmented" role="tablist">
              {(['space', 'lakehouse'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={mode === m}
                  onClick={() => setMode(m)}
                >
                  {t(props.lang, m === 'space' ? 'analytics' : 'lakehouse')}
                  {m === 'lakehouse' && lakehouseCount ? ` ${lakehouseCount}` : ''}
                </button>
              ))}
            </div>
          </div>
        )}
        <Kept active={mode === 'lakehouse'}>
          <LakehouseView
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
              <div className="surface-card flex flex-wrap items-center justify-between gap-2 pt-4">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="text-base font-semibold break-all">
                    {place.replace(/\/?$/, '/')}
                  </span>
                  {effectiveInventory && inventory ? (
                    <>
                      <span>{zh ? '离线清单 · 0 LIST' : 'Offline inventory · 0 LIST'}</span>
                      <span className="break-all" style={muted}>
                        {inventory.source.manifestKey} ·{' '}
                        {formatCount(inventory.source.rowsProcessed)} {zh ? '行' : 'rows'}
                      </span>
                      {!exact && (
                        <span className="text-amber-700 dark:text-amber-300">
                          {t(props.lang, 'inventoryPartial')}
                        </span>
                      )}
                    </>
                  ) : exact && report ? (
                    <>
                      <span style={muted}>{zh ? '精确全量' : 'Exact'}</span>
                      <span className="font-mono-num" style={muted}>
                        {report.requests} {zh ? '次请求' : 'requests'}
                      </span>
                    </>
                  ) : null}
                  {readAt && (
                    <span data-testid="read-at" style={muted}>
                      {zh ? '读取于 ' : 'Read '}
                      {formatDateTime(readAt)}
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
                          className="link"
                        >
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
                        className="link"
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
                className="flex flex-wrap items-center gap-2"
              >
                <input
                  type="text"
                  value={customInvKey}
                  onChange={(e) => setCustomInvKey(e.target.value)}
                  placeholder={
                    zh
                      ? '输入 S3/OSS/COS 清单 manifest.json 或 .csv.gz / .parquet 路径...'
                      : 'Enter S3/OSS/COS Inventory manifest.json, .csv.gz, or .parquet key...'
                  }
                  className="field min-w-[220px] flex-1"
                />
                <button type="submit" className="btn-primary">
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
                {!full && (
                  <div className="appear-late" style={muted}>
                    {zh ? '正在读取…' : 'Reading…'}
                  </div>
                )}
              </div>
            ) : error ? (
              <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
                <AlertTriangle className="h-6 w-6 text-rose-500" />
                <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
                  {zh ? '空间分析失败' : 'Space analytics failed'}
                </div>
                <div className="max-w-md break-words text-xs" style={secondary}>
                  {error}
                </div>
                <button type="button" onClick={() => void load(true)} className="btn">
                  {zh ? '重试扫描' : 'Retry scan'}
                </button>
              </div>
            ) : stopped && !report ? (
              <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                <div className="text-[13px] font-semibold">
                  {zh ? '空间扫描已停止' : 'Space scan stopped'}
                </div>
                <button
                  type="button"
                  onClick={() => (full ? setFullFor('') : void load(true))}
                  className="btn-primary"
                >
                  {zh ? '重新扫描' : 'Rescan'}
                </button>
              </div>
            ) : report?.state === 'unreadable' ? (
              <div>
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
                    className="flex flex-wrap items-center justify-between gap-3"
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
                        className="btn-primary"
                      >
                        {zh
                          ? `完整读取（最多 ${FULL_READ} 次 LIST 请求）`
                          : `Read in full (up to ${FULL_READ} LIST requests)`}
                      </button>
                    )}
                  </div>
                )}

                {!firstLookStopped && (
                  <div className={TILES}>
                    <Tile
                      label={zh ? '目录容量' : 'Folder size'}
                      value={bound(props.lang, report.state, formatBytes(report.bytes))}
                      note={`${bound(props.lang, report.state, formatCount(report.objectCount))} ${t(props.lang, 'objectsCount')}`}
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
                      value={bound(props.lang, report.state, formatCount(report.smallUnder128KiB))}
                      note={
                        report.minimumSizeExtraBytes > 0
                          ? `${zh ? '按最小计费单位多计' : 'Billed extra for minimum size'}: ${bound(props.lang, report.state, formatBytes(report.minimumSizeExtraBytes))}`
                          : undefined
                      }
                      alert={report.smallUnder128KiB > 0}
                    />
                    <div className="min-w-0 space-y-1 text-[11px]">
                      <div style={muted}>
                        {t(props.lang, 'oldVersions')}
                        <div
                          className="text-base font-semibold"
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
                            {formatCount(report.oldVersions.deleteMarkers!)}{' '}
                            {t(props.lang, 'deleteMarkers')}
                          </div>
                        )}
                      </div>
                      <div style={muted}>
                        {t(props.lang, 'multipartUploads')}
                        <div
                          className="text-base font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {count(report.unfinishedUploads)}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <div className="surface-card pt-4">
                  <div className="mb-2 flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h3 className="font-semibold">
                        {firstLookStopped
                          ? zh
                            ? '找到的目录'
                            : 'Folders found'
                          : t(props.lang, 'treemapTitle')}
                      </h3>
                      <p className="mt-0.5 text-xs" style={muted}>
                        {exact
                          ? t(props.lang, 'treemapSubtitle')
                          : zh
                            ? '没读完时不显示占比。'
                            : 'No shares are shown while part of it is unread.'}
                      </p>
                    </div>
                    {canAsk && !firstLookStopped && (
                      <button type="button" onClick={askForPlan} className="btn">
                        {zh ? 'Agent 降本建议' : 'Agent cost plan'}
                      </button>
                    )}
                  </div>
                  <Folders lang={props.lang} report={report} onDrill={props.onDrillPrefix} />
                </div>

                {!firstLookStopped && (
                  <div className="grid grid-cols-1 gap-x-10 gap-y-4 lg:grid-cols-2">
                    <div className="surface-card pt-4">
                      <h3 className="mb-3.5 font-semibold">{t(props.lang, 'sizeDistribution')}</h3>
                      <div className="space-y-3">
                        {report.sizes.map((s, i) => {
                          const top = Math.max(1, ...report.sizes.map((x) => x.count))
                          // The first two ranges are below the minimum billed size of most classes.
                          const small = i < 2
                          return (
                            <div key={s.label} className="space-y-1.5">
                              <div className="flex justify-between gap-2 text-xs">
                                <span className="font-medium">{s.label}</span>
                                <span style={secondary}>
                                  {bound(props.lang, report.state, formatCount(s.count))}{' '}
                                  {t(props.lang, 'objectsCount')} ({formatBytes(s.bytes)})
                                </span>
                              </div>
                              <div
                                className="h-1.5 w-full overflow-hidden rounded-full"
                                style={{ backgroundColor: 'var(--bg-elevated)' }}
                              >
                                <div
                                  className={`h-full rounded-full ${small ? 'bg-amber-500' : 'bg-[var(--accent)]'}`}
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

                    <div className="surface-card pt-4">
                      <h3 className="font-semibold">{t(props.lang, 'storageClassesAndLargest')}</h3>
                      {/* The provider's numbers for the whole bucket are complete at any size. */}
                      <div className="mt-1 mb-4">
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
                            className="flex w-full items-center justify-between rounded px-1 py-1 text-left hover:bg-[var(--bg-hover)]"
                          >
                            <span className="truncate pr-3 text-[var(--accent-text)]">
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
      <StatusBar />
    </div>
  )
}
