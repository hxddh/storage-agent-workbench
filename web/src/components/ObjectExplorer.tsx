import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpDown,
  Check,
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
  History,
  Layers,
  Link2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Table2,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiJson, qs } from '../api'
import { formatBytes, formatTimeAgo, type Lang, t } from '../i18n'
import type {
  ListPage,
  ObjectEntry,
  ObjectPreviewResult,
  ObjectStat,
  ObjectVersion,
} from '../types'

interface SqlResult {
  sql: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  totalMatched: number
  scannedRows: number
  truncatedSource: boolean
  elapsedMs: number
  engine: string
}

type SortKey = 'name' | 'size' | 'class' | 'modified'

function fileIconTile(entry: ObjectEntry) {
  if (entry.isFolder) {
    return (
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
        <Folder className="h-3.5 w-3.5" />
      </span>
    )
  }
  const lower = entry.name.toLowerCase()
  if (lower.endsWith('.parquet')) {
    return (
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400">
        <Table2 className="h-3.5 w-3.5" />
      </span>
    )
  }
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    return (
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
        <FileSpreadsheet className="h-3.5 w-3.5" />
      </span>
    )
  }
  if (
    lower.endsWith('.json') ||
    lower.endsWith('.jsonl') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.sql')
  ) {
    return (
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400">
        <FileCode2 className="h-3.5 w-3.5" />
      </span>
    )
  }
  if (
    lower.endsWith('.gz') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.zst') ||
    lower.endsWith('.tar')
  ) {
    return (
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-orange-500/10 text-orange-600 dark:text-orange-400">
        <FileArchive className="h-3.5 w-3.5" />
      </span>
    )
  }
  if (/\.(png|jpe?g|gif|webp|svg)$/.test(lower)) {
    return (
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-pink-500/10 text-pink-600 dark:text-pink-400">
        <FileImage className="h-3.5 w-3.5" />
      </span>
    )
  }
  return (
    <span
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
      style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
    >
      <FileText className="h-3.5 w-3.5" />
    </span>
  )
}

