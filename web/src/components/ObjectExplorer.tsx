import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpDown,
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
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  apiJson,
  batchSetStorageClass,
  copyToClipboard,
  createFolder,
  deleteObjects,
  qs,
  searchObjects,
  triggerSafeDownload,
  uploadObjectStream,
} from '../api'
import { formatBytes, formatTimeAgo, type Lang, t } from '../i18n'
import type { ListPage, ObjectEntry, TransferJob } from '../types'
import { BrandMark } from './BrandMark'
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
      className={`rounded-md border px-1.5 py-0.5 font-mono-num text-[10px] font-medium ${cls}`}
    >
      {sc}
    </span>
  )
}

function getStorageClassOptions(provider?: string): string[] {
  if (provider === 'oss') return ['Standard', 'IA', 'Archive', 'ColdArchive']
  if (provider === 'cos') return ['STANDARD', 'STANDARD_IA', 'ARCHIVE', 'DEEP_ARCHIVE']
  return ['STANDARD', 'STANDARD_IA', 'GLACIER_IR', 'DEEP_ARCHIVE']
}

// Recursively traverse dropped files and folders via FileSystemEntry API,
// capturing all entries synchronously before any await so Chromium/Safari never invalidate DataTransferItemList.
export async function collectDroppedFiles(
  dt: DataTransfer,
): Promise<Array<{ file: File; relPath: string }>> {
  const fromFilesList = () =>
    Array.from(dt.files || []).map((file) => ({
      file,
      relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }))

  const items = dt.items ? Array.from(dt.items) : []
  const hasEntries = items.some((it) => typeof (it as any).webkitGetAsEntry === 'function')
  if (!hasEntries) {
    return fromFilesList()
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
  const walk = async (entry: any, basePath: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File | null>((resolve) =>
        entry.file(
          (f: File) => resolve(f),
          () => resolve(null),
        ),
      )
      if (file) out.push({ file, relPath: basePath ? `${basePath}/${file.name}` : file.name })
    } else if (entry.isDirectory) {
      const reader = entry.createReader()
      const nextBase = basePath ? `${basePath}/${entry.name}` : entry.name
      while (true) {
        const batch = await new Promise<any[]>((resolve) =>
          reader.readEntries(
            (res: any[]) => resolve(res || []),
            () => resolve([]),
          ),
        )
        if (batch.length === 0) break
        for (const child of batch) await walk(child, nextBase)
      }
    }
  }

  for (const entry of syncEntries) {
    await walk(entry, '')
  }
  return out.length > 0 ? out : fallbackFiles
}

