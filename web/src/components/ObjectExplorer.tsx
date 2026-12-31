import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  ChevronRight,
  Copy,
  Database,
  Download,
  Eye,
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Layers,
  Link2,
  MoreHorizontal,
  RefreshCw,
  Search,
  Table2,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  apiJson,
  copyToClipboard,
  messageOf,
  qs,
  searchObjects,
  serverText,
  triggerSafeDownload,
} from '../api'
import { useChanges } from '../changes'
import { guard } from '../dirty'
import { formatBytes, formatTimeAgo, type Lang, t } from '../i18n'
import { IS_MAC, isTyping, uriSchemeOf } from '../platform'
import type { Intent, ListPage, ObjectEntry } from '../types'
import { BrandMark } from './BrandMark'
import { ContextMenu, type MenuItem, menuPoint } from './ContextMenu'
import { useShown } from './Kept'
import { isQueryableKey, ObjectInspector } from './ObjectInspector'

type SortKey = 'name' | 'size' | 'class' | 'modified'

function fileIconTile(entry: ObjectEntry) {
  if (entry.isFolder) {
    return <Folder className="h-4 w-4 shrink-0 text-indigo-500 dark:text-indigo-400" />
  }
  const lower = entry.name.toLowerCase()
  if (lower.endsWith('.parquet')) {
    return (
      <Table2 className="h-[15px] w-[15px] shrink-0 text-violet-500/85 dark:text-violet-400/90" />
    )
  }
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    return (
      <FileSpreadsheet className="h-[15px] w-[15px] shrink-0 text-emerald-600/80 dark:text-emerald-400/85" />
    )
  }
  if (
    lower.endsWith('.json') ||
    lower.endsWith('.jsonl') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.sql')
  ) {
    return (
      <FileCode2 className="h-[15px] w-[15px] shrink-0 text-amber-600/80 dark:text-amber-400/85" />
    )
  }
  if (
    lower.endsWith('.gz') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.zst') ||
    lower.endsWith('.tar')
  ) {
    return <FileArchive className="h-[15px] w-[15px] shrink-0 opacity-65" />
  }
  if (/\.(png|jpe?g|gif|webp|svg)$/.test(lower)) {
    return <FileImage className="h-[15px] w-[15px] shrink-0 opacity-65" />
  }
  return <FileText className="h-[15px] w-[15px] shrink-0 opacity-50" />
}

function classBadge(sc?: string) {
  if (!sc) return null
  const upper = sc.toUpperCase()
  if (upper === 'STANDARD') {
    return (
      <span
        className="font-mono-num text-[11px]"
        style={{ color: 'var(--text-muted)', opacity: 0.7 }}
      >
        Standard
      </span>
    )
  }
  const cls =
    upper.includes('GLACIER') || upper.includes('ARCHIVE')
      ? 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/20'
      : upper.includes('IA') || upper.includes('INFREQUENT')
        ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25'
        : 'bg-slate-500/8 text-slate-600 dark:text-slate-400 border-slate-500/15'
  return (
    <span
      className={`rounded-md border px-1.5 py-0.5 font-mono-num text-[11px] font-medium ${cls}`}
    >
      {sc}
    </span>
  )
}

export function getStorageClassOptions(provider?: string): string[] {
  if (provider === 'oss') return ['Standard', 'IA', 'Archive', 'ColdArchive']
  if (provider === 'bos') return ['STANDARD', 'STANDARD_IA']
  if (provider === 'cos') return ['STANDARD', 'STANDARD_IA', 'ARCHIVE', 'DEEP_ARCHIVE']
  return ['STANDARD', 'STANDARD_IA', 'GLACIER_IR', 'DEEP_ARCHIVE']
}

// Recursively traverse dropped files and folders via FileSystemEntry API,
// capturing all entries synchronously before any await so Chromium/Safari never invalidate DataTransferItemList.
export async function collectDroppedFiles(
  dt: DataTransfer,
): Promise<{ entries: Array<{ file: File; relPath: string }>; unreadable: string[] }> {
  const fromFilesList = () =>
    Array.from(dt.files || []).map((file) => ({
      file,
      relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }))

  const items = dt.items ? Array.from(dt.items) : []
  const hasEntries = items.some((it) => typeof (it as any).webkitGetAsEntry === 'function')
  if (!hasEntries) {
    return { entries: fromFilesList(), unreadable: [] }
  }

  // Synchronously capture all entries and fallback File handles before yielding to the microtask queue
  const fallbackFiles = fromFilesList()
  const syncEntries: any[] = []
  const directFiles: Array<{ file: File; relPath: string }> = []
  for (const it of items) {
    const entry = (it as any).webkitGetAsEntry?.()
    if (entry) {
      syncEntries.push(entry)
    } else if (it.kind === 'file') {
      const file = it.getAsFile?.()
      if (file) directFiles.push({ file, relPath: file.name })
    }
  }

  const out: Array<{ file: File; relPath: string }> = [...directFiles]
  const unreadable: string[] = []
  const walk = async (entry: any, basePath: string): Promise<void> => {
    const path = basePath ? `${basePath}/${entry.name}` : entry.name
    if (entry.isFile) {
      const file = await new Promise<File | null>((resolve) =>
        entry.file(
          (f: File) => resolve(f),
          () => resolve(null),
        ),
      )
      if (file) out.push({ file, relPath: path })
      else unreadable.push(path)
    } else if (entry.isDirectory) {
      const reader = entry.createReader()
      while (true) {
        const batch = await new Promise<any[]>((resolve) =>
          reader.readEntries(
            (res: any[]) => resolve(res || []),
            () => {
              unreadable.push(`${path}/`)
              resolve([])
            },
          ),
        )
        if (batch.length === 0) break
        for (const child of batch) await walk(child, path)
      }
    }
  }

  for (const entry of syncEntries) {
    await walk(entry, '')
  }
  return { entries: out.length + unreadable.length > 0 ? out : fallbackFiles, unreadable }
}