function classBadge(sc?: string) {
  if (!sc) return null
  const upper = sc.toUpperCase()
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

function isQueryableKey(key: string): boolean {
  return /\.(parquet|csv|tsv|jsonl|ndjson)(\.gz)?$/i.test(key)
}

function exportRowsFile(
  filename: string,
  columns: string[],
  rows: Array<Record<string, unknown>>,
  fmt: 'csv' | 'json',
) {
  const content =
    fmt === 'json'
      ? JSON.stringify(rows, null, 2)
      : [
          columns.join(','),
          ...rows.map((r) =>
            columns
              .map((c) => {
                const raw = r[c] === null || r[c] === undefined ? '' : String(r[c])
                return /[",\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw
              })
              .join(','),
          ),
        ].join('\n')
  const blob = new Blob([content], {
    type: fmt === 'json' ? 'application/json' : 'text/csv;charset=utf-8',
  })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${filename}.${fmt}`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function rawCellString(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'object') return JSON.stringify(val)
  return String(val)
}

function renderCellValue(col: string, val: unknown) {
  if (val === null || val === undefined) {
    return <span className="italic opacity-35">null</span>
  }
  const lowerCol = col.toLowerCase()
  if (
    (lowerCol === 'http_status' || lowerCol === 'status_code') &&
    typeof val === 'number' &&
    val >= 100 &&
    val < 600
  ) {
    const cls =
      val >= 400
        ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
        : val >= 300
          ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
          : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
    return (
      <span className={`inline-block rounded-md px-1.5 py-0.2 font-semibold ${cls}`}>{val}</span>
    )
  }
  if (typeof val === 'boolean') {
    return <span className="text-violet-600 dark:text-violet-400">{val ? 'true' : 'false'}</span>
  }
  if (typeof val === 'object') return JSON.stringify(val)
  return String(val)
}

// Zero-dependency crisp JSON syntax highlighter
const JSON_TOKEN_RE =
  /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g

function JsonSyntaxView(props: { text: string }) {
  const parts = useMemo(() => {
    const out: Array<{ text: string; cls?: string }> = []
    let last = 0
    for (const match of props.text.matchAll(JSON_TOKEN_RE)) {
      const idx = match.index ?? 0
      if (idx > last) out.push({ text: props.text.slice(last, idx) })
      const tok = match[0]
      let cls = 'text-amber-700 dark:text-amber-300'
      if (tok.startsWith('"')) {
        cls = tok.endsWith(':')
          ? 'text-indigo-700 dark:text-indigo-300 font-medium'
          : 'text-emerald-700 dark:text-emerald-300'
      } else if (tok === 'true' || tok === 'false') {
        cls = 'text-violet-700 dark:text-violet-300'
      } else if (tok === 'null') {
        cls = 'opacity-45 italic'
      }
      out.push({ text: tok, cls })
      last = idx + tok.length
    }
    if (last < props.text.length) out.push({ text: props.text.slice(last) })
    return out
  }, [props.text])

  return (
    <pre
      className="max-h-[600px] overflow-auto rounded-xl border p-4 font-mono-num text-[11.5px] leading-relaxed"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      {parts.map((p, i) =>
        p.cls ? (
          <span key={i} className={p.cls}>
            {p.text}
          </span>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </pre>
  )
}

// Recursively read dropped folders/files via FileSystemEntry API
async function collectDroppedFiles(
  dt: DataTransfer,
): Promise<Array<{ file: File; relPath: string }>> {
  const items = Array.from(dt.items || [])
  const hasEntries = items.some((it) => typeof (it as any).webkitGetAsEntry === 'function')
  if (!hasEntries) {
    return Array.from(dt.files || []).map((file) => ({ file, relPath: file.name }))
  }

  const out: Array<{ file: File; relPath: string }> = []
  const walk = async (entry: any, basePath: string): Promise<void> => {
    if (!entry) return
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

  for (const it of items) {
    const entry = (it as any).webkitGetAsEntry?.()
    if (entry) await walk(entry, '')
  }
  return out
}

export function ObjectExplorer(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  selectedKeys: string[]
  providerBadge?: ReactNode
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
  const [recursiveMode, setRecursiveMode] = useState(false)
  const [searchResults, setSearchResults] = useState<ObjectEntry[] | null>(null)
  const [searching, setSearching] = useState(false)

  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [focusedIndex, setFocusedIndex] = useState<number>(-1)
  const [dragOver, setDragOver] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<{
    done: number
    total: number
    current: string
  } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [batchClass, setBatchClass] = useState('STANDARD_IA')
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; entry: ObjectEntry } | null>(null)

  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
  const [inspectorExpanded, setInspectorExpanded] = useState(false)
  const [inspectorWidth, setInspectorWidth] = useState(680)
  const [inspectorTab, setInspectorTab] = useState<'preview' | 'sql' | 'meta' | 'versions'>(
    'preview',
  )
  const [parquetSubTab, setParquetSubTab] = useState<'data' | 'schema'>('data')
  const [previewFilter, setPreviewFilter] = useState('')
  const [preview, setPreview] = useState<ObjectPreviewResult | null>(null)
  const [stat, setStat] = useState<ObjectStat | null>(null)
  const [versions, setVersions] = useState<ObjectVersion[]>([])
  const [inspectLoading, setInspectLoading] = useState(false)
  const [presignedUrl, setPresignedUrl] = useState<string | null>(null)
  const [presignTtl, setPresignTtl] = useState(3600)
  const [copiedKey, setCopiedKey] = useState(false)
  const [tagDraftKey, setTagDraftKey] = useState('')
  const [tagDraftVal, setTagDraftVal] = useState('')

  // Inline cloud object editor state
  const [editing, setEditing] = useState(false)
  const [editDraft, setEditDraft] = useState('')
  const [editSaving, setEditSaving] = useState(false)

  const [sqlText, setSqlText] = useState('SELECT * FROM data LIMIT 50')
  const [sqlResult, setSqlResult] = useState<SqlResult | null>(null)
  const [sqlError, setSqlError] = useState('')
  const [sqlRunning, setSqlRunning] = useState(false)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const clearSelRef = useRef(props.onSelectedKeysChange)
  clearSelRef.current = props.onSelectedKeysChange

  const loadList = useCallback(async () => {
    if (!props.bucket) return
    setLoading(true)
    setError('')
    setConfirmDelete(false)
    setSearchResults(null)
    setFocusedIndex(-1)
    try {
      const data = await apiJson<ListPage>(
        `/api/objects${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix, maxKeys: 1000 })}`,
      )
      setPage(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  const loadMore = async () => {
    if (!page?.nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const next = await apiJson<ListPage>(
        `/api/objects${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix, cursor: page.nextCursor, maxKeys: 1000 })}`,
      )
      setPage((prev) =>
        prev
          ? {
              ...next,
              folders: [...prev.folders, ...next.folders],
              objects: [...prev.objects, ...next.objects],
            }
          : next,
      )
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => {
    void loadList()
    setInspectedKey(null)
    setInspectorExpanded(false)
    setEditing(false)
    clearSelRef.current([])
  }, [loadList])

  useEffect(() => {
    const close = () => setCtxMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [])

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = inspectorWidth
    const onMove = (ev: MouseEvent) => {
      const delta = startX - ev.clientX
      setInspectorWidth(Math.max(380, Math.min(960, startW + delta)))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const runRecursiveSearch = async (queryText: string) => {
    if (!props.bucket) return
    if (!queryText.trim()) {
      setSearchResults(null)
      return
    }
    setSearching(true)
    try {
      const res = await apiJson<{ objects: ObjectEntry[]; scanned: number }>(
        `/api/objects/search${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix, q: queryText.trim() })}`,
      )
      setSearchResults(res.objects || [])
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setSearching(false)
    }
  }

  const runSql = useCallback(
    async (key: string, sqlOverride?: string) => {
      const q = (sqlOverride ?? sqlText).trim()
      if (!q) return
      setSqlRunning(true)
      setSqlError('')
      try {
        const res = await apiJson<SqlResult>('/api/objects/query', {
          method: 'POST',
          body: JSON.stringify({ conn: props.conn, bucket: props.bucket, key, sql: q }),
        })
        setSqlResult(res)
      } catch (err) {
        setSqlError(err instanceof Error ? err.message : String(err))
      } finally {
        setSqlRunning(false)
      }
    },
    [props.conn, props.bucket, sqlText],
  )

  const loadInspector = useCallback(
    async (key: string, initialTab: 'preview' | 'sql' | 'meta' | 'versions' = 'preview') => {
      setInspectedKey(key)
      setInspectorTab(initialTab)
      setInspectLoading(true)
      setPresignedUrl(null)
      setPreview(null)
      setPreviewFilter('')
      setEditing(false)
      setStat(null)
      setVersions([])
      setSqlResult(null)
      setSqlError('')
      const defaultSql = 'SELECT * FROM data LIMIT 50'
      setSqlText(defaultSql)
      try {
        const [statRes, prevRes] = await Promise.all([
          apiJson<{ stat: ObjectStat; versions: ObjectVersion[] }>(
            `/api/objects/stat${qs({ conn: props.conn, bucket: props.bucket, key })}`,
          ),
          apiJson<ObjectPreviewResult>(
            `/api/objects/preview${qs({ conn: props.conn, bucket: props.bucket, key, maxRows: 100 })}`,
          ),
        ])
        setStat(statRes.stat)
        setVersions(statRes.versions || [])
        setPreview(prevRes)
        if (initialTab === 'sql' && (prevRes.kind === 'parquet' || prevRes.kind === 'table')) {
          void runSql(key, defaultSql)
        }
      } catch (err) {
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      } finally {
        setInspectLoading(false)
      }
    },
    [props.conn, props.bucket, props.onNotify, runSql],
  )

  const handleSaveInlineEdit = async () => {
    if (!inspectedKey || !preview || (preview.kind !== 'json' && preview.kind !== 'text')) return
    const isJson = preview.kind === 'json' || inspectedKey.toLowerCase().endsWith('.json')
    if (isJson) {
      try {
        JSON.parse(editDraft)
      } catch (err) {
        props.onNotify(
          props.lang === 'zh'
            ? `JSON 格式错误：${err instanceof Error ? err.message : String(err)}`
            : `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          'err',
        )
        return
      }
    }
    setEditSaving(true)
    try {
      const contentType =
        stat?.contentType ||
        (isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8')
      const res = await fetch('/api/objects/upload', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'x-sagent-conn': props.conn,
          'x-sagent-bucket': encodeURIComponent(props.bucket),
          'x-sagent-key': encodeURIComponent(inspectedKey),
          'content-type': contentType,
        },
        body: new TextEncoder().encode(editDraft),
      })
      if (!res.ok) throw new Error(`Save failed (${res.status})`)
      setEditing(false)
      props.onNotify(
        props.lang === 'zh'
          ? `已保存 ${inspectedKey.split('/').pop()} 到云端`
          : `Saved ${inspectedKey.split('/').pop()} to cloud`,
      )
      await loadInspector(inspectedKey, 'preview')
      void loadList()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setEditSaving(false)
    }
  }

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir(key === 'size' || key === 'modified' ? 'desc' : 'asc')
    }
  }

  const rows = useMemo<ObjectEntry[]>(() => {
    const baseFolders = recursiveMode && searchResults ? [] : page?.folders || []
    const baseObjects = recursiveMode && searchResults ? searchResults : page?.objects || []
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
  }, [page, filter, recursiveMode, searchResults, sortKey, sortDir])

  const filteredPreviewRows = useMemo(() => {
    if (!preview || (preview.kind !== 'parquet' && preview.kind !== 'table')) return []
    const q = previewFilter.trim().toLowerCase()
    if (!q) return preview.rows
    return preview.rows.filter((r) =>
      preview.columns.some((c) => rawCellString(r[c]).toLowerCase().includes(q)),
    )
  }, [preview, previewFilter])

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

  // Native macOS Finder / TablePlus keyboard ergonomics (/, ⌘F, Space Quick Look, ↑, ↓, Enter, Backspace, Escape)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }

      const target = e.target as HTMLElement | null
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      if (typing) return

      if (e.key === '/' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault()
        searchInputRef.current?.focus()
      } else if (e.key === ' ' && !e.metaKey && !e.ctrlKey) {
        if (focusedIndex >= 0 && rows[focusedIndex] && !rows[focusedIndex]!.isFolder) {
          e.preventDefault()
          const targetKey = rows[focusedIndex]!.key
          if (inspectedKey === targetKey) setInspectedKey(null)
          else void loadInspector(targetKey)
        } else if (inspectedKey) {
          e.preventDefault()
          setInspectedKey(null)
        }
      } else if (e.key === 'Escape' && inspectedKey) {
        if (editing) setEditing(false)
        else if (inspectorExpanded) setInspectorExpanded(false)
        else setInspectedKey(null)
      } else if (e.key === 'ArrowDown' && rows.length > 0) {
        e.preventDefault()
        setFocusedIndex((idx) => {
          const next = Math.min(rows.length - 1, idx + 1)
          rowVirtualizer.scrollToIndex(next, { align: 'auto' })
          return next
        })
      } else if (e.key === 'ArrowUp' && rows.length > 0) {
        e.preventDefault()
        setFocusedIndex((idx) => {
          const next = Math.max(0, idx <= 0 ? 0 : idx - 1)
          rowVirtualizer.scrollToIndex(next, { align: 'auto' })
          return next
        })
      } else if (e.key === 'Enter' && focusedIndex >= 0 && rows[focusedIndex]) {
        const entry = rows[focusedIndex]!
        if (entry.isFolder) props.onPrefixChange(entry.key)
        else void loadInspector(entry.key)
      } else if (e.key === 'Backspace' && props.prefix) {
        e.preventDefault()
        const segs = props.prefix.split('/').filter(Boolean)
        segs.pop()
        props.onPrefixChange(segs.length > 0 ? `${segs.join('/')}/` : '')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    rows,
    focusedIndex,
    inspectedKey,
    inspectorExpanded,
    editing,
    props.prefix,
    props.onPrefixChange,
    loadInspector,
    rowVirtualizer,
  ])

  const uploadEntries = async (entries: Array<{ file: File; relPath: string }>) => {
    if (entries.length === 0 || !props.bucket) return
    let okCount = 0
    for (let i = 0; i < entries.length; i++) {
      const { file, relPath } = entries[i]!
      const key = `${props.prefix}${relPath.replace(/^\/+/, '')}`
      setUploadProgress({ done: i, total: entries.length, current: relPath })
      try {
        const res = await fetch('/api/objects/upload', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'x-sagent-conn': props.conn,
            'x-sagent-bucket': encodeURIComponent(props.bucket),
            'x-sagent-key': encodeURIComponent(key),
            'content-type': file.type || 'application/octet-stream',
          },
          body: await file.arrayBuffer(),
        })
        if (!res.ok) throw new Error(`Upload failed (${res.status})`)
        okCount++
      } catch (err) {
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      }
    }
    setUploadProgress(null)
    if (okCount > 0) {
      props.onNotify(
        props.lang === 'zh'
          ? okCount === 1
            ? `已上传 ${entries[0]!.relPath}`
            : `已上传 ${okCount} 个文件`
          : okCount === 1
            ? `Uploaded ${entries[0]!.relPath}`
            : `Uploaded ${okCount} files`,
      )
    }
    void loadList()
  }

  const handleCreateFolder = async () => {
    const clean = newFolderName.trim().replace(/^\/+|\/+$/g, '')
    if (!clean) return
    const key = `${props.prefix}${clean}/.keep`
    await fetch('/api/objects/upload', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'x-sagent-conn': props.conn,
        'x-sagent-bucket': encodeURIComponent(props.bucket),
        'x-sagent-key': encodeURIComponent(key),
        'content-type': 'text/plain',
      },
      body: new Uint8Array(0),
    })
    setNewFolderName('')
    setNewFolderOpen(false)
    props.onNotify(props.lang === 'zh' ? `已创建目录 ${clean}/` : `Created folder ${clean}/`)
    void loadList()
  }

  const handleDeleteKeys = async (keys: string[]) => {
    if (keys.length === 0) return
    try {
      const res = await apiJson<{ deleted: number }>('/api/objects/delete', {
        method: 'POST',
        body: JSON.stringify({
          conn: props.conn,
          bucket: props.bucket,
          items: keys.map((key) => ({ key })),
        }),
      })
      props.onNotify(
        props.lang === 'zh' ? `已删除 ${res.deleted} 个对象` : `Deleted ${res.deleted} object(s)`,
      )
      props.onSelectedKeysChange([])
      setConfirmDelete(false)
      if (inspectedKey && keys.includes(inspectedKey)) setInspectedKey(null)
      void loadList()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  const handleBatchStorageClass = async () => {
    if (props.selectedKeys.length === 0) return
    try {
      await apiJson('/api/transfers/storage-class', {
        method: 'POST',
        body: JSON.stringify({
          conn: props.conn,
          bucket: props.bucket,
          keys: props.selectedKeys,
          storageClass: batchClass,
        }),
      })
      props.onNotify(
        props.lang === 'zh'
          ? `已加入队列：${props.selectedKeys.length} 个对象转为 ${batchClass}`
          : `Queued StorageClass -> ${batchClass} for ${props.selectedKeys.length} object(s)`,
      )
      setTimeout(() => void loadList(), 500)
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  const handlePresign = async (key: string, sec = presignTtl) => {
    try {
      const res = await apiJson<{ url: string }>('/api/objects/presign', {
        method: 'POST',
        body: JSON.stringify({ conn: props.conn, bucket: props.bucket, key, expiresInSec: sec }),
      })
      setPresignedUrl(res.url)
      props.onNotify(props.lang === 'zh' ? '已生成临时分享链接' : 'Presigned share link generated')
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  const handleAddTag = async () => {
    if (!inspectedKey || !stat || !tagDraftKey.trim()) return
    const nextTags = { ...stat.tags, [tagDraftKey.trim()]: tagDraftVal.trim() }
    await apiJson('/api/objects/tags', {
      method: 'POST',
      body: JSON.stringify({
        conn: props.conn,
        bucket: props.bucket,
        key: inspectedKey,
        tags: nextTags,
      }),
    })
    setStat({ ...stat, tags: nextTags })
    setTagDraftKey('')
    setTagDraftVal('')
    props.onNotify(props.lang === 'zh' ? '已更新对象标签' : 'Object tags updated')
  }

  const handleRestoreDeleteMarker = async (v: ObjectVersion) => {
    await apiJson('/api/ops/undelete', {
      method: 'POST',
      body: JSON.stringify({
        conn: props.conn,
        bucket: props.bucket,
        items: [{ key: v.key, deleteMarkerVersionId: v.versionId }],
      }),
    })
    props.onNotify(props.lang === 'zh' ? `已恢复 ${v.key}` : `Restored ${v.key}`)
    if (inspectedKey) void loadInspector(inspectedKey)
    void loadList()
  }

  const copyCell = (val: unknown) => {
    const s = rawCellString(val)
    if (!s) return
    void navigator.clipboard.writeText(s)
    props.onNotify(props.lang === 'zh' ? `已复制：${s.slice(0, 36)}` : `Copied: ${s.slice(0, 36)}`)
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

  const sqlPresets = useMemo(() => {
    if (!preview || (preview.kind !== 'parquet' && preview.kind !== 'table')) return []
    const cols = preview.columns
    const firstStr = cols[1] || cols[0] || '*'
    const out = [
      { label: 'Top 50', sql: 'SELECT * FROM data LIMIT 50' },
      {
        label: zh ? `按 ${firstStr} 分组` : `Group by ${firstStr}`,
        sql: `SELECT ${firstStr}, COUNT(*) AS cnt FROM data GROUP BY ${firstStr} ORDER BY cnt DESC LIMIT 25`,
      },
    ]
    if (cols.includes('http_status')) {
      out.push({
        label: zh ? '4xx/5xx 异常' : '4xx/5xx Errors',
        sql: 'SELECT bucket, operation, http_status, COUNT(*) AS errs, AVG(latency_ms) AS avg_ms FROM data WHERE http_status >= 400 GROUP BY bucket, operation, http_status ORDER BY errs DESC',
      })
    } else if (cols.includes('amount_usd')) {
      out.push({
        label: zh ? '按区域汇总金额' : 'Revenue by Region',
        sql: 'SELECT region, COUNT(*) AS orders, SUM(amount_usd) AS total_usd, AVG(amount_usd) AS avg_usd FROM data GROUP BY region ORDER BY total_usd DESC',
      })
    }
    return out
  }, [preview, zh])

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
        void collectDroppedFiles(e.dataTransfer).then((entries) => {
          if (entries.length > 0) void uploadEntries(entries)
        })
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

      {/* ONE Unified 52px Workspace Header */}
      <header
        data-tauri-drag-region
        className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="group flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap text-[13.5px]">
          {props.headerLeading}
          {props.providerBadge}
          <button
            type="button"
            onClick={() => props.onPrefixChange('')}
            className="btn-ghost shrink-0 rounded-lg px-2 py-1 font-semibold tracking-[-0.015em]"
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
          {page && !searchResults && (
            <span
              className="ml-1.5 hidden shrink-0 rounded-full px-2 py-0.5 font-mono-num text-[11px] sm:inline"
              style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
            >
              {page.folders.length + page.objects.length}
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
            onClick={() => {
              void navigator.clipboard.writeText(`s3://${props.bucket}/${props.prefix}`)
              props.onNotify(t(props.lang, 'copied'))
            }}
            className="btn-ghost ml-0.5 shrink-0 rounded-md p-1 opacity-0 transition group-hover:opacity-100"
          >
            <Copy className="h-3 w-3" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Clean Search Capsule */}
          <div
            className="flex items-center overflow-hidden rounded-xl border transition focus-within:border-indigo-500/60"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
          >
            <Search
              className="pointer-events-none ml-2.5 h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              ref={searchInputRef}
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value)
                if (!e.target.value.trim()) setSearchResults(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && recursiveMode) void runRecursiveSearch(filter)
                else if (e.key === 'Escape') searchInputRef.current?.blur()
              }}
              placeholder={
                recursiveMode
                  ? t(props.lang, 'searchAllPlaceholder')
                  : t(props.lang, 'searchPlaceholder')
              }
              className="w-32 bg-transparent px-2 py-1 text-[12px] outline-none transition-[width] focus:w-44"
              style={{ color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              title={zh ? '切换全桶递归搜索' : 'Toggle recursive search'}
              onClick={() => {
                const next = !recursiveMode
                setRecursiveMode(next)
                if (next && filter.trim()) void runRecursiveSearch(filter)
                if (!next) setSearchResults(null)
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
            className="btn-primary flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-medium"
          >
            <Upload className="h-3.5 w-3.5" />
            {t(props.lang, 'upload')}
          </button>

          <button
            type="button"
            onClick={() => setNewFolderOpen((v) => !v)}
            title={t(props.lang, 'newFolder')}
            className="btn-ghost rounded-xl p-1.5"
          >
            <FolderPlus className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => props.onOpenCopySync(props.selectedKeys)}
            title={t(props.lang, 'copySync')}
            className="btn-ghost rounded-xl p-1.5"
          >
            <ArrowRightLeft className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => void loadList()}
            title={t(props.lang, 'refresh')}
            className="btn-ghost rounded-xl p-1.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {props.headerTrailing}
        </div>
      </header>

      {/* Inline New Folder Bar */}
      {newFolderOpen && (
        <div
          className="flex items-center gap-2 border-b px-5 py-2.5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
        >
          <input
            autoFocus
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreateFolder()
              else if (e.key === 'Escape') setNewFolderOpen(false)
            }}
            placeholder={zh ? '输入新目录名...' : 'folder-name'}
            className="w-64 rounded-xl border px-3 py-1.5 text-xs outline-none focus:border-indigo-500"
            style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
          />
          <button
            type="button"
            onClick={() => void handleCreateFolder()}
            className="btn-primary rounded-xl px-3.5 py-1.5 text-xs font-medium"
          >
            {t(props.lang, 'create')}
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

      {/* Main Split: Borderless Floating Pill File List + Draggable Resizable Inspector */}
      <div className="relative flex flex-1 overflow-hidden">
        {/* Table Pane (hidden when Inspector is expanded fullscreen) */}
        {!inspectorExpanded && (
          <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* Whisper-Quiet Column Headers */}
            <div
              className={`grid items-center px-6 pt-3 pb-1.5 text-[11px] font-medium select-none ${
                inspectedKey
                  ? 'grid-cols-[26px_1fr_84px]'
                  : 'grid-cols-[26px_1fr_92px_120px_108px_88px]'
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
                  className="flex items-center justify-center gap-1 transition hover:text-indigo-500 dark:hover:text-indigo-400"
                >
                  {t(props.lang, 'colClass')} {renderSortIcon('class')}
                </button>
              )}
              {!inspectedKey && (
                <button
                  type="button"
                  onClick={() => toggleSort('modified')}
                  className="flex items-center justify-end gap-1 transition hover:text-indigo-500 dark:hover:text-indigo-400"
                >
                  {t(props.lang, 'colModified')} {renderSortIcon('modified')}
                </button>
              )}
              {!inspectedKey && <div />}
            </div>

            {error ? (
              <div className="p-6 text-xs text-rose-600 dark:text-rose-400">{error}</div>
            ) : (
              <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 pb-16">
                {rows.length === 0 && !loading ? (
                  <div
                    className="flex h-64 flex-col items-center justify-center gap-2.5 text-xs"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Folder className="h-9 w-9 opacity-25" />
                    <div>
                      {searchResults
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
                                : 'transparent',
                          }}
                          className={`group grid cursor-pointer items-center rounded-xl px-3 text-[13px] transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.035] ${
                            inspectedKey
                              ? 'grid-cols-[26px_1fr_84px]'
                              : 'grid-cols-[26px_1fr_92px_120px_108px_88px]'
                          }`}
                          onClick={() => {
                            setFocusedIndex(vRow.index)
                            if (entry.isFolder) props.onPrefixChange(entry.key)
                            else void loadInspector(entry.key)
                          }}
                          onContextMenu={(e) => {
                            if (entry.isFolder) return
                            e.preventDefault()
                            setCtxMenu({ x: e.clientX, y: e.clientY, entry })
                          }}
                        >
                          <div
                            onClick={(e) => {
                              e.stopPropagation()
                              if (!entry.isFolder) toggleSelect(entry.key)
                            }}
                          >
                            {!entry.isFolder && (
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => {}}
                                className={`h-3.5 w-3.5 rounded accent-indigo-500 transition ${
                                  isSelected ? 'opacity-100' : 'opacity-30 group-hover:opacity-100'
                                }`}
                              />
                            )}
                          </div>
                          <div className="flex min-w-0 items-center gap-2.5 pr-2">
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
                            <div className="flex justify-center">
                              {entry.isFolder ? null : classBadge(entry.storageClass)}
                            </div>
                          )}
                          {!inspectedKey && (
                            <div
                              className="font-mono-num text-right text-[11.5px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {formatTimeAgo(entry.lastModified, props.lang)}
                            </div>
                          )}
                          {!inspectedKey && (
                            <div className="flex items-center justify-end gap-0.5 opacity-0 transition group-hover:opacity-100">
                              {!entry.isFolder && (
                                <>
                                  <a
                                    href={`/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: entry.key })}`}
                                    onClick={(e) => e.stopPropagation()}
                                    title={t(props.lang, 'download')}
                                    className="btn-ghost rounded-lg p-1.5"
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                  </a>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      void loadInspector(entry.key, 'preview')
                                      void handlePresign(entry.key)
                                    }}
                                    title={t(props.lang, 'presign')}
                                    className="btn-ghost rounded-lg p-1.5"
                                  >
                                    <Link2 className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setCtxMenu({ x: e.clientX, y: e.clientY, entry })
                                    }}
                                    title="..."
                                    className="btn-ghost rounded-lg p-1.5"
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

                {page?.truncated && page.nextCursor && !searchResults && (
                  <div className="flex justify-center p-4">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void loadMore()}
                      className="btn-ghost rounded-xl border px-4 py-1.5 text-xs font-medium"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-panel)',
                      }}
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
                      {uploadProgress.done + 1}/{uploadProgress.total}
                    </span>
                  </div>
                  <div
                    className="h-1.5 w-full overflow-hidden rounded-full"
                    style={{ backgroundColor: 'var(--bg-elevated)' }}
                  >
                    <div
                      className="h-full rounded-full bg-indigo-500 transition-all duration-200"
                      style={{
                        width: `${Math.round(((uploadProgress.done + 0.5) / uploadProgress.total) * 100)}%`,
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
                    <option value="STANDARD">STANDARD</option>
                    <option value="STANDARD_IA">STANDARD_IA</option>
                    <option value="GLACIER_IR">GLACIER_IR</option>
                    <option value="DEEP_ARCHIVE">DEEP_ARCHIVE</option>
                  </select>
                  <button
                    type="button"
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
            className="group relative z-10 w-1.5 shrink-0 cursor-col-resize"
          >
            <div
              className="mx-auto h-full w-px transition-colors group-hover:w-[2px] group-hover:bg-indigo-500/70"
              style={{ backgroundColor: 'var(--border-subtle)' }}
            />
          </div>
        )}

        {/* Elevated Resizable & Expandable Inspector / SQL Studio */}
        {inspectedKey && (
          <div
            style={{
              width: inspectorExpanded ? '100%' : `min(${inspectorWidth}px, 60%)`,
              backgroundColor: 'var(--bg-panel)',
            }}
            className="animate-drawer flex min-w-0 max-w-full shrink-0 flex-col overflow-hidden"
          >
            {/* Inspector Header */}
            <div
              className="flex items-center justify-between gap-2 border-b px-5 py-3"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="min-w-0">
                <div className="truncate text-[14px] font-semibold tracking-[-0.015em]">
                  {inspectedKey.split('/').pop()}
                </div>
                <div
                  className="truncate font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {inspectedKey}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(`s3://${props.bucket}/${inspectedKey}`)
                    props.onNotify(t(props.lang, 'copied'))
                  }}
                  title={t(props.lang, 'copyUri')}
                  className="btn-ghost rounded-lg p-1.5"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onAskCopilot(
                      zh
                        ? `请深入分析对象 "${inspectedKey}"（位于 ${props.bucket}，连接 ${props.conn}），检查字段结构、数据异常或存储优化建议。`
                        : `Analyze object "${inspectedKey}" in bucket "${props.bucket}" (connection "${props.conn}") — inspect its schema, data anomalies, or storage efficiency.`,
                    )
                  }
                  className="flex items-center gap-1 rounded-lg bg-indigo-500/12 px-2.5 py-1 text-[11.5px] font-medium text-indigo-600 transition hover:bg-indigo-500/20 dark:text-indigo-300"
                >
                  <Sparkles className="h-3 w-3" />
                  {t(props.lang, 'askAi')}
                </button>
                <a
                  href={`/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: inspectedKey })}`}
                  className="btn-ghost rounded-lg p-1.5"
                  title={t(props.lang, 'download')}
                >
                  <Download className="h-3.5 w-3.5" />
                </a>
                <button
                  type="button"
                  onClick={() => void handlePresign(inspectedKey)}
                  className="btn-ghost rounded-lg p-1.5"
                  title={t(props.lang, 'presign')}
                >
                  <Link2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setInspectorExpanded((v) => !v)}
                  title={
                    inspectorExpanded
                      ? zh
                        ? '退出全宽预览'
                        : 'Restore split view'
                      : zh
                        ? '全宽专注预览'
                        : 'Expand preview'
                  }
                  className="btn-ghost rounded-lg p-1.5"
                >
                  {inspectorExpanded ? (
                    <Minimize2 className="h-3.5 w-3.5" />
                  ) : (
                    <Maximize2 className="h-3.5 w-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setInspectorExpanded(false)
                    setEditing(false)
                    setInspectedKey(null)
                  }}
                  className="btn-ghost rounded-lg p-1.5"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Presigned URL Share Strip */}
            {presignedUrl && (
              <div
                className="flex items-center gap-2 border-b bg-emerald-500/8 px-5 py-2 text-[11.5px]"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <select
                  value={presignTtl}
                  onChange={(e) => {
                    const sec = Number(e.target.value)
                    setPresignTtl(sec)
                    void handlePresign(inspectedKey, sec)
                  }}
                  className="rounded-md border px-1.5 py-0.5 font-mono-num text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-panel)',
                  }}
                >
                  <option value={900}>15m</option>
                  <option value={3600}>1h</option>
                  <option value={86400}>24h</option>
                  <option value={604800}>7d</option>
                </select>
                <input
                  readOnly
                  value={presignedUrl}
                  className="min-w-0 flex-1 truncate bg-transparent font-mono-num text-[11px] outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(presignedUrl)
                    setCopiedKey(true)
                    setTimeout(() => setCopiedKey(false), 1500)
                  }}
                  className="flex items-center gap-1 rounded-md bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                >
                  {copiedKey ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copiedKey ? t(props.lang, 'copied') : t(props.lang, 'copy')}
                </button>
              </div>
            )}

            {/* Inspector Segmented Tabs */}
            <div
              className="flex items-center gap-1 border-b px-5 py-2 text-[12px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {[
                { id: 'preview', label: t(props.lang, 'preview'), icon: Eye, show: true },
                {
                  id: 'sql',
                  label: t(props.lang, 'sqlQuery'),
                  icon: Database,
                  show: isQueryableKey(inspectedKey),
                },
                { id: 'meta', label: t(props.lang, 'metadata'), icon: Tag, show: true },
                {
                  id: 'versions',
                  label: `${t(props.lang, 'versions')} (${versions.length})`,
                  icon: History,
                  show: true,
                },
              ]
                .filter((x) => x.show)
                .map((tab) => {
                  const Icon = tab.icon
                  const active = inspectorTab === tab.id
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setInspectorTab(tab.id as any)
                        if (tab.id === 'sql' && !sqlResult && !sqlRunning) {
                          void runSql(inspectedKey)
                        }
                      }}
                      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition ${
                        active ? '' : 'btn-ghost'
                      }`}
                      style={{
                        backgroundColor: active ? 'var(--accent-soft)' : undefined,
                        color: active ? 'var(--accent)' : undefined,
                      }}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {tab.label}
                    </button>
                  )
                })}
            </div>

            {/* Inspector Body */}
            <div className="flex-1 overflow-auto p-5">
              {inspectLoading ? (
                <div className="space-y-3 py-4">
                  <div className="h-5 w-52 animate-pulse rounded-lg bg-current opacity-10" />
                  <div className="h-44 w-full animate-pulse rounded-xl bg-current opacity-5" />
                </div>
              ) : inspectorTab === 'sql' ? (
                <div className="space-y-3.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {sqlPresets.map((pr) => (
                      <button
                        key={pr.label}
                        type="button"
                        onClick={() => {
                          setSqlText(pr.sql)
                          void runSql(inspectedKey, pr.sql)
                        }}
                        className="btn-ghost rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        ⚡ {pr.label}
                      </button>
                    ))}
                  </div>

                  <div
                    className="overflow-hidden rounded-xl border transition focus-within:border-indigo-500/60"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <textarea
                      rows={3}
                      value={sqlText}
                      onChange={(e) => setSqlText(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                          e.preventDefault()
                          void runSql(inspectedKey)
                        }
                      }}
                      className="w-full resize-none bg-transparent p-3 font-mono-num text-[12px] leading-relaxed outline-none"
                    />
                    <div
                      className="flex items-center justify-between border-t px-3 py-2 text-[11px]"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-panel)',
                      }}
                    >
                      <span className="font-mono-num" style={{ color: 'var(--text-muted)' }}>
                        {sqlResult
                          ? zh
                            ? `返回 ${sqlResult.rows.length}/${sqlResult.totalMatched} 行 · ${sqlResult.elapsedMs}ms`
                            : `${sqlResult.rows.length}/${sqlResult.totalMatched} rows · ${sqlResult.elapsedMs}ms`
                          : zh
                            ? '表名: data · ⌘↵ 执行'
                            : 'Table: data · ⌘↵'}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {sqlResult && sqlResult.rows.length > 0 && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                exportRowsFile(
                                  inspectedKey.split('/').pop() || 'query',
                                  sqlResult.columns,
                                  sqlResult.rows,
                                  'csv',
                                )
                              }
                              className="btn-ghost rounded-md border px-2 py-0.5 text-[11px] font-medium"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              CSV
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                exportRowsFile(
                                  inspectedKey.split('/').pop() || 'query',
                                  sqlResult.columns,
                                  sqlResult.rows,
                                  'json',
                                )
                              }
                              className="btn-ghost rounded-md border px-2 py-0.5 text-[11px] font-medium"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              JSON
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          disabled={sqlRunning}
                          onClick={() => void runSql(inspectedKey)}
                          className="btn-accent flex items-center gap-1 rounded-lg px-3 py-1 font-medium"
                        >
                          <Play className="h-3 w-3" />
                          {sqlRunning ? t(props.lang, 'runningSql') : t(props.lang, 'runSql')}
                        </button>
                      </div>
                    </div>
                  </div>

                  {sqlError && (
                    <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
                      {sqlError}
                    </div>
                  )}

                  {sqlResult && (
                    <div
                      className="max-h-[500px] overflow-auto rounded-xl border"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <table className="w-full border-collapse text-left font-mono-num text-[11.5px]">
                        <thead className="sticky top-0 z-10">
                          <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                            {sqlResult.columns.map((c) => (
                              <th
                                key={c}
                                className="whitespace-nowrap border-b px-2.5 py-2 font-semibold"
                                style={{
                                  borderColor: 'var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {c}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {sqlResult.rows.map((r, i) => (
                            <tr
                              key={i}
                              className="border-b transition-colors last:border-b-0 hover:bg-black/[0.02] dark:hover:bg-white/[0.025]"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              {sqlResult.columns.map((c) => (
                                <td
                                  key={c}
                                  onClick={() => copyCell(r[c])}
                                  title={zh ? '点击复制单元格值' : 'Click to copy cell'}
                                  className="max-w-[200px] cursor-copy truncate whitespace-nowrap px-2.5 py-1.5"
                                >
                                  {renderCellValue(c, r[c])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ) : inspectorTab === 'preview' && preview ? (
                preview.kind === 'parquet' ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-1.5 font-mono-num text-[11px]">
                        <span className="rounded-md bg-violet-500/12 px-2 py-0.5 font-semibold text-violet-700 dark:text-violet-300">
                          PARQUET
                        </span>
                        <span
                          className="rounded-md px-2 py-0.5"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {preview.rowCount.toLocaleString()} {zh ? '行' : 'rows'} ·{' '}
                          {preview.schema.length} {zh ? '列' : 'cols'}
                        </span>
                        <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">
                          {zh ? '按需读取' : 'Range'} {formatBytes(preview.rangeBytesFetched)} /{' '}
                          {formatBytes(preview.size)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {parquetSubTab === 'data' && (
                          <div
                            className="flex items-center rounded-lg border px-2 py-0.5 transition focus-within:border-indigo-500/60"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              backgroundColor: 'var(--bg-canvas)',
                            }}
                          >
                            <Search className="h-3 w-3 opacity-45" />
                            <input
                              value={previewFilter}
                              onChange={(e) => setPreviewFilter(e.target.value)}
                              placeholder={zh ? '筛选预览行...' : 'Filter rows...'}
                              className="w-24 bg-transparent pl-1.5 text-[11px] outline-none"
                            />
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            exportRowsFile(
                              inspectedKey.split('/').pop() || 'parquet',
                              preview.columns,
                              filteredPreviewRows,
                              'csv',
                            )
                          }
                          className="btn-ghost rounded-md border px-2 py-0.5 text-[11px] font-medium"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          {t(props.lang, 'exportCsv')}
                        </button>
                        <div
                          className="flex rounded-lg p-0.5 text-[11px]"
                          style={{ backgroundColor: 'var(--bg-elevated)' }}
                        >
                          <button
                            type="button"
                            onClick={() => setParquetSubTab('data')}
                            className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                              parquetSubTab === 'data' ? 'shadow-xs' : 'opacity-65'
                            }`}
                            style={{
                              backgroundColor:
                                parquetSubTab === 'data' ? 'var(--bg-panel)' : 'transparent',
                            }}
                          >
                            {zh ? '数据' : 'Data'} ({filteredPreviewRows.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setParquetSubTab('schema')}
                            className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                              parquetSubTab === 'schema' ? 'shadow-xs' : 'opacity-65'
                            }`}
                            style={{
                              backgroundColor:
                                parquetSubTab === 'schema' ? 'var(--bg-panel)' : 'transparent',
                            }}
                          >
                            {zh ? '结构' : 'Schema'} ({preview.schema.length})
                          </button>
                        </div>
                      </div>
                    </div>

                    {parquetSubTab === 'schema' ? (
                      <div
                        className="overflow-hidden rounded-xl border"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <table className="w-full border-collapse text-left font-mono-num text-[11.5px]">
                          <thead>
                            <tr
                              style={{
                                backgroundColor: 'var(--bg-elevated)',
                                color: 'var(--text-muted)',
                              }}
                            >
                              <th
                                className="border-b px-3 py-2"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                {zh ? '列名' : 'Column'}
                              </th>
                              <th
                                className="border-b px-3 py-2"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                {zh ? '物理类型' : 'Physical Type'}
                              </th>
                              <th
                                className="border-b px-3 py-2"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                {zh ? '逻辑 / 约束' : 'Logical / Repetition'}
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {preview.schema.map((col) => (
                              <tr
                                key={col.name}
                                className="border-b last:border-b-0"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                <td className="px-3 py-2 font-semibold text-indigo-600 dark:text-indigo-300">
                                  {col.name}
                                </td>
                                <td className="px-3 py-2 text-violet-600 dark:text-violet-300">
                                  {col.type}
                                </td>
                                <td className="px-3 py-2 opacity-65">
                                  {col.convertedType || col.repetition || '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <div
                        className="max-h-[580px] overflow-auto rounded-xl border"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <table className="w-full border-collapse text-left font-mono-num text-[11.5px]">
                          <thead className="sticky top-0 z-10">
                            <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                              {preview.columns.map((c) => (
                                <th
                                  key={c}
                                  className="whitespace-nowrap border-b px-2.5 py-2 font-semibold"
                                  style={{
                                    borderColor: 'var(--border-subtle)',
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  {c}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {filteredPreviewRows.map((row, idx) => (
                              <tr
                                key={idx}
                                className="border-b transition-colors last:border-b-0 hover:bg-black/[0.02] dark:hover:bg-white/[0.025]"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                {preview.columns.map((c) => (
                                  <td
                                    key={c}
                                    onClick={() => copyCell(row[c])}
                                    title={zh ? '点击复制单元格值' : 'Click to copy cell'}
                                    className="max-w-[200px] cursor-copy truncate whitespace-nowrap px-2.5 py-1.5"
                                  >
                                    {renderCellValue(c, row[c])}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                ) : preview.kind === 'table' ? (
                  <div className="space-y-2.5">
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 font-mono-num text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span>
                        {preview.format.toUpperCase()} · {filteredPreviewRows.length}{' '}
                        {zh ? '行' : 'rows'} · {preview.columns.length} {zh ? '列' : 'cols'}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <div
                          className="flex items-center rounded-lg border px-2 py-0.5 transition focus-within:border-indigo-500/60"
                          style={{
                            borderColor: 'var(--border-subtle)',
                            backgroundColor: 'var(--bg-canvas)',
                          }}
                        >
                          <Search className="h-3 w-3 opacity-45" />
                          <input
                            value={previewFilter}
                            onChange={(e) => setPreviewFilter(e.target.value)}
                            placeholder={zh ? '筛选预览行...' : 'Filter rows...'}
                            className="w-24 bg-transparent pl-1.5 text-[11px] outline-none"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            exportRowsFile(
                              inspectedKey.split('/').pop() || 'table',
                              preview.columns,
                              filteredPreviewRows,
                              'csv',
                            )
                          }
                          className="btn-ghost rounded-md border px-2 py-0.5 font-medium"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          {t(props.lang, 'exportCsv')}
                        </button>
                      </div>
                    </div>
                    <div
                      className="max-h-[580px] overflow-auto rounded-xl border"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <table className="w-full border-collapse text-left font-mono-num text-[11.5px]">
                        <thead className="sticky top-0 z-10">
                          <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                            {preview.columns.map((c) => (
                              <th
                                key={c}
                                className="whitespace-nowrap border-b px-2.5 py-2"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                {c}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {filteredPreviewRows.map((r, i) => (
                            <tr
                              key={i}
                              className="border-b last:border-b-0 hover:bg-black/[0.02] dark:hover:bg-white/[0.025]"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              {preview.columns.map((c) => (
                                <td
                                  key={c}
                                  onClick={() => copyCell(r[c])}
                                  title={zh ? '点击复制单元格值' : 'Click to copy cell'}
                                  className="max-w-[220px] cursor-copy truncate whitespace-nowrap px-2.5 py-1.5"
                                >
                                  {renderCellValue(c, r[c])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : preview.kind === 'image' ? (
                  <div className="flex flex-col items-center gap-3">
                    <div
                      className="flex max-h-[420px] w-full items-center justify-center overflow-hidden rounded-xl border p-4"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <img
                        src={preview.dataUrl}
                        alt={preview.key}
                        className="max-h-[380px] max-w-full object-contain"
                      />
                    </div>
                    <div
                      className="font-mono-num text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {preview.contentType} · {formatBytes(preview.size)}
                    </div>
                  </div>
                ) : preview.kind === 'json' || preview.kind === 'text' ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="font-mono-num text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {preview.kind === 'json' ? 'JSON' : preview.language.toUpperCase()} ·{' '}
                        {formatBytes(preview.size)}
                        {preview.truncated
                          ? zh
                            ? ' (已截断，只读)'
                            : ' (truncated, read-only)'
                          : ''}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {editing ? (
                          <>
                            <button
                              type="button"
                              onClick={() => setEditing(false)}
                              className="btn-ghost rounded-lg border px-2.5 py-1 text-[11px] font-medium"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              {t(props.lang, 'cancel')}
                            </button>
                            <button
                              type="button"
                              disabled={editSaving}
                              onClick={() => void handleSaveInlineEdit()}
                              className="btn-accent flex items-center gap-1 rounded-lg px-3 py-1 text-[11px] font-medium"
                            >
                              <Save className="h-3 w-3" />
                              {editSaving
                                ? t(props.lang, 'saving')
                                : zh
                                  ? '保存到云端 (⌘S)'
                                  : 'Save to Cloud (⌘S)'}
                            </button>
                          </>
                        ) : (
                          <>
                            {!preview.truncated && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditDraft(preview.text)
                                  setEditing(true)
                                }}
                                className="btn-ghost flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                <Pencil className="h-3 w-3" />
                                {zh ? '编辑' : 'Edit'}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                void navigator.clipboard.writeText(preview.text)
                                props.onNotify(t(props.lang, 'copied'))
                              }}
                              className="btn-ghost flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px]"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              <Copy className="h-3 w-3" /> {t(props.lang, 'copyContent')}
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {editing ? (
                      <textarea
                        autoFocus
                        rows={22}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                            e.preventDefault()
                            void handleSaveInlineEdit()
                          }
                        }}
                        className="w-full rounded-xl border p-4 font-mono-num text-[11.5px] leading-relaxed outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-strong)',
                        }}
                      />
                    ) : preview.kind === 'json' ? (
                      <JsonSyntaxView text={preview.text} />
                    ) : (
                      <pre
                        className="max-h-[600px] overflow-auto rounded-xl border p-4 font-mono-num text-[11.5px] leading-relaxed"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      >
                        {preview.text}
                      </pre>
                    )}
                  </div>
                ) : (
                  <pre
                    className="overflow-auto rounded-xl border p-4 font-mono-num text-[11px]"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    {preview.hexPreview}
                  </pre>
                )
              ) : inspectorTab === 'meta' && stat ? (
                <div className="space-y-4 text-[12px]">
                  <div className="grid grid-cols-2 gap-2.5">
                    {[
                      [t(props.lang, 'colSize'), formatBytes(stat.size)],
                      [t(props.lang, 'colClass'), stat.storageClass || 'STANDARD'],
                      ['Content-Type', stat.contentType || '—'],
                      ['ETag', stat.etag || '—'],
                      [t(props.lang, 'colModified'), stat.lastModified || '—'],
                      ['Version ID', stat.versionId || '—'],
                    ].map(([k, v]) => (
                      <div
                        key={k}
                        className="rounded-xl border p-2.5"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {k}
                        </div>
                        <div className="mt-0.5 truncate font-mono-num text-[11.5px] font-medium">
                          {v}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div>
                    <div className="mb-2 font-semibold">{t(props.lang, 'objectTags')}</div>
                    <div className="mb-2.5 flex flex-wrap gap-1.5">
                      {Object.entries(stat.tags).length === 0 ? (
                        <span className="text-xs opacity-50">{t(props.lang, 'noTags')}</span>
                      ) : (
                        Object.entries(stat.tags).map(([k, v]) => (
                          <span
                            key={k}
                            className="rounded-full border px-2.5 py-0.5 font-mono-num text-[11px]"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              backgroundColor: 'var(--bg-elevated)',
                            }}
                          >
                            {k}={v}
                          </span>
                        ))
                      )}
                    </div>
                    <div className="flex gap-1.5">
                      <input
                        value={tagDraftKey}
                        onChange={(e) => setTagDraftKey(e.target.value)}
                        placeholder="key"
                        className="w-28 rounded-lg border px-2.5 py-1 text-xs outline-none focus:border-indigo-500"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      />
                      <input
                        value={tagDraftVal}
                        onChange={(e) => setTagDraftVal(e.target.value)}
                        placeholder="value"
                        className="flex-1 rounded-lg border px-2.5 py-1 text-xs outline-none focus:border-indigo-500"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => void handleAddTag()}
                        className="btn-primary rounded-lg px-3 py-1 text-xs font-medium"
                      >
                        {t(props.lang, 'addTag')}
                      </button>
                    </div>
                  </div>
                </div>
              ) : inspectorTab === 'versions' ? (
                <div className="space-y-2">
                  {versions.length === 0 ? (
                    <div className="text-xs opacity-55">{t(props.lang, 'noVersions')}</div>
                  ) : (
                    versions.map((v) => (
                      <div
                        key={v.versionId}
                        className="flex items-center justify-between rounded-xl border p-3 text-[12px]"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        <div>
                          <div className="flex items-center gap-1.5 font-mono-num">
                            <span className="font-semibold">{v.versionId}</span>
                            {v.isLatest && (
                              <span className="rounded-md bg-indigo-500/12 px-1.5 py-0.2 text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
                                {zh ? '最新' : 'LATEST'}
                              </span>
                            )}
                            {v.isDeleteMarker && (
                              <span className="rounded-md bg-rose-500/12 px-1.5 py-0.2 text-[10px] font-medium text-rose-600 dark:text-rose-300">
                                {zh ? '删除标记' : 'DELETE MARKER'}
                              </span>
                            )}
                          </div>
                          <div
                            className="mt-0.5 font-mono-num text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {formatBytes(v.size)} · {v.lastModified}
                          </div>
                        </div>
                        {v.isDeleteMarker && (
                          <button
                            type="button"
                            onClick={() => void handleRestoreDeleteMarker(v)}
                            className="flex items-center gap-1 rounded-lg bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                          >
                            <RotateCcw className="h-3 w-3" />
                            {t(props.lang, 'undeleteAction')}
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>

      {/* Frosted Glass Native Right-Click Context Menu */}
      {ctxMenu && (
        <div
          style={{
            top: Math.min(ctxMenu.y, window.innerHeight - 250),
            left: Math.min(ctxMenu.x, window.innerWidth - 210),
          }}
          className="surface-glass animate-modal fixed z-50 w-48 overflow-hidden rounded-xl p-1 text-xs"
        >
          <button
            type="button"
            onClick={() => void loadInspector(ctxMenu.entry.key, 'preview')}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <Eye className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />{' '}
            {t(props.lang, 'preview')}
          </button>
          {isQueryableKey(ctxMenu.entry.key) && (
            <button
              type="button"
              onClick={() => void loadInspector(ctxMenu.entry.key, 'sql')}
              className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
            >
              <Database className="h-3.5 w-3.5 text-violet-500 dark:text-violet-400" />{' '}
              {t(props.lang, 'sqlQuery')}
            </button>
          )}
          <a
            href={`/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: ctxMenu.entry.key })}`}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <Download className="h-3.5 w-3.5" /> {t(props.lang, 'download')}
          </a>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(`s3://${props.bucket}/${ctxMenu.entry.key}`)
              props.onNotify(t(props.lang, 'copied'))
            }}
            className="btn-ghost flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
          >
            <Copy className="h-3.5 w-3.5" /> {t(props.lang, 'copyUri')}
          </button>
          <button
            type="button"
            onClick={() => {
              void loadInspector(ctxMenu.entry.key, 'preview')
              void handlePresign(ctxMenu.entry.key)
            }}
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
            onClick={() => void handleDeleteKeys([ctxMenu.entry.key])}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" /> {t(props.lang, 'delete')}
          </button>
        </div>
      )}
    </div>
  )
}