export function ObjectExplorer(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  prefix: string
  refreshNonce?: number
  selectedKeys: string[]
  transfers?: TransferJob[]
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
  onOpenCopySync: (keys: string[]) => void
  onAskCopilot: (prompt: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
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
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [deletingBusy, setDeletingBusy] = useState(false)
  const [batchClassBusy, setBatchClassBusy] = useState(false)
  const storageClassOptions = useMemo(
    () => getStorageClassOptions(props.provider),
    [props.provider],
  )
  const [batchClass, setBatchClass] = useState(
    () => getStorageClassOptions(props.provider)[1] || 'STANDARD_IA',
  )
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; entry: ObjectEntry } | null>(null)
  const [ctxConfirmDelete, setCtxConfirmDelete] = useState(false)
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false)
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false)
  const [pendingClassJobIds, setPendingClassJobIds] = useState<string[]>([])

  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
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

  const uriScheme = props.provider === 'oss' ? 'oss' : props.provider === 'cos' ? 'cos' : 's3'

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
      setInspectorInitTab(tab)
      setInspectedKey(key)
      setPresignRequest(presign ? { key, nonce: Date.now() } : null)
    },
    [],
  )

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
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (listSeqRef.current === seq) setLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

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
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      }
    } finally {
      if (listSeqRef.current === seq) setLoadingMore(false)
    }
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
        maxScan: 3000,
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
      })
    } catch (err) {
      if (searchSeqRef.current === seq) {
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      }
    } finally {
      if (searchSeqRef.current === seq) setSearching(false)
    }
  }

  // Clear search/filter/popover state when switching connection or bucket
  const bucketScopeKey = `${props.conn}\0${props.bucket}`
  const lastBucketScopeRef = useRef(bucketScopeKey)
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
    setConfirmDelete(false)
    setCtxMenu(null)
    setCtxConfirmDelete(false)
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
      void loadList()
    }
  }, [props.refreshNonce, loadList])

  // Refresh object list reactively as soon as tracked async storage-class transfer jobs settle
  // (also reconciles terminal SSE updates that arrived before the POST response returned)
  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify
  useEffect(() => {
    if (!props.transfers || pendingClassJobIds.length === 0) return
    const pendingSet = new Set(pendingClassJobIds)
    const settledIds = new Set<string>()
    const currentDest = `${props.conn}/${props.bucket}`
    let shouldReload = false
    for (const job of props.transfers) {
      if (!pendingSet.has(job.id)) continue
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        settledIds.add(job.id)
        if (job.status === 'failed') {
          onNotifyRef.current(
            job.error ||
              (props.lang === 'zh' ? '存储类型变更任务失败' : 'Storage class update failed'),
            'err',
          )
        }
        if (job.destination === currentDest && (job.status === 'completed' || job.itemsDone > 0)) {
          shouldReload = true
        }
      }
    }
    if (settledIds.size > 0) {
      setPendingClassJobIds((prev) => prev.filter((id) => !settledIds.has(id)))
    }
    if (shouldReload) void loadList()
  }, [props.transfers, pendingClassJobIds, props.conn, props.bucket, loadList, props.lang])

  useEffect(() => {
    const closeMenus = () => {
      setCtxMenu(null)
      setCtxConfirmDelete(false)
      setMobileActionsOpen(false)
    }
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
    const baseFolders = recursiveMode && searchState ? [] : page?.folders || []
    const baseObjects = recursiveMode && searchState ? searchState.objects : page?.objects || []
    const q = !recursiveMode ? filter.trim().toLowerCase() : ''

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
  }, [page, filter, recursiveMode, searchState, sortKey, sortDir])

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 46,
    overscan: 16,
  })

  const onInspectedRef = useRef(props.onInspectedKeyChange)
  onInspectedRef.current = props.onInspectedKeyChange
  useEffect(() => {
    onInspectedRef.current?.(inspectedKey)
  }, [inspectedKey])

  // Native macOS Finder / TablePlus keyboard ergonomics (isolated from modals, inspector, copilot & inputs)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (props.modalOpen) return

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
        if (ctxMenu || mobileActionsOpen) {
          e.preventDefault()
          setCtxMenu(null)
          setCtxConfirmDelete(false)
          setMobileActionsOpen(false)
          return
        }
      }

      const target = e.target as HTMLElement | null
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      if (typing) return

      const insideSecondaryPanel = Boolean(
        target?.closest('[data-inspector-panel="true"], [data-agent-panel="true"]'),
      )

      if (e.key === 'Escape' && inspectedKey) {
        e.preventDefault()
        if (inspectorExpanded) setInspectorExpanded(false)
        else {
          setInspectedKey(null)
          setPresignRequest(null)
        }
        return
      }

      if (insideSecondaryPanel) return

      const interactiveFocus =
        target &&
        Boolean(target.closest('button, a, [role="button"], [role="menuitem"], [role="dialog"]'))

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
            setInspectedKey(null)
            setPresignRequest(null)
          } else {
            openInspector(targetKey)
          }
        } else if (inspectedKey) {
          e.preventDefault()
          setInspectedKey(null)
          setPresignRequest(null)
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
      } else if (
        e.key === 'Enter' &&
        !interactiveFocus &&
        focusedIndex >= 0 &&
        rows[focusedIndex]
      ) {
        e.preventDefault()
        const entry = rows[focusedIndex]!
        if (entry.isFolder) props.onPrefixChange(entry.key)
        else openInspector(entry.key)
      } else if (e.key === 'Backspace' && !interactiveFocus && props.prefix) {
        e.preventDefault()
        const segs = props.prefix.split('/').filter(Boolean)
        segs.pop()
        props.onPrefixChange(segs.length > 0 ? `${segs.join('/')}/` : '')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    props.modalOpen,
    ctxMenu,
    mobileActionsOpen,
    rows,
    focusedIndex,
    inspectedKey,
    inspectorExpanded,
    props.prefix,
    props.onPrefixChange,
    openInspector,
    rowVirtualizer,
  ])

  const uploadEntries = async (entries: Array<{ file: File; relPath: string }>) => {
    if (entries.length === 0 || !props.bucket) return
    const target = { conn: props.conn, bucket: props.bucket, prefix: props.prefix }
    const maxBytes = props.maxUploadBytes
    const uploadedNames: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const { file, relPath } = entries[i]!
      if (maxBytes && file.size > maxBytes) {
        const limitLabel = formatBytes(maxBytes)
        onNotifyRef.current(
          props.lang === 'zh'
            ? `${relPath}: 超出单文件上传上限 (${limitLabel})，可通过 SAGENT_MAX_UPLOAD_MB 调整`
            : `${relPath}: exceeds max upload size (${limitLabel}; override with SAGENT_MAX_UPLOAD_MB)`,
          'err',
        )
        continue
      }
      const key = `${target.prefix}${relPath.replace(/^\/+/, '')}`
      setUploadProgress({
        done: i,
        total: entries.length,
        current: relPath,
        loadedBytes: 0,
        totalBytes: file.size,
      })
      try {
        await uploadObjectStream({
          conn: target.conn,
          bucket: target.bucket,
          key,
          file,
          onProgress: (loadedBytes, totalBytes) => {
            setUploadProgress({
              done: i,
              total: entries.length,
              current: relPath,
              loadedBytes,
              totalBytes,
            })
          },
        })
        uploadedNames.push(relPath)
      } catch (err) {
        onNotifyRef.current(
          `${relPath}: ${err instanceof Error ? err.message : String(err)}`,
          'err',
        )
      }
    }
    setUploadProgress(null)
    const stillOnTarget =
      activeScopeRef.current.conn === target.conn &&
      activeScopeRef.current.bucket === target.bucket &&
      activeScopeRef.current.prefix === target.prefix
    if (uploadedNames.length === 1) {
      onNotifyRef.current(
        props.lang === 'zh' ? `已上传 ${uploadedNames[0]}` : `Uploaded ${uploadedNames[0]}`,
      )
      if (stillOnTarget) void loadList()
    } else if (uploadedNames.length > 1) {
      onNotifyRef.current(
        props.lang === 'zh'
          ? `已上传 ${uploadedNames.length} 个对象`
          : `Uploaded ${uploadedNames.length} objects`,
      )
      if (stillOnTarget) void loadList()
    }
  }

  const handleCreateFolder = async () => {
    if (creatingFolder) return
    const clean = newFolderName.trim().replace(/^\/+|\/+$/g, '')
    if (!clean) return
    if (
      clean.includes('\\') ||
      clean.includes('//') ||
      clean.split('/').some((s) => s === '.' || s === '..')
    ) {
      onNotifyRef.current(
        props.lang === 'zh'
          ? '目录名不能包含反斜杠或路径穿越 (..)'
          : 'Folder name cannot contain backslashes or ".." segments',
        'err',
      )
      return
    }
    const target = { ...activeScopeRef.current }
    setCreatingFolder(true)
    try {
      await createFolder({
        conn: target.conn,
        bucket: target.bucket,
        prefix: `${target.prefix}${clean}/`,
      })
      setNewFolderName('')
      setNewFolderOpen(false)
      onNotifyRef.current(props.lang === 'zh' ? `已创建目录 ${clean}/` : `Created folder ${clean}/`)
      if (
        activeScopeRef.current.conn === target.conn &&
        activeScopeRef.current.bucket === target.bucket &&
        activeScopeRef.current.prefix === target.prefix
      ) {
        void loadList()
      }
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setCreatingFolder(false)
    }
  }

  const handleDeleteKeys = async (keys: string[]) => {
    if (keys.length === 0 || deletingBusy) return
    const target = { ...activeScopeRef.current }
    setDeletingBusy(true)
    try {
      const res = await deleteObjects({
        conn: target.conn,
        bucket: target.bucket,
        items: keys.map((key) => ({ key })),
      })
      if (res.errors && res.errors.length > 0 && res.deleted === 0) {
        onNotifyRef.current(res.errors[0]!.message || 'Delete failed', 'err')
        return
      }
      onNotifyRef.current(
        props.lang === 'zh'
          ? `已删除 ${res.deleted} 个对象${res.errors?.length ? `（${res.errors.length} 个失败）` : ''}`
          : `Deleted ${res.deleted} object(s)${res.errors?.length ? ` (${res.errors.length} failed)` : ''}`,
        res.errors?.length ? 'err' : 'ok',
      )
      if (
        activeScopeRef.current.conn === target.conn &&
        activeScopeRef.current.bucket === target.bucket &&
        activeScopeRef.current.prefix === target.prefix
      ) {
        props.onSelectedKeysChange([])
        setConfirmDelete(false)
        setCtxMenu(null)
        setCtxConfirmDelete(false)
        if (inspectedKey && keys.includes(inspectedKey)) {
          setInspectedKey(null)
          setPresignRequest(null)
        }
        void loadList()
      }
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setDeletingBusy(false)
    }
  }

  const handleBatchStorageClass = async () => {
    if (props.selectedKeys.length === 0 || batchClassBusy) return
    const target = { ...activeScopeRef.current }
    const keys = [...props.selectedKeys]
    setBatchClassBusy(true)
    try {
      const res = await batchSetStorageClass({
        conn: target.conn,
        bucket: target.bucket,
        keys,
        storageClass: batchClass,
      })
      onNotifyRef.current(
        props.lang === 'zh'
          ? `已提交 ${keys.length} 个对象的存储类型变更 (${batchClass})`
          : `Started storage class update for ${keys.length} object(s) -> ${batchClass}`,
      )
      if (res.job?.status === 'completed') {
        if (
          activeScopeRef.current.conn === target.conn &&
          activeScopeRef.current.bucket === target.bucket
        ) {
          void loadList()
        }
      } else if (res.job?.status === 'failed') {
        onNotifyRef.current(
          res.job.error ||
            (props.lang === 'zh' ? '存储类型变更任务失败' : 'Storage class update failed'),
          'err',
        )
      } else if (res.job?.id) {
        const jobId = res.job.id
        setPendingClassJobIds((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]))
      }
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setBatchClassBusy(false)
    }
  }

  const segments = props.prefix.split('/').filter(Boolean)
  const selectedSet = useMemo(() => new Set(props.selectedKeys), [props.selectedKeys])
  const zh = props.lang === 'zh'

  const toggleSelect = (key: string) => {
    const next = new Set(props.selectedKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    props.onSelectedKeysChange([...next])
    setConfirmDelete(false)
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
          .then((entries) => {
            if (entries.length > 0) void uploadEntries(entries)
          })
          .catch(() => {})
      }}
    >
      {/* Frosted Drag Overlay */}
      {dragOver && (
        <div className="surface-glass pointer-events-none absolute inset-4 z-30 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-indigo-400/70">
          <Upload className="mb-2 h-8 w-8 text-indigo-400" />
          <div className="text-sm font-medium">
            {t(props.lang, 'dropToUpload')} {props.bucket}/{props.prefix}
          </div>
          <div className="mt-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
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
        <div className="group flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap text-[13.5px]">
          {props.headerLeading}
          <button
            type="button"
            onClick={() => props.onPrefixChange('')}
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
                  onClick={() => props.onPrefixChange(target)}
                  className="btn-ghost truncate rounded-lg px-1.5 py-1 font-medium"
                >
                  {seg}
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
          {recursiveMode && searchState && (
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
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-mono-num text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  {zh ? '已截断' : 'Truncated'}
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
                className="ml-1 hidden shrink-0 items-center gap-1 rounded-full bg-violet-500/10 px-2 py-0.5 text-[10.5px] font-medium text-violet-700 transition hover:bg-violet-500/18 dark:text-violet-300 md:inline-flex"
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
              onChange={(e) => {
                setFilter(e.target.value)
                if (!e.target.value.trim()) setSearchState(null)
              }}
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
                onClick={() => {
                  const next = !recursiveMode
                  setRecursiveMode(next)
                  if (next && filter.trim()) void runRecursiveSearch(filter)
                  if (!next) setSearchState(null)
                }}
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
                    void loadList()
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
              onClick={() => void loadList()}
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
      {(mobileSearchOpen || (recursiveMode && Boolean(searchState))) && (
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
              onChange={(e) => {
                setFilter(e.target.value)
                if (!e.target.value.trim()) setSearchState(null)
              }}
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
              onClick={() => {
                const next = !recursiveMode
                setRecursiveMode(next)
                if (next && filter.trim()) void runRecursiveSearch(filter)
                if (!next) setSearchState(null)
              }}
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
          {recursiveMode && searchState && (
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
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-mono-num text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  {zh ? '已截断' : 'Truncated'}
                </span>
              )}
            </div>
          )}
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
            disabled={creatingFolder}
            onClick={() => void handleCreateFolder()}
            className="btn-primary rounded-xl px-3.5 py-1.5 text-xs font-medium"
          >
            {creatingFolder ? t(props.lang, 'saving') : t(props.lang, 'create')}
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
                      {searchState || filter.trim()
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
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            height: `${vRow.size - 2}px`,
                            transform: `translateY(${vRow.start}px)`,
                            backgroundColor: isInspected
                              ? 'var(--accent-soft)'
                              : isSelected || isFocused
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
                          onClick={() => {
                            setFocusedIndex(vRow.index)
                            if (entry.isFolder) props.onPrefixChange(entry.key)
                            else openInspector(entry.key)
                          }}
                          onContextMenu={(e) => {
                            if (entry.isFolder) return
                            e.preventDefault()
                            setCtxConfirmDelete(false)
                            setCtxMenu({ x: e.clientX, y: e.clientY, entry })
                          }}
                        >
                          <div onClick={(e) => e.stopPropagation()}>
                            {!entry.isFolder && (
                              <input
                                type="checkbox"
                                checked={isSelected}
                                aria-label={zh ? `选择 ${entry.name}` : `Select ${entry.name}`}
                                onChange={() => toggleSelect(entry.key)}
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
                              {entry.name}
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
                              className="hidden font-mono-num text-right text-[11.5px] lg:block"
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
                                      void triggerSafeDownload(
                                        `/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: entry.key })}`,
                                        {
                                          filename: entry.name,
                                          onError: (msg) => onNotifyRef.current(msg, 'err'),
                                        },
                                      )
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
                                      setCtxConfirmDelete(false)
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
            {props.selectedKeys.length > 0 && !uploadProgress && (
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
                    className="rounded-lg border px-2 py-1 text-[11.5px] outline-none"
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
                    disabled={batchClassBusy}
                    onClick={() => void handleBatchStorageClass()}
                    className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium"
                  >
                    <Layers className="h-3.5 w-3.5" />
                    {t(props.lang, 'storageClass')}
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onOpenCopySync(props.selectedKeys)}
                    className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium"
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
                    className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-indigo-600 dark:text-indigo-400"
                  >
                    <BrandMark className="h-3.5 w-3.5" />
                    {props.lang === 'zh' ? '交给 Agent' : 'Ask Agent'}
                  </button>
                  <button
                    type="button"
                    disabled={deletingBusy}
                    onClick={() => {
                      if (!confirmDelete) setConfirmDelete(true)
                      else void handleDeleteKeys(props.selectedKeys)
                    }}
                    className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition ${
                      confirmDelete
                        ? 'bg-rose-600 text-white'
                        : 'text-rose-600 hover:bg-rose-500/12 dark:text-rose-400'
                    }`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {confirmDelete
                      ? `${t(props.lang, 'confirmDelete')} (${props.selectedKeys.length})`
                      : t(props.lang, 'delete')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      props.onSelectedKeysChange([])
                      setConfirmDelete(false)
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
            onClose={() => {
              setInspectorExpanded(false)
              setInspectedKey(null)
              setInspectorInitSql(null)
              setPresignRequest(null)
            }}
            onAskCopilot={props.onAskCopilot}
            onMutated={() => void loadList()}
            onNotify={props.onNotify}
          />
        )}
      </div>

      {/* Frosted Glass Native Right-Click Context Menu */}
      {ctxMenu && (
        <div
          role="menu"
          style={{
            top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 260)),
            left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 204)),
          }}
          className="surface-glass animate-modal fixed z-50 w-48 overflow-hidden rounded-xl p-1 text-xs"
        >
          <button
            type="button"
            onClick={() => openInspector(ctxMenu.entry.key, 'preview')}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <Eye className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />{' '}
            {t(props.lang, 'preview')}
          </button>
          {isQueryableKey(ctxMenu.entry.key) && (
            <button
              type="button"
              onClick={() => openInspector(ctxMenu.entry.key, 'sql')}
              className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
            >
              <Database className="h-3.5 w-3.5 text-violet-500 dark:text-violet-400" />{' '}
              {t(props.lang, 'sqlQuery')}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              const target = ctxMenu.entry
              setCtxMenu(null)
              void triggerSafeDownload(
                `/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: target.key })}`,
                {
                  filename: target.name,
                  onError: (msg) => onNotifyRef.current(msg, 'err'),
                },
              )
            }}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <Download className="h-3.5 w-3.5" /> {t(props.lang, 'download')}
          </button>
          <button
            type="button"
            onClick={() => {
              void copyToClipboard(`${uriScheme}://${props.bucket}/${ctxMenu.entry.key}`).then(
                (ok) =>
                  onNotifyRef.current(
                    ok ? t(props.lang, 'copied') : zh ? '剪贴板写入失败' : 'Copy failed',
                    ok ? 'ok' : 'err',
                  ),
              )
            }}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <Copy className="h-3.5 w-3.5" /> {t(props.lang, 'copyUri')}
          </button>
          <button
            type="button"
            onClick={() => openInspector(ctxMenu.entry.key, 'preview', true)}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <Link2 className="h-3.5 w-3.5 text-emerald-500" /> {t(props.lang, 'presign')}
          </button>
          <button
            type="button"
            onClick={() => props.onOpenCopySync([ctxMenu.entry.key])}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <ArrowRightLeft className="h-3.5 w-3.5" /> {t(props.lang, 'copySync')}
          </button>
          <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
          <button
            type="button"
            disabled={deletingBusy}
            onClick={(e) => {
              e.stopPropagation()
              if (!ctxConfirmDelete) {
                setCtxConfirmDelete(true)
                return
              }
              void handleDeleteKeys([ctxMenu.entry.key])
            }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium transition ${
              ctxConfirmDelete
                ? 'bg-rose-600 text-white hover:bg-rose-500'
                : 'text-rose-600 hover:bg-rose-500/10 dark:text-rose-400'
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" />{' '}
            {ctxConfirmDelete ? t(props.lang, 'confirmDelete') : t(props.lang, 'delete')}
          </button>
        </div>
      )}
    </div>
  )
}