export function ObjectExplorer(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  prefix: string
  refreshNonce?: number
  selectedKeys: string[]
  modalOpen?: boolean
  maxUploadBytes?: number
  externalInspect?: {
    key: string
    tab?: 'preview' | 'sql' | 'meta' | 'versions'
    sql?: string
    nonce: number
  } | null
  onConsumeExternalInspect?: () => void
  headerLeading?: ReactNode
  headerTrailing?: ReactNode
  onPrefixChange: (prefix: string) => void
  onSelectedKeysChange: (keys: string[]) => void
  onInspectedKeyChange?: (key: string | null) => void
  onOpenLakehouse?: () => void
  /** Without keys, everything under `prefix`. */
  onOpenCopySync: (keys: string[], prefix?: string) => void
  onOpenInsights: (prefix: string) => void
  onAskCopilot: (prompt: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const zh = props.lang === 'zh'
  const [page, setPage] = useState<ListPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [searchFocused, setSearchFocused] = useState(false)
  const [recursiveMode, setRecursiveMode] = useState(false)
  const [searchState, setSearchState] = useState<{
    objects: ObjectEntry[]
    scanned: number
    truncated: boolean
    coverage: string
  } | null>(null)
  const [searching, setSearching] = useState(false)

  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [focusedIndex, setFocusedIndex] = useState<number>(-1)
  const [dragOver, setDragOver] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<{
    done: number
    total: number
    current: string
    loadedBytes: number
    totalBytes: number
  } | null>(null)
  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  /** A change from this view is being decided or sent. */
  const [busy, setBusy] = useState(false)
  const changes = useChanges()
  const storageClassOptions = useMemo(
    () => getStorageClassOptions(props.provider),
    [props.provider],
  )
  const [batchClass, setBatchClass] = useState(
    () => getStorageClassOptions(props.provider)[1] || 'STANDARD_IA',
  )
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; entry: ObjectEntry } | null>(null)
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false)
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false)

  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
  const inspectedKeyRef = useRef(inspectedKey)
  inspectedKeyRef.current = inspectedKey
  const [inspectorInitTab, setInspectorInitTab] = useState<'preview' | 'sql' | 'meta' | 'versions'>(
    'preview',
  )
  const [inspectorInitSql, setInspectorInitSql] = useState<{
    key: string
    sql: string
    nonce: number
  } | null>(null)
  const [presignRequest, setPresignRequest] = useState<{ key: string; nonce: number } | null>(null)
  const [inspectorExpanded, setInspectorExpanded] = useState(false)
  const [inspectorWidth, setInspectorWidth] = useState(660)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const mobileSearchInputRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const draggingRef = useRef(false)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const listSeqRef = useRef(0)
  const searchSeqRef = useRef(0)
  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const handledExternalInspectNonceRef = useRef<number>(0)
  const activeScopeRef = useRef({ conn: props.conn, bucket: props.bucket, prefix: props.prefix })
  activeScopeRef.current = { conn: props.conn, bucket: props.bucket, prefix: props.prefix }

  const uriScheme = uriSchemeOf(props.provider)
  const shown = useShown()
  /** Where a range of Shift starts: the last row that was clicked or chosen. */
  const anchorRef = useRef<string | null>(null)
  const actionsRef = useRef({ remove: (_: string[]) => {}, extendTo: (_: number) => {} })

  useEffect(() => {
    setBatchClass((cur) =>
      storageClassOptions.includes(cur) ? cur : storageClassOptions[1] || storageClassOptions[0]!,
    )
  }, [storageClassOptions])

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.()
    }
  }, [])

  const startResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      resizeCleanupRef.current?.()
      draggingRef.current = true
      const startX = e.clientX
      const startW = inspectorWidth
      const onMove = (ev: MouseEvent) => {
        if (!draggingRef.current) return
        const delta = startX - ev.clientX
        setInspectorWidth(Math.max(420, Math.min(window.innerWidth - 360, startW + delta)))
      }
      const cleanup = () => {
        draggingRef.current = false
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', cleanup)
        resizeCleanupRef.current = null
      }
      resizeCleanupRef.current = cleanup
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', cleanup)
    },
    [inspectorWidth],
  )

  const openInspector = useCallback(
    (key: string, tab: 'preview' | 'sql' | 'meta' | 'versions' = 'preview', presign = false) => {
      const go = () => {
        setInspectorInitTab(tab)
        setInspectedKey(key)
        setPresignRequest(presign ? { key, nonce: Date.now() } : null)
      }
      if (key === inspectedKeyRef.current) go()
      else guard(go)
    },
    [],
  )

  const closeInspector = useCallback(() => {
    guard(() => {
      setInspectorExpanded(false)
      setInspectedKey(null)
      setInspectorInitSql(null)
      setPresignRequest(null)
    })
  }, [])

  const goTo = (prefix: string) => guard(() => props.onPrefixChange(prefix))

  const loadList = useCallback(async () => {
    if (!props.bucket) return
    const seq = ++listSeqRef.current
    searchSeqRef.current += 1
    setLoading(true)
    setLoadingMore(false)
    setSearching(false)
    setError('')
    setSearchState(null)
    setFocusedIndex(-1)
    try {
      const res = await apiJson<ListPage>(
        `/api/objects${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix, maxKeys: 200 })}`,
      )
      if (listSeqRef.current !== seq) return
      setPage(res)
    } catch (err) {
      if (listSeqRef.current !== seq) return
      setError(messageOf(err))
    } finally {
      if (listSeqRef.current === seq) setLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  /** Reads the same view again: what was loaded and searched stays on screen. */
  const reload = async () => {
    if (searchState) return runRecursiveSearch(filter)
    if (!page) return loadList()
    const seq = ++listSeqRef.current
    const loaded = page.folders.length + page.objects.length
    setLoadingMore(false)
    try {
      const res = await apiJson<ListPage>(
        `/api/objects${qs({
          conn: props.conn,
          bucket: props.bucket,
          prefix: props.prefix,
          maxKeys: Math.min(1000, Math.max(200, loaded)),
        })}`,
      )
      if (listSeqRef.current !== seq) return
      setPage(res)
      setError('')
    } catch (err) {
      if (listSeqRef.current === seq) setError(messageOf(err))
    } finally {
      if (listSeqRef.current === seq) setLoading(false)
    }
  }
  const reloadRef = useRef(reload)
  reloadRef.current = reload

  const loadMore = async () => {
    if (!page?.nextCursor || loadingMore) return
    const seq = listSeqRef.current
    const scope = { conn: props.conn, bucket: props.bucket, prefix: props.prefix }
    setLoadingMore(true)
    try {
      const res = await apiJson<ListPage>(
        `/api/objects${qs({
          conn: scope.conn,
          bucket: scope.bucket,
          prefix: scope.prefix,
          maxKeys: 200,
          cursor: page.nextCursor,
        })}`,
      )
      if (
        listSeqRef.current !== seq ||
        activeScopeRef.current.conn !== scope.conn ||
        activeScopeRef.current.bucket !== scope.bucket ||
        activeScopeRef.current.prefix !== scope.prefix
      ) {
        return
      }
      setPage((prev) =>
        prev
          ? {
              ...res,
              folders: [...prev.folders, ...res.folders],
              objects: [...prev.objects, ...res.objects],
            }
          : res,
      )
    } catch (err) {
      if (listSeqRef.current === seq) {
        props.onNotify(messageOf(err), 'err')
      }
    } finally {
      if (listSeqRef.current === seq) setLoadingMore(false)
    }
  }

  /** Forgets the results, and an answer that is still on its way. */
  const dropSearch = () => {
    searchSeqRef.current += 1
    setSearching(false)
    setSearchState(null)
  }
  /** Results belong to the text they were searched with. */
  const changeFilter = (text: string) => {
    setFilter(text)
    if (searchState || searching) dropSearch()
  }
  const toggleRecursive = () => {
    const next = !recursiveMode
    setRecursiveMode(next)
    if (next && filter.trim()) void runRecursiveSearch(filter)
    else dropSearch()
  }

  const runRecursiveSearch = async (query: string) => {
    const clean = query.trim()
    if (!clean || !props.bucket) return
    const seq = ++searchSeqRef.current
    const scope = { conn: props.conn, bucket: props.bucket, prefix: props.prefix }
    setSearching(true)
    try {
      const res = await searchObjects({
        conn: scope.conn,
        bucket: scope.bucket,
        prefix: scope.prefix,
        q: clean,
        maxScan: 20_000,
      })
      if (
        searchSeqRef.current !== seq ||
        activeScopeRef.current.conn !== scope.conn ||
        activeScopeRef.current.bucket !== scope.bucket ||
        activeScopeRef.current.prefix !== scope.prefix
      ) {
        return
      }
      setSearchState({
        objects: res.objects || [],
        scanned: res.scanned ?? 0,
        truncated: Boolean(res.truncated),
        coverage: res.coverage ?? '',
      })
    } catch (err) {
      if (searchSeqRef.current === seq) {
        props.onNotify(messageOf(err), 'err')
      }
    } finally {
      if (searchSeqRef.current === seq) setSearching(false)
    }
  }

  // Clear search/filter/popover state when switching connection or bucket
  const bucketScopeKey = `${props.conn}\0${props.bucket}`
  const lastBucketScopeRef = useRef(bucketScopeKey)
  const [inspectedScope, setInspectedScope] = useState(bucketScopeKey)
  if (inspectedScope !== bucketScopeKey) {
    // During render, so the inspector never looks for the old key in the new bucket.
    setInspectedScope(bucketScopeKey)
    setInspectedKey(null)
  }
  useEffect(() => {
    if (lastBucketScopeRef.current === bucketScopeKey) return
    lastBucketScopeRef.current = bucketScopeKey
    setFilter('')
    setRecursiveMode(false)
    setSearchState(null)
    setNewFolderOpen(false)
    setNewFolderName('')
    setMobileSearchOpen(false)
    setMobileActionsOpen(false)
  }, [bucketScopeKey])

  useEffect(() => {
    setPage(null)
    void loadList()
    setInspectedKey(null)
    setPresignRequest(null)
    setInspectorExpanded(false)
    setCtxMenu(null)
  }, [loadList])

  const onConsumeExternalInspectRef = useRef(props.onConsumeExternalInspect)
  onConsumeExternalInspectRef.current = props.onConsumeExternalInspect

  useEffect(() => {
    const ext = props.externalInspect
    if (!ext || ext.nonce === handledExternalInspectNonceRef.current) return
    handledExternalInspectNonceRef.current = ext.nonce
    setInspectorInitTab(ext.tab || 'preview')
    setInspectorInitSql(ext.sql ? { key: ext.key, sql: ext.sql, nonce: ext.nonce } : null)
    setPresignRequest(null)
    setInspectedKey(ext.key)
    onConsumeExternalInspectRef.current?.()
  }, [props.externalInspect])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce > 0 && nextNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = nextNonce
      void reloadRef.current()
    }
  }, [props.refreshNonce])

  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify
  useEffect(() => {
    const closeMenus = () => setMobileActionsOpen(false)
    window.addEventListener('click', closeMenus)
    return () => window.removeEventListener('click', closeMenus)
  }, [])

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir(key === 'size' || key === 'modified' ? 'desc' : 'asc')
    }
  }

  const rows = useMemo<ObjectEntry[]>(() => {
    const baseFolders = searchState ? [] : page?.folders || []
    const baseObjects = searchState ? searchState.objects : page?.objects || []
    // Until Enter starts a search of the whole bucket, this filters what is loaded.
    const q = searchState ? '' : filter.trim().toLowerCase()

    const filtFolders = q
      ? baseFolders.filter((it) => it.name.toLowerCase().includes(q))
      : baseFolders
    const filtObjects = q
      ? baseObjects.filter((it) => it.name.toLowerCase().includes(q))
      : baseObjects

    const dirMul = sortDir === 'asc' ? 1 : -1
    const sortedFolders = [...filtFolders].sort((a, b) => a.name.localeCompare(b.name) * dirMul)
    const sortedObjects = [...filtObjects].sort((a, b) => {
      if (sortKey === 'size') return (a.size - b.size) * dirMul
      if (sortKey === 'class')
        return (a.storageClass || '').localeCompare(b.storageClass || '') * dirMul
      if (sortKey === 'modified')
        return (a.lastModified || '').localeCompare(b.lastModified || '') * dirMul
      return a.name.localeCompare(b.name) * dirMul
    })

    return [...sortedFolders, ...sortedObjects]
  }, [page, filter, searchState, sortKey, sortDir])

  // What cannot be seen is not selected, so no batch action can touch it.
  const { selectedKeys, onSelectedKeysChange } = props
  useEffect(() => {
    if (!page || selectedKeys.length === 0) return
    const visible = new Set(rows.map((r) => r.key))
    const kept = selectedKeys.filter((k) => visible.has(k))
    if (kept.length < selectedKeys.length) onSelectedKeysChange(kept)
  }, [page, rows, selectedKeys, onSelectedKeysChange])

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 46,
    overscan: 16,
  })

  // A list that was hidden while it scrolled was measured without a size. It has to look again.
  useLayoutEffect(() => {
    if (shown) scrollRef.current?.dispatchEvent(new Event('scroll'))
  }, [shown])

  const onInspectedRef = useRef(props.onInspectedKeyChange)
  onInspectedRef.current = props.onInspectedKeyChange
  useEffect(() => {
    onInspectedRef.current?.(inspectedKey)
  }, [inspectedKey])

  // Native macOS Finder / TablePlus keyboard ergonomics (isolated from modals, inspector, copilot & inputs)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // An open menu takes the keys itself.
      if (props.modalOpen || !shown || ctxMenu) return

      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        if (window.innerWidth < 1024) {
          setMobileSearchOpen(true)
          setTimeout(() => mobileSearchInputRef.current?.focus(), 20)
        } else {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        }
        return
      }

      if (e.key === 'Escape') {
        if (mobileActionsOpen) {
          e.preventDefault()
          setMobileActionsOpen(false)
          return
        }
      }

      const target = e.target as HTMLElement | null
      if (isTyping(target)) return

      const insideSecondaryPanel = Boolean(
        target?.closest('[data-inspector-panel="true"], [data-agent-panel="true"]'),
      )

      if (e.key === 'Escape' && inspectedKey) {
        e.preventDefault()
        if (inspectorExpanded) setInspectorExpanded(false)
        else closeInspector()
        return
      }

      if (insideSecondaryPanel || target?.closest('[role="dialog"]')) return

      if (e.key === 'Escape' && props.selectedKeys.length > 0) {
        e.preventDefault()
        props.onSelectedKeysChange([])
        return
      }

      const plainMod = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey
      if (plainMod && e.key.toLowerCase() === 'a') {
        // Text that is marked in a panel beside the list is what this key is about then.
        const marked = window.getSelection()?.anchorNode?.parentElement
        if (marked?.closest('[data-inspector-panel="true"], [data-agent-panel="true"]')) return
        e.preventDefault()
        // The list has the keys from here on, not the button that was pressed before.
        target?.blur?.()
        props.onSelectedKeysChange(rows.filter((r) => !r.isFolder).map((r) => r.key))
        return
      }
      if (target && target !== document.body && !target.closest('main')) return
      const focused = rows[focusedIndex]
      if (e.key === 'Delete' || (IS_MAC && plainMod && e.key === 'Backspace')) {
        const keys =
          props.selectedKeys.length > 0
            ? props.selectedKeys
            : focused && !focused.isFolder
              ? [focused.key]
              : []
        if (keys.length === 0 || e.repeat) return
        e.preventDefault()
        actionsRef.current.remove(keys)
        return
      }
      if ((e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && focused) {
        const box = scrollRef.current
          ?.querySelector(`[data-row="${focusedIndex}"]`)
          ?.getBoundingClientRect()
        if (!box) return
        e.preventDefault()
        setCtxMenu({ x: box.left + 40, y: box.bottom, entry: focused })
        return
      }

      const interactiveFocus =
        target &&
        Boolean(
          target.closest('button, a, input, [role="button"], [role="menuitem"], [role="dialog"]'),
        )

      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        if (window.innerWidth < 1024) {
          setMobileSearchOpen(true)
          setTimeout(() => mobileSearchInputRef.current?.focus(), 20)
        } else {
          searchInputRef.current?.focus()
        }
      } else if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !interactiveFocus) {
        if (focusedIndex >= 0 && rows[focusedIndex] && !rows[focusedIndex]!.isFolder) {
          e.preventDefault()
          const targetKey = rows[focusedIndex]!.key
          if (inspectedKey === targetKey) {
            closeInspector()
          } else {
            openInspector(targetKey)
          }
        } else if (inspectedKey) {
          e.preventDefault()
          closeInspector()
        }
      } else if (
        e.key === 'ArrowDown' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        rows.length > 0
      ) {
        e.preventDefault()
        if (interactiveFocus && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }
        setFocusedIndex((idx) => {
          const next = Math.min(rows.length - 1, idx + 1)
          rowVirtualizer.scrollToIndex(next, { align: 'auto' })
          return next
        })
        if (e.shiftKey) {
          actionsRef.current.extendTo(Math.min(rows.length - 1, focusedIndex + 1))
        } else anchorRef.current = rows[Math.min(rows.length - 1, focusedIndex + 1)]!.key
      } else if (e.key === 'ArrowUp' && !e.metaKey && !e.ctrlKey && !e.altKey && rows.length > 0) {
        e.preventDefault()
        if (interactiveFocus && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }
        setFocusedIndex((idx) => {
          const next = Math.max(0, idx <= 0 ? 0 : idx - 1)
          rowVirtualizer.scrollToIndex(next, { align: 'auto' })
          return next
        })
        if (e.shiftKey) actionsRef.current.extendTo(Math.max(0, focusedIndex - 1))
        else anchorRef.current = rows[Math.max(0, focusedIndex - 1)]!.key
      } else if (
        e.key === 'Enter' &&
        !interactiveFocus &&
        focusedIndex >= 0 &&
        rows[focusedIndex]
      ) {
        e.preventDefault()
        const entry = rows[focusedIndex]!
        if (entry.isFolder) guard(() => props.onPrefixChange(entry.key))
        else openInspector(entry.key)
      } else if (
        e.key === 'Backspace' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !interactiveFocus &&
        props.prefix
      ) {
        e.preventDefault()
        const here = props.prefix.replace(/\/$/, '')
        guard(() => props.onPrefixChange(here.slice(0, here.lastIndexOf('/') + 1)))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    props.modalOpen,
    shown,
    props.selectedKeys,
    props.onSelectedKeysChange,
    ctxMenu,
    mobileActionsOpen,
    rows,
    focusedIndex,
    inspectedKey,
    inspectorExpanded,
    props.prefix,
    props.onPrefixChange,
    openInspector,
    closeInspector,
    rowVirtualizer,
  ])

  const uploadingRef = useRef(false)
  const uploadEntries = async (entries: Array<{ file: File; relPath: string }>) => {
    if (entries.length === 0 || !props.bucket) return
    if (uploadingRef.current) {
      props.onNotify(
        zh ? '上一批还没有上传完，请稍后再试' : 'The last upload has not finished yet',
        'err',
      )
      return
    }
    const { conn, bucket, prefix } = props
    const maxBytes = props.maxUploadBytes
    const fits = entries.filter(({ file, relPath }) => {
      if (!maxBytes || file.size <= maxBytes) return true
      const limit = formatBytes(maxBytes)
      props.onNotify(
        props.lang === 'zh'
          ? `${relPath}: 超出单文件上传上限 (${limit})，可通过 SAGENT_MAX_UPLOAD_BYTES 调整`
          : `${relPath}: exceeds the upload limit (${limit}; change it with SAGENT_MAX_UPLOAD_BYTES)`,
        'err',
      )
      return false
    })
    if (fits.length === 0) return
    const progress = (i: number, loadedBytes: number, totalBytes: number) =>
      setUploadProgress({
        done: i,
        total: fits.length,
        current: fits[i]!.relPath,
        loadedBytes,
        totalBytes,
      })
    uploadingRef.current = true
    try {
      const results = await changes.upload(
        fits.map(({ file, relPath }) => ({
          conn,
          bucket,
          key: `${prefix}${relPath.replace(/^\/+/, '')}`,
          body: file,
          contentType: file.type,
        })),
        progress,
      )
      const done = fits.filter((_, i) => results[i]?.status === 'applied')
      const failed = fits.filter((_, i) => results[i]?.status !== 'applied')
      // All null means the person said no.
      if (failed.length > 0 && results.some(Boolean)) {
        const names = failed
          .slice(0, 3)
          .map((f) => f.relPath)
          .join(', ')
        props.onNotify(
          props.lang === 'zh'
            ? `已上传 ${done.length} 个，${failed.length} 个没有上传：${names}${failed.length > 3 ? ' 等' : ''}`
            : `Uploaded ${done.length}, not uploaded ${failed.length}: ${names}${failed.length > 3 ? ', …' : ''}`,
          'err',
        )
        return
      }
      if (done.length === 0) return
      const what = done.length === 1 ? done[0]!.relPath : `${done.length}`
      props.onNotify(
        props.lang === 'zh'
          ? `已上传 ${what}${done.length > 1 ? ' 个对象' : ''}`
          : `Uploaded ${what}${done.length > 1 ? ' objects' : ''}`,
      )
    } finally {
      uploadingRef.current = false
      setUploadProgress(null)
    }
  }

  const run = async (intent: Intent) => {
    if (busy) return null
    setBusy(true)
    try {
      return await changes.run({ conn: props.conn, bucket: props.bucket, intent })
    } finally {
      setBusy(false)
    }
  }

  const handleCreateFolder = async () => {
    const clean = newFolderName.trim().replace(/^\/+|\/+$/g, '')
    if (!clean) return
    const done = await run({ type: 'folder', prefix: `${props.prefix}${clean}/` })
    if (done?.status !== 'applied') return
    setNewFolderName('')
    setNewFolderOpen(false)
  }

  const handleDeleteKeys = async (keys: string[]) => {
    if (keys.length === 0) return
    const { conn, bucket } = props
    const done = await run({ type: 'delete', items: keys.map((key) => ({ key })) })
    if (done?.status !== 'applied') return
    if (activeScopeRef.current.conn !== conn || activeScopeRef.current.bucket !== bucket) return
    props.onSelectedKeysChange([])
    if (inspectedKeyRef.current && keys.includes(inspectedKeyRef.current)) closeInspector()
  }

  // Empty segments are real: "a//b/" is not "a/b/".
  const segments = props.prefix.split('/').slice(0, -1)
  const selectedSet = useMemo(() => new Set(props.selectedKeys), [props.selectedKeys])

  /** Selects the files from the last chosen row to this one, as file managers do. */
  const extendTo = (index: number) => {
    const from = rows.findIndex((r) => r.key === anchorRef.current)
    const start = from < 0 ? Math.max(0, focusedIndex) : from
    const range = rows.slice(Math.min(start, index), Math.max(start, index) + 1)
    if (from < 0) anchorRef.current = rows[start]?.key ?? null
    props.onSelectedKeysChange(range.filter((r) => !r.isFolder).map((r) => r.key))
  }
  actionsRef.current = { remove: (keys) => void handleDeleteKeys(keys), extendTo }

  const download = (entry: ObjectEntry) =>
    void triggerSafeDownload(
      `/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: entry.key })}`,
      { filename: entry.name, onError: (msg) => onNotifyRef.current(msg, 'err') },
    )
  const copyUri = (key: string) =>
    void copyToClipboard(`${uriScheme}://${props.bucket}/${key}`).then((ok) =>
      onNotifyRef.current(
        ok ? t(props.lang, 'copied') : zh ? '剪贴板写入失败' : 'Copy failed',
        ok ? 'ok' : 'err',
      ),
    )

  const menuItems = (entry: ObjectEntry): MenuItem[] => {
    const copy = { label: t(props.lang, 'copyUri'), icon: Copy, run: () => copyUri(entry.key) }
    if (entry.isFolder) {
      return [
        { label: zh ? '打开' : 'Open', icon: FolderOpen, run: () => goTo(entry.key) },
        copy,
        {
          label: zh ? '看空间与成本' : 'Space and cost',
          icon: BarChart3,
          run: () => props.onOpenInsights(entry.key),
        },
        {
          label: zh ? '同步到其他位置' : 'Sync to another place',
          icon: ArrowRightLeft,
          run: () => props.onOpenCopySync([], entry.key),
        },
      ]
    }
    // A right click on one of several selected files is about all of them.
    const keys = selectedSet.has(entry.key) ? props.selectedKeys : [entry.key]
    const n = keys.length
    const all: MenuItem[] = [
      {
        label: n > 1 ? `${t(props.lang, 'copy')} (${n})` : t(props.lang, 'copySync'),
        icon: ArrowRightLeft,
        run: () => props.onOpenCopySync(keys),
      },
      {
        label: n > 1 ? `${t(props.lang, 'delete')} (${n})` : t(props.lang, 'delete'),
        icon: Trash2,
        danger: true,
        disabled: busy,
        run: () => void handleDeleteKeys(keys),
      },
    ]
    if (n > 1) return all
    return [
      { label: t(props.lang, 'preview'), icon: Eye, run: () => openInspector(entry.key) },
      ...(isQueryableKey(entry.key)
        ? [
            {
              label: t(props.lang, 'sqlQuery'),
              icon: Database,
              run: () => openInspector(entry.key, 'sql'),
            },
          ]
        : []),
      { label: t(props.lang, 'download'), icon: Download, run: () => download(entry) },
      copy,
      {
        label: t(props.lang, 'presign'),
        icon: Link2,
        run: () => openInspector(entry.key, 'preview', true),
      },
      ...all,
    ]
  }

  const toggleSelect = (key: string) => {
    anchorRef.current = key
    const next = new Set(props.selectedKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    props.onSelectedKeysChange([...next])
  }

  const renderSortIcon = (k: SortKey) => {
    if (sortKey !== k) return <ArrowUpDown className="h-3 w-3 opacity-30" />
    return sortDir === 'asc' ? (
      <ArrowUp className="h-3 w-3 text-indigo-500 dark:text-indigo-400" />
    ) : (
      <ArrowDown className="h-3 w-3 text-indigo-500 dark:text-indigo-400" />
    )
  }

  return (
    <div
      className="relative flex h-full flex-col overflow-hidden"
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setDragOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDragOver(false)
        void collectDroppedFiles(e.dataTransfer)
          .then(({ entries, unreadable }) => {
            if (unreadable.length > 0) {
              const names = unreadable.slice(0, 3).join(', ') + (unreadable.length > 3 ? ', …' : '')
              props.onNotify(
                zh
                  ? `${unreadable.length} 项无法读取，没有上传：${names}`
                  : `Could not read ${unreadable.length}, not uploaded: ${names}`,
                'err',
              )
            }
            if (entries.length > 0) void uploadEntries(entries)
          })
          .catch((err) => props.onNotify(messageOf(err), 'err'))
      }}
    >
      {/* Frosted Drag Overlay */}
      {dragOver && (
        <div className="surface-glass pointer-events-none absolute inset-4 z-30 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-indigo-400/70">
          <Upload className="mb-2 h-8 w-8 text-indigo-400" />
          <div className="text-sm font-medium">
            {t(props.lang, 'dropToUpload')} {props.bucket}/{props.prefix}
          </div>
          <div className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            {zh ? '支持单文件、多文件与整个文件夹直接拖入' : 'Supports files and entire folders'}
          </div>
        </div>
      )}

      {/* ONE Unified, Ultra-Clean 52px Workspace Header */}
      <header
        data-tauri-drag-region="deep"
        className="flex h-[52px] shrink-0 items-center justify-between gap-1.5 border-b px-3 sm:gap-3 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="group flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap text-[13px]">
          {props.headerLeading}
          <button
            type="button"
            onClick={() => goTo('')}
            title={props.bucket}
            className={`btn-ghost min-w-0 truncate rounded-lg px-1.5 py-1 font-semibold tracking-[-0.015em] sm:shrink-0 sm:px-2 ${
              segments.length > 0 ? 'max-w-[116px] sm:max-w-none' : ''
            }`}
            style={{ color: 'var(--text-primary)' }}
          >
            {props.bucket}
          </button>
          {segments.map((seg, i) => {
            const target = `${segments.slice(0, i + 1).join('/')}/`
            return (
              <span key={target} className="flex min-w-0 items-center gap-0.5">
                <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-30" />
                <button
                  type="button"
                  onClick={() => goTo(target)}
                  className="btn-ghost truncate rounded-lg px-1.5 py-1 font-medium"
                >
                  {seg || (zh ? '(空)' : '(empty)')}
                </button>
              </span>
            )
          })}
          {page && !searchState && (
            <span
              className="ml-1 hidden shrink-0 font-mono-num text-[11px] sm:inline"
              style={{ color: 'var(--text-muted)' }}
            >
              {page.folders.length + page.objects.length}
            </span>
          )}
          {recursiveMode && !searchState && !searching && filter.trim() && (
            <span className="ml-1.5 hidden shrink-0 text-[11px] text-indigo-600 sm:inline dark:text-indigo-300">
              {zh ? '按回车搜索' : 'Press Enter to search'}
            </span>
          )}
          {searchState && (
            <span className="ml-1.5 hidden shrink-0 items-center gap-1.5 sm:inline-flex">
              <span
                className="font-mono-num text-[11px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {zh
                  ? `${searchState.objects.length} 命中 · 已扫 ${searchState.scanned}`
                  : `${searchState.objects.length} found · ${searchState.scanned} scanned`}
              </span>
              {searchState.truncated && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-mono-num text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  {zh ? '未搜完' : 'Not all searched'}
                </span>
              )}
            </span>
          )}
          {props.onOpenLakehouse &&
            page?.folders.some(
              (f) =>
                f.name === '_delta_log' ||
                f.name === 'metadata' ||
                f.name === 'delta_orders' ||
                f.name === 'iceberg_events',
            ) && (
              <button
                type="button"
                onClick={props.onOpenLakehouse}
                title={t(props.lang, 'lakehouseTitle')}
                className="ml-1 hidden shrink-0 items-center gap-1 rounded-full bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-700 transition hover:bg-violet-500/18 dark:text-violet-300 md:inline-flex"
              >
                <Table2 className="h-3 w-3" />
                {t(props.lang, 'lakehouse')}
              </button>
            )}
          <button
            type="button"
            title={t(props.lang, 'copyUri')}
            aria-label={t(props.lang, 'copyUri')}
            onClick={() => {
              void copyToClipboard(`${uriScheme}://${props.bucket}/${props.prefix}`).then((ok) =>
                onNotifyRef.current(
                  ok ? t(props.lang, 'copied') : zh ? '剪贴板写入失败' : 'Copy failed',
                  ok ? 'ok' : 'err',
                ),
              )
            }}
            className="btn-ghost ml-0.5 hidden shrink-0 rounded-md p-1 opacity-0 transition group-hover:opacity-100 focus-visible:opacity-100 sm:inline-flex"
          >
            <Copy className="h-3 w-3" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {/* Compact Search Toggle (<lg keeps 390px mobile & 768px tablet headers clean with zero bucket truncation) */}
          <button
            type="button"
            onClick={() => {
              const next = !mobileSearchOpen
              setMobileSearchOpen(next)
              if (next) setTimeout(() => mobileSearchInputRef.current?.focus(), 20)
            }}
            title={t(props.lang, 'searchPlaceholder')}
            aria-label={zh ? '搜索对象' : 'Search objects'}
            className={`flex h-8 w-8 items-center justify-center rounded-xl transition lg:hidden ${
              mobileSearchOpen || filter || recursiveMode
                ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                : 'btn-ghost'
            }`}
          >
            <Search className="h-3.5 w-3.5" />
          </button>

          {/* Desktop Whisper-Quiet Search Capsule (reveals All-Bucket toggle on focus or active) */}
          <div
            className="hidden items-center overflow-hidden rounded-xl border transition focus-within:border-indigo-500/60 lg:flex"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
          >
            <Search
              className="pointer-events-none ml-2.5 h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              ref={searchInputRef}
              value={filter}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              onChange={(e) => changeFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && recursiveMode && !e.nativeEvent.isComposing) {
                  void runRecursiveSearch(filter)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  searchInputRef.current?.blur()
                }
              }}
              placeholder={
                recursiveMode
                  ? t(props.lang, 'searchAllPlaceholder')
                  : t(props.lang, 'searchPlaceholder')
              }
              className="w-36 bg-transparent px-2 py-1 text-[12px] outline-none transition-[width] focus:w-44"
              style={{ color: 'var(--text-primary)' }}
            />
            {(searchFocused || recursiveMode || filter.length > 0) && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                title={zh ? '切换全桶递归搜索' : 'Toggle recursive search'}
                onClick={toggleRecursive}
                className={`flex items-center gap-1 border-l px-2 py-1 text-[11px] font-medium transition ${
                  recursiveMode
                    ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                    : 'btn-ghost'
                }`}
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <Globe className={`h-3 w-3 ${searching ? 'animate-spin' : ''}`} />
                {t(props.lang, 'allBucket')}
              </button>
            )}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) {
                void uploadEntries(
                  Array.from(e.target.files).map((file) => ({ file, relPath: file.name })),
                )
              }
              e.target.value = ''
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title={t(props.lang, 'upload')}
            className="btn-primary flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium sm:px-3"
          >
            <Upload className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t(props.lang, 'upload')}</span>
          </button>

          {/* Mobile Secondary Actions Overflow Trigger (New Folder / Copy Sync / Refresh) */}
          <div className="relative sm:hidden">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setMobileActionsOpen((v) => !v)
              }}
              title={zh ? '更多操作' : 'More actions'}
              aria-label={zh ? '更多操作' : 'More actions'}
              className={`flex h-8 w-8 items-center justify-center rounded-xl transition ${
                mobileActionsOpen
                  ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                  : 'btn-ghost'
              }`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
            {mobileActionsOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="surface-glass animate-modal absolute top-10 right-0 z-40 w-44 rounded-xl p-1 text-xs"
              >
                <button
                  type="button"
                  onClick={() => {
                    setMobileActionsOpen(false)
                    setNewFolderOpen((v) => !v)
                  }}
                  className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left"
                >
                  <FolderPlus className="h-3.5 w-3.5 text-indigo-500" />
                  {t(props.lang, 'newFolder')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileActionsOpen(false)
                    props.onOpenCopySync(props.selectedKeys)
                  }}
                  className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  {t(props.lang, 'copySync')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileActionsOpen(false)
                    void reload()
                  }}
                  className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                  {t(props.lang, 'refresh')}
                </button>
              </div>
            )}
          </div>

          {/* Desktop Borderless Whisper-Quiet Action Icons */}
          <div className="hidden items-center gap-0.5 sm:inline-flex">
            <button
              type="button"
              onClick={() => setNewFolderOpen((v) => !v)}
              title={t(props.lang, 'newFolder')}
              className="btn-ghost rounded-lg p-1.5"
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => props.onOpenCopySync(props.selectedKeys)}
              title={t(props.lang, 'copySync')}
              className="btn-ghost rounded-lg p-1.5"
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void reload()}
              title={t(props.lang, 'refresh')}
              className="btn-ghost rounded-lg p-1.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {props.headerTrailing}
        </div>
      </header>

      {/* Expandable Compact Search Bar (<lg) */}
      {(mobileSearchOpen || searchState) && (
        <div
          className="flex flex-wrap items-center gap-2 border-b px-3 py-2 lg:hidden"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
        >
          <div
            className="flex min-w-0 flex-1 items-center overflow-hidden rounded-xl border transition focus-within:border-indigo-500/60"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
          >
            <Search
              className="pointer-events-none ml-2.5 h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              ref={mobileSearchInputRef}
              value={filter}
              onChange={(e) => changeFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && recursiveMode && !e.nativeEvent.isComposing) {
                  void runRecursiveSearch(filter)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setMobileSearchOpen(false)
                }
              }}
              placeholder={
                recursiveMode
                  ? t(props.lang, 'searchAllPlaceholder')
                  : t(props.lang, 'searchPlaceholder')
              }
              className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-[12px] outline-none"
              style={{ color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              onClick={toggleRecursive}
              className={`flex shrink-0 items-center gap-1 border-l px-2.5 py-1.5 text-[11px] font-medium transition ${
                recursiveMode
                  ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                  : 'btn-ghost'
              }`}
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <Globe className={`h-3 w-3 ${searching ? 'animate-spin' : ''}`} />
              {t(props.lang, 'allBucket')}
            </button>
          </div>
          {searchState && (
            <div className="flex w-full items-center gap-1.5 text-[11px]">
              <span
                className="rounded-full px-2 py-0.5 font-mono-num"
                style={{ backgroundColor: 'var(--bg-panel)', color: 'var(--text-secondary)' }}
              >
                {zh
                  ? `${searchState.objects.length} 命中 · 已扫 ${searchState.scanned}`
                  : `${searchState.objects.length} found · ${searchState.scanned} scanned`}
              </span>
              {searchState.truncated && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-mono-num text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  {zh ? '未搜完' : 'Not all searched'}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {searchState?.truncated && searchState.coverage && (
        <div
          data-testid="search-coverage"
          className="break-words border-b px-4 py-1.5 text-[12px] text-amber-800 dark:text-amber-300"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {serverText(searchState.coverage)}
        </div>
      )}

      {/* Inline New Folder Bar */}
      {newFolderOpen && (
        <div
          className="flex flex-wrap items-center gap-2 border-b px-3 py-2.5 sm:px-5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
        >
          <input
            autoFocus
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleCreateFolder()
              else if (e.key === 'Escape') {
                e.preventDefault()
                setNewFolderOpen(false)
              }
            }}
            placeholder={zh ? '输入新目录名...' : 'folder-name'}
            className="min-w-0 flex-1 rounded-xl border px-3 py-1.5 text-xs outline-none focus:border-indigo-500 sm:w-64 sm:flex-none"
            style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleCreateFolder()}
            className="btn-primary rounded-xl px-3.5 py-1.5 text-xs font-medium"
          >
            {busy ? t(props.lang, 'saving') : t(props.lang, 'create')}
          </button>
          <button
            type="button"
            onClick={() => setNewFolderOpen(false)}
            className="btn-ghost rounded-xl px-2.5 py-1.5 text-xs"
          >
            {t(props.lang, 'cancel')}
          </button>
        </div>
      )}

      {/* Main Split: Borderless Floating Pill File List + Modular ObjectInspector */}
      <div className="relative flex flex-1 overflow-hidden">
        {!inspectorExpanded && (
          <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* Whisper-Quiet Responsive Column Headers */}
            <div
              className={`grid items-center px-3 pt-3 pb-1.5 text-[11px] font-medium select-none sm:px-6 ${
                inspectedKey
                  ? 'grid-cols-[26px_minmax(0,1fr)_72px]'
                  : 'grid-cols-[26px_minmax(0,1fr)_68px_32px] sm:grid-cols-[26px_minmax(0,1fr)_82px_104px_32px] lg:grid-cols-[26px_minmax(0,1fr)_92px_120px_108px_88px]'
              }`}
              style={{ color: 'var(--text-muted)' }}
            >
              <div />
              <button
                type="button"
                onClick={() => toggleSort('name')}
                className="flex items-center gap-1 text-left transition hover:text-indigo-500 dark:hover:text-indigo-400"
              >
                {t(props.lang, 'colName')} {renderSortIcon('name')}
              </button>
              <button
                type="button"
                onClick={() => toggleSort('size')}
                className="flex items-center justify-end gap-1 transition hover:text-indigo-500 dark:hover:text-indigo-400"
              >
                {t(props.lang, 'colSize')} {renderSortIcon('size')}
              </button>
              {!inspectedKey && (
                <button
                  type="button"
                  onClick={() => toggleSort('class')}
                  className="hidden items-center justify-center gap-1 transition hover:text-indigo-500 dark:hover:text-indigo-400 sm:flex"
                >
                  {t(props.lang, 'colClass')} {renderSortIcon('class')}
                </button>
              )}
              {!inspectedKey && (
                <button
                  type="button"
                  onClick={() => toggleSort('modified')}
                  className="hidden items-center justify-end gap-1 transition hover:text-indigo-500 dark:hover:text-indigo-400 lg:flex"
                >
                  {t(props.lang, 'colModified')} {renderSortIcon('modified')}
                </button>
              )}
              {!inspectedKey && <div />}
            </div>

            {error ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <div className="max-w-md text-xs text-rose-600 dark:text-rose-400">{error}</div>
                <button
                  type="button"
                  onClick={() => void loadList()}
                  className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-medium"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {zh ? '重试加载' : 'Retry'}
                </button>
              </div>
            ) : (
              <div ref={scrollRef} className="flex-1 overflow-y-auto px-2 pb-16 sm:px-3">
                {loading && rows.length === 0 ? (
                  <div className="space-y-1.5 px-2 pt-1">
                    {[0, 1, 2, 3, 4, 5].map((k) => (
                      <div
                        key={k}
                        className="flex h-[44px] items-center justify-between rounded-xl px-2.5"
                      >
                        <div className="flex items-center gap-3">
                          <div className="h-4 w-4 animate-pulse rounded bg-current opacity-10" />
                          <div
                            className="h-3.5 animate-pulse rounded bg-current opacity-10"
                            style={{ width: `${120 + ((k * 37) % 110)}px` }}
                          />
                        </div>
                        <div className="h-3 w-12 animate-pulse rounded bg-current opacity-8" />
                      </div>
                    ))}
                  </div>
                ) : rows.length === 0 && !loading ? (
                  <div
                    className="flex h-64 flex-col items-center justify-center gap-2.5 text-xs"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Folder className="h-9 w-9 opacity-25" />
                    <div>
                      {recursiveMode && !searchState && filter.trim()
                        ? zh
                          ? '已载入的对象里没有匹配，按回车搜索整个桶。'
                          : 'No match in what is loaded. Press Enter to search the whole bucket.'
                        : searchState || filter.trim()
                          ? t(props.lang, 'noSearchMatch')
                          : t(props.lang, 'emptyPrefix')}
                    </div>
                  </div>
                ) : (
                  <div
                    style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}
                  >
                    {rowVirtualizer.getVirtualItems().map((vRow) => {
                      const entry = rows[vRow.index]!
                      const isSelected = selectedSet.has(entry.key)
                      const isInspected = inspectedKey === entry.key
                      const isFocused = focusedIndex === vRow.index
                      return (
                        <div
                          key={entry.key}
                          data-row={vRow.index}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            height: `${vRow.size - 2}px`,
                            transform: `translateY(${vRow.start}px)`,
                            backgroundColor:
                              isInspected || isSelected
                                ? 'var(--accent-soft)'
                                : isFocused
                                  ? 'var(--bg-hover)'
                                  : undefined,
                          }}
                          className={`group grid cursor-pointer items-center rounded-xl px-2 text-[13px] transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.045] sm:px-3 ${
                            isFocused ? 'ring-1 ring-inset ring-indigo-500/35' : ''
                          } ${
                            inspectedKey
                              ? 'grid-cols-[26px_minmax(0,1fr)_72px]'
                              : 'grid-cols-[26px_minmax(0,1fr)_68px_32px] sm:grid-cols-[26px_minmax(0,1fr)_82px_104px_32px] lg:grid-cols-[26px_minmax(0,1fr)_92px_120px_108px_88px]'
                          }`}
                          onMouseDown={(e) => {
                            // Shift would mark the text between the two clicks.
                            if (e.shiftKey) e.preventDefault()
                          }}
                          onClick={(e) => {
                            setFocusedIndex(vRow.index)
                            if (e.shiftKey) return extendTo(vRow.index)
                            if (e.metaKey || e.ctrlKey) {
                              if (!entry.isFolder) toggleSelect(entry.key)
                              return
                            }
                            anchorRef.current = entry.key
                            if (entry.isFolder) goTo(entry.key)
                            else openInspector(entry.key)
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            setFocusedIndex(vRow.index)
                            setCtxMenu({ ...menuPoint(e), entry })
                          }}
                        >
                          <div onClick={(e) => e.stopPropagation()}>
                            {!entry.isFolder && (
                              <input
                                type="checkbox"
                                checked={isSelected}
                                aria-label={zh ? `选择 ${entry.name}` : `Select ${entry.name}`}
                                onChange={(e) => {
                                  if ((e.nativeEvent as MouseEvent).shiftKey) extendTo(vRow.index)
                                  else toggleSelect(entry.key)
                                }}
                                className={`h-3.5 w-3.5 cursor-pointer rounded accent-indigo-500 transition ${
                                  isSelected
                                    ? 'opacity-100'
                                    : props.selectedKeys.length > 0
                                      ? 'opacity-55 hover:opacity-100'
                                      : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                                }`}
                              />
                            )}
                          </div>
                          <div className="flex min-w-0 items-center gap-2.5 pr-1.5 sm:pr-2">
                            {fileIconTile(entry)}
                            <span
                              className={`truncate ${
                                entry.isFolder ? 'font-medium' : 'font-normal'
                              }`}
                            >
                              {entry.name || (zh ? '(空名称)' : '(empty name)')}
                            </span>
                          </div>
                          <div
                            className="font-mono-num text-right text-[12px]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {entry.isFolder ? '—' : formatBytes(entry.size)}
                          </div>
                          {!inspectedKey && (
                            <div className="hidden justify-center sm:flex">
                              {entry.isFolder ? null : classBadge(entry.storageClass)}
                            </div>
                          )}
                          {!inspectedKey && (
                            <div
                              className="hidden font-mono-num text-right text-[12px] lg:block"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {formatTimeAgo(entry.lastModified, props.lang)}
                            </div>
                          )}
                          {!inspectedKey && (
                            <div className="flex items-center justify-end gap-0.5 lg:opacity-0 lg:transition lg:group-hover:opacity-100 lg:group-focus-within:opacity-100">
                              {!entry.isFolder && (
                                <>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      download(entry)
                                    }}
                                    title={t(props.lang, 'download')}
                                    className="btn-ghost hidden rounded-lg p-1.5 lg:inline-flex"
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      openInspector(entry.key, 'preview', true)
                                    }}
                                    title={t(props.lang, 'presign')}
                                    className="btn-ghost hidden rounded-lg p-1.5 lg:inline-flex"
                                  >
                                    <Link2 className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      const rect = e.currentTarget.getBoundingClientRect()
                                      setCtxMenu({
                                        x: rect.right - 192,
                                        y: rect.bottom + 4,
                                        entry,
                                      })
                                    }}
                                    title={zh ? '对象操作' : 'Object actions'}
                                    aria-label={zh ? '对象操作' : 'Object actions'}
                                    className="btn-ghost rounded-lg p-1.5 opacity-70 hover:opacity-100 lg:opacity-100"
                                  >
                                    <MoreHorizontal className="h-3.5 w-3.5" />
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {page?.truncated && !searchState && filter.trim() && (
                  <div
                    className="px-3 pt-3 text-center text-[12px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {zh
                      ? '筛选只包含已载入的对象，后面还有未载入的内容。'
                      : 'The filter only covers what is loaded. There is more.'}
                  </div>
                )}
                {page?.truncated && page.nextCursor && !searchState && (
                  <div className="flex justify-center p-4">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void loadMore()}
                      className="btn-ghost rounded-xl border px-4 py-1.5 text-xs font-medium"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      {loadingMore ? t(props.lang, 'loadingMore') : t(props.lang, 'loadMore')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Floating Live Upload Progress Pill */}
            {uploadProgress && (
              <div className="pointer-events-none absolute right-0 bottom-5 left-0 z-30 flex justify-center px-4">
                <div className="surface-glass animate-modal flex w-80 flex-col gap-1.5 rounded-2xl px-4 py-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">
                      {zh ? '正在上传' : 'Uploading'} {uploadProgress.current}
                    </span>
                    <span className="shrink-0 font-mono-num text-[11px] text-indigo-600 dark:text-indigo-400">
                      {uploadProgress.totalBytes > 0
                        ? `${formatBytes(uploadProgress.loadedBytes)} / ${formatBytes(uploadProgress.totalBytes)}`
                        : `${uploadProgress.done + 1}/${uploadProgress.total}`}
                    </span>
                  </div>
                  <div
                    className="h-1.5 w-full overflow-hidden rounded-full"
                    style={{ backgroundColor: 'var(--bg-elevated)' }}
                  >
                    <div
                      className="h-full rounded-full bg-indigo-500 transition-all duration-150"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            4,
                            Math.round(
                              ((uploadProgress.done +
                                (uploadProgress.totalBytes > 0
                                  ? uploadProgress.loadedBytes / uploadProgress.totalBytes
                                  : 0.5)) /
                                uploadProgress.total) *
                                100,
                            ),
                          ),
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Single-Line Linear-Style Floating Glass Multi-Select Dock */}
            {props.selectedKeys.length > 0 && !uploadProgress && !error && (
              <div className="pointer-events-none absolute right-0 bottom-5 left-0 z-20 flex justify-center px-4">
                <div className="surface-glass animate-modal pointer-events-auto flex max-w-full items-center gap-2 overflow-x-auto rounded-2xl px-3.5 py-2 text-[12px] whitespace-nowrap">
                  <span className="font-mono-num font-semibold text-indigo-600 dark:text-indigo-400">
                    {props.selectedKeys.length} {t(props.lang, 'selectedCount')}
                  </span>
                  <div
                    className="h-4 w-px shrink-0"
                    style={{ backgroundColor: 'var(--border-strong)' }}
                  />
                  <select
                    value={batchClass}
                    onChange={(e) => setBatchClass(e.target.value)}
                    className="rounded-lg border px-2 py-1 text-[12px] outline-none"
                    style={{
                      backgroundColor: 'var(--bg-panel)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    {storageClassOptions.map((sc) => (
                      <option key={sc} value={sc}>
                        {sc}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run({
                        type: 'storage_class',
                        keys: props.selectedKeys,
                        storageClass: batchClass,
                      })
                    }
                    className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium"
                  >
                    <Layers className="h-3.5 w-3.5" />
                    {t(props.lang, 'storageClass')}
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onOpenCopySync(props.selectedKeys)}
                    className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium"
                  >
                    <ArrowRightLeft className="h-3.5 w-3.5" />
                    {t(props.lang, 'copy')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const sample = props.selectedKeys.slice(0, 8).join(', ')
                      const extra =
                        props.selectedKeys.length > 8
                          ? ` (+${props.selectedKeys.length - 8} more)`
                          : ''
                      props.onAskCopilot(
                        props.lang === 'zh'
                          ? `分析我在 ${uriScheme}://${props.bucket}/${props.prefix} 中选中的 ${props.selectedKeys.length} 个对象（${sample}${extra}）：给出存储类型降本、跨云同步或清理建议。`
                          : `Analyze the ${props.selectedKeys.length} selected object(s) in ${uriScheme}://${props.bucket}/${props.prefix} (${sample}${extra}): suggest tiering, migration, or cleanup actions.`,
                      )
                    }}
                    className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium text-indigo-600 dark:text-indigo-400"
                  >
                    <BrandMark className="h-3.5 w-3.5" />
                    {props.lang === 'zh' ? '交给 Agent' : 'Ask Agent'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDeleteKeys(props.selectedKeys)}
                    className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] font-medium text-rose-600 transition hover:bg-rose-500/12 dark:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t(props.lang, 'delete')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      props.onSelectedKeysChange([])
                    }}
                    className="btn-ghost rounded-md p-1"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Draggable Splitter Handle */}
        {inspectedKey && !inspectorExpanded && (
          <div
            onMouseDown={startResize}
            title={zh ? '拖拽调整预览宽度' : 'Drag to resize inspector'}
            className="group relative z-10 hidden w-1.5 shrink-0 cursor-col-resize sm:block"
          >
            <div
              className="mx-auto h-full w-px transition-colors group-hover:w-[2px] group-hover:bg-indigo-500/70"
              style={{ backgroundColor: 'var(--border-subtle)' }}
            />
          </div>
        )}

        {/* Modular Elevated Inspector / Quick Look / SQL Studio */}
        {inspectedKey && (
          <ObjectInspector
            lang={props.lang}
            conn={props.conn}
            provider={props.provider}
            bucket={props.bucket}
            objectKey={inspectedKey}
            initialTab={inspectorInitTab}
            initialSql={inspectorInitSql}
            presignRequest={presignRequest}
            width={inspectorWidth}
            expanded={inspectorExpanded}
            onToggleExpanded={() => setInspectorExpanded((v) => !v)}
            onClose={closeInspector}
            onAskCopilot={props.onAskCopilot}
            onNotify={props.onNotify}
            refreshNonce={props.refreshNonce}
          />
        )}
      </div>

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          label={ctxMenu.entry.name}
          items={menuItems(ctxMenu.entry)}
          onClose={() => setCtxMenu(null)}
        />
      )}
    </div>
  )
}
