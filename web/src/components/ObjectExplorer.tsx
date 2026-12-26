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
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Table2,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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

function fileIcon(entry: ObjectEntry) {
  if (entry.isFolder) return <Folder className="h-4 w-4 text-sky-400" />
  const lower = entry.name.toLowerCase()
  if (lower.endsWith('.parquet')) return <Table2 className="h-4 w-4 text-violet-400" />
  if (lower.endsWith('.csv') || lower.endsWith('.tsv'))
    return <FileSpreadsheet className="h-4 w-4 text-emerald-400" />
  if (
    lower.endsWith('.json') ||
    lower.endsWith('.jsonl') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.sql')
  )
    return <FileCode2 className="h-4 w-4 text-amber-400" />
  if (
    lower.endsWith('.gz') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.zst') ||
    lower.endsWith('.tar')
  )
    return <FileArchive className="h-4 w-4 text-orange-400" />
  if (/\.(png|jpe?g|gif|webp|svg)$/.test(lower))
    return <FileImage className="h-4 w-4 text-pink-400" />
  return <FileText className="h-4 w-4 opacity-65" />
}

function classBadge(sc?: string) {
  if (!sc) return null
  const upper = sc.toUpperCase()
  const cls =
    upper.includes('GLACIER') || upper.includes('ARCHIVE')
      ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
      : upper.includes('IA') || upper.includes('INFREQUENT')
        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
        : 'bg-slate-500/10 text-slate-400 border-slate-500/20'
  return (
    <span className={`rounded border px-1.5 py-0.5 font-mono-num text-[10px] ${cls}`}>{sc}</span>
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

export function ObjectExplorer(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  selectedKeys: string[]
  onPrefixChange: (prefix: string) => void
  onSelectedKeysChange: (keys: string[]) => void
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
  const [dragOver, setDragOver] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [batchClass, setBatchClass] = useState('STANDARD_IA')

  // Right-click context menu
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; entry: ObjectEntry } | null>(null)

  // Inspector Drawer state
  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<'preview' | 'sql' | 'meta' | 'versions'>(
    'preview',
  )
  const [parquetSubTab, setParquetSubTab] = useState<'data' | 'schema'>('data')
  const [preview, setPreview] = useState<ObjectPreviewResult | null>(null)
  const [stat, setStat] = useState<ObjectStat | null>(null)
  const [versions, setVersions] = useState<ObjectVersion[]>([])
  const [inspectLoading, setInspectLoading] = useState(false)
  const [presignedUrl, setPresignedUrl] = useState<string | null>(null)
  const [presignTtl, setPresignTtl] = useState(3600)
  const [copiedKey, setCopiedKey] = useState(false)
  const [tagDraftKey, setTagDraftKey] = useState('')
  const [tagDraftVal, setTagDraftVal] = useState('')

  // SQL Console state
  const [sqlText, setSqlText] = useState('SELECT * FROM data LIMIT 50')
  const [sqlResult, setSqlResult] = useState<SqlResult | null>(null)
  const [sqlError, setSqlError] = useState('')
  const [sqlRunning, setSqlRunning] = useState(false)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const clearSelRef = useRef(props.onSelectedKeysChange)
  clearSelRef.current = props.onSelectedKeysChange

  const loadList = useCallback(async () => {
    if (!props.bucket) return
    setLoading(true)
    setError('')
    setConfirmDelete(false)
    setSearchResults(null)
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
    clearSelRef.current([])
  }, [loadList])

  // Close context menu on outside click / Esc
  useEffect(() => {
    const close = () => setCtxMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [])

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

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 36,
    overscan: 16,
  })

  const uploadFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files)
    if (arr.length === 0 || !props.bucket) return
    for (const file of arr) {
      const key = `${props.prefix}${file.name}`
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
        props.onNotify(`Uploaded ${file.name}`)
      } catch (err) {
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      }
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
    props.onNotify(`Created folder ${clean}/`)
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
      props.onNotify(`Deleted ${res.deleted} object(s)`)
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
        `Queued StorageClass -> ${batchClass} for ${props.selectedKeys.length} object(s)`,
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
      props.onNotify('Presigned share link generated')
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
    props.onNotify('Object tags updated')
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
    props.onNotify(`Restored ${v.key}`)
    if (inspectedKey) void loadInspector(inspectedKey)
    void loadList()
  }

  const segments = props.prefix.split('/').filter(Boolean)
  const selectedSet = useMemo(() => new Set(props.selectedKeys), [props.selectedKeys])

  const toggleSelect = (key: string) => {
    const next = new Set(props.selectedKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    props.onSelectedKeysChange([...next])
    setConfirmDelete(false)
  }

  const renderSortIcon = (k: SortKey) => {
    if (sortKey !== k) return <ArrowUpDown className="h-3 w-3 opacity-35" />
    return sortDir === 'asc' ? (
      <ArrowUp className="h-3 w-3 text-sky-400" />
    ) : (
      <ArrowDown className="h-3 w-3 text-sky-400" />
    )
  }

  const sqlPresets = useMemo(() => {
    if (!preview || (preview.kind !== 'parquet' && preview.kind !== 'table')) return []
    const cols = preview.columns
    const firstStr = cols[1] || cols[0] || '*'
    const out = [
      { label: 'Top 50', sql: 'SELECT * FROM data LIMIT 50' },
      {
        label: `Group by ${firstStr}`,
        sql: `SELECT ${firstStr}, COUNT(*) AS cnt FROM data GROUP BY ${firstStr} ORDER BY cnt DESC LIMIT 25`,
      },
    ]
    if (cols.includes('http_status')) {
      out.push({
        label: '4xx/5xx Errors',
        sql: 'SELECT bucket, operation, http_status, COUNT(*) AS errs, AVG(latency_ms) AS avg_ms FROM data WHERE http_status >= 400 GROUP BY bucket, operation, http_status ORDER BY errs DESC',
      })
    } else if (cols.includes('amount_usd')) {
      out.push({
        label: 'Revenue by Region',
        sql: 'SELECT region, COUNT(*) AS orders, SUM(amount_usd) AS total_usd, AVG(amount_usd) AS avg_usd FROM data GROUP BY region ORDER BY total_usd DESC',
      })
    }
    return out
  }, [preview])

  return (
    <div
      className="relative flex h-full flex-col overflow-hidden"
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragOver(false)
        if (e.dataTransfer.files?.length) void uploadFiles(e.dataTransfer.files)
      }}
    >
      {/* Drag overlay */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-sky-400 bg-sky-500/10 backdrop-blur-xs">
          <Upload className="mb-2 h-8 w-8 text-sky-400" />
          <div className="text-sm font-semibold text-sky-300">
            Drop files to upload to {props.bucket}/{props.prefix}
          </div>
        </div>
      )}

      {/* Breadcrumbs + Toolbar */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2"
        style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
      >
        <div className="flex min-w-0 items-center gap-1 text-[12.5px]">
          <button
            type="button"
            onClick={() => props.onPrefixChange('')}
            className="rounded px-1.5 py-0.5 font-semibold hover:text-sky-400"
          >
            {props.bucket}
          </button>
          {segments.map((seg, i) => {
            const target = `${segments.slice(0, i + 1).join('/')}/`
            return (
              <span key={target} className="flex items-center gap-1">
                <ChevronRight className="h-3.5 w-3.5 opacity-45" />
                <button
                  type="button"
                  onClick={() => props.onPrefixChange(target)}
                  className="rounded px-1 py-0.5 hover:text-sky-400"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {seg}
                </button>
              </span>
            )
          })}
        </div>

        <div className="flex items-center gap-1.5">
          {/* Local Filter or Recursive Bucket Search */}
          <div
            className="flex items-center overflow-hidden rounded-md border"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
          >
            <div className="relative flex items-center">
              <Search
                className="pointer-events-none ml-2 h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--text-muted)' }}
              />
              <input
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value)
                  if (!e.target.value.trim()) setSearchResults(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && recursiveMode) void runRecursiveSearch(filter)
                }}
                placeholder={
                  recursiveMode
                    ? props.lang === 'zh'
                      ? '全桶递归搜索 (回车)...'
                      : 'Recursive search (Enter)...'
                    : t(props.lang, 'searchPlaceholder')
                }
                className="w-40 bg-transparent px-2 py-1 text-[12px] outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
            </div>
            <button
              type="button"
              title={props.lang === 'zh' ? '切换全桶递归搜索' : 'Toggle recursive search'}
              onClick={() => {
                const next = !recursiveMode
                setRecursiveMode(next)
                if (next && filter.trim()) void runRecursiveSearch(filter)
                if (!next) setSearchResults(null)
              }}
              className={`flex items-center gap-1 border-l px-2 py-1 text-[11px] font-medium transition ${
                recursiveMode ? 'bg-sky-500/20 text-sky-400' : 'opacity-65 hover:opacity-100'
              }`}
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <Globe className={`h-3 w-3 ${searching ? 'animate-spin' : ''}`} />
              {props.lang === 'zh' ? '全桶' : 'All'}
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) void uploadFiles(e.target.files)
              e.target.value = ''
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-1 rounded-md bg-sky-500 px-2.5 py-1 text-[12px] font-medium text-slate-950 hover:bg-sky-400"
          >
            <Upload className="h-3.5 w-3.5" />
            {t(props.lang, 'upload')}
          </button>

          <button
            type="button"
            onClick={() => setNewFolderOpen((v) => !v)}
            title={t(props.lang, 'newFolder')}
            className="flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] hover:border-sky-500/50"
            style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => props.onOpenCopySync(props.selectedKeys)}
            className="flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] hover:border-sky-500/50"
            style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <ArrowRightLeft className="h-3.5 w-3.5" />
            {t(props.lang, 'copySync')}
          </button>

          <button
            type="button"
            onClick={() => void loadList()}
            title={t(props.lang, 'refresh')}
            className="rounded-md border p-1.5 hover:border-sky-500/50"
            style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Inline New Folder Bar */}
      {newFolderOpen && (
        <div
          className="flex items-center gap-2 border-b px-3 py-1.5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
        >
          <input
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleCreateFolder()}
            placeholder="folder-name"
            className="w-56 rounded border px-2 py-1 text-xs outline-none focus:border-sky-500"
            style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)' }}
          />
          <button
            type="button"
            onClick={() => void handleCreateFolder()}
            className="rounded bg-sky-500 px-2.5 py-1 text-xs font-medium text-slate-950"
          >
            Create
          </button>
          <button
            type="button"
            onClick={() => setNewFolderOpen(false)}
            className="text-xs opacity-65 hover:opacity-100"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Batch Action Bar */}
      {props.selectedKeys.length > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[12px]"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--accent-soft)' }}
        >
          <div className="flex items-center gap-2 font-medium text-sky-400">
            <span>{props.selectedKeys.length} selected</span>
            <button
              type="button"
              onClick={() => {
                props.onSelectedKeysChange([])
                setConfirmDelete(false)
              }}
              className="text-[11px] underline opacity-80"
            >
              Clear
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <select
              value={batchClass}
              onChange={(e) => setBatchClass(e.target.value)}
              className="rounded border px-2 py-1 text-[11.5px]"
              style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)' }}
            >
              <option value="STANDARD">STANDARD</option>
              <option value="STANDARD_IA">STANDARD_IA</option>
              <option value="GLACIER_IR">GLACIER_IR</option>
              <option value="DEEP_ARCHIVE">DEEP_ARCHIVE</option>
            </select>
            <button
              type="button"
              onClick={() => void handleBatchStorageClass()}
              className="flex items-center gap-1 rounded border px-2 py-1 text-[11.5px] font-medium hover:border-sky-400"
              style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)' }}
            >
              <Layers className="h-3 w-3" />
              {t(props.lang, 'storageClass')}
            </button>
            <button
              type="button"
              onClick={() => props.onOpenCopySync(props.selectedKeys)}
              className="flex items-center gap-1 rounded border px-2 py-1 text-[11.5px] font-medium hover:border-sky-400"
              style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)' }}
            >
              <ArrowRightLeft className="h-3 w-3" />
              Copy
            </button>
            <button
              type="button"
              onClick={() => {
                if (!confirmDelete) setConfirmDelete(true)
                else void handleDeleteKeys(props.selectedKeys)
              }}
              className={`flex items-center gap-1 rounded border px-2 py-1 text-[11.5px] font-medium ${
                confirmDelete
                  ? 'border-rose-500 bg-rose-500 text-white'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20'
              }`}
            >
              <Trash2 className="h-3 w-3" />
              {confirmDelete
                ? `Confirm Delete (${props.selectedKeys.length})`
                : t(props.lang, 'delete')}
            </button>
          </div>
        </div>
      )}

      {/* Main Split: Virtualized Object Table + Live Inspector Drawer */}
      <div className="flex flex-1 overflow-hidden">
        {/* Table */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div
            className={`grid items-center border-b px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider select-none ${
              inspectedKey ? 'grid-cols-[28px_1fr_82px]' : 'grid-cols-[28px_1fr_92px_115px_100px]'
            }`}
            style={{
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            <div />
            <button
              type="button"
              onClick={() => toggleSort('name')}
              className="flex items-center gap-1 text-left hover:text-sky-400"
            >
              Name {renderSortIcon('name')}
            </button>
            <button
              type="button"
              onClick={() => toggleSort('size')}
              className="flex items-center justify-end gap-1 hover:text-sky-400"
            >
              Size {renderSortIcon('size')}
            </button>
            {!inspectedKey && (
              <button
                type="button"
                onClick={() => toggleSort('class')}
                className="flex items-center justify-center gap-1 hover:text-sky-400"
              >
                Class {renderSortIcon('class')}
              </button>
            )}
            {!inspectedKey && (
              <button
                type="button"
                onClick={() => toggleSort('modified')}
                className="flex items-center justify-end gap-1 hover:text-sky-400"
              >
                Modified {renderSortIcon('modified')}
              </button>
            )}
          </div>

          {error ? (
            <div className="p-4 text-xs text-rose-400">{error}</div>
          ) : (
            <div ref={scrollRef} className="flex-1 overflow-y-auto">
              {rows.length === 0 && !loading ? (
                <div className="flex h-48 flex-col items-center justify-center gap-2 text-xs opacity-60">
                  <Folder className="h-7 w-7 opacity-40" />
                  <div>
                    {searchResults
                      ? 'No matching objects found'
                      : 'Empty prefix — drag & drop files here to upload'}
                  </div>
                </div>
              ) : (
                <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const entry = rows[vRow.index]!
                    const isSelected = selectedSet.has(entry.key)
                    const isInspected = inspectedKey === entry.key
                    return (
                      <div
                        key={entry.key}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: `${vRow.size}px`,
                          transform: `translateY(${vRow.start}px)`,
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: isInspected
                            ? 'var(--accent-soft)'
                            : isSelected
                              ? 'var(--bg-elevated)'
                              : 'transparent',
                        }}
                        className={`grid cursor-pointer items-center border-b px-3 text-[12.5px] transition hover:bg-white/[0.03] ${
                          inspectedKey
                            ? 'grid-cols-[28px_1fr_82px]'
                            : 'grid-cols-[28px_1fr_92px_115px_100px]'
                        }`}
                        onClick={() => {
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
                              className="h-3.5 w-3.5 accent-sky-500"
                            />
                          )}
                        </div>
                        <div className="flex min-w-0 items-center gap-2 pr-2">
                          {fileIcon(entry)}
                          <span className={`truncate ${entry.isFolder ? 'font-medium' : ''}`}>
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
                            {formatTimeAgo(entry.lastModified)}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              {/* Load More Pagination */}
              {page?.truncated && page.nextCursor && !searchResults && (
                <div className="flex justify-center p-3">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                    className="rounded-md border px-4 py-1.5 text-xs font-medium hover:border-sky-500 hover:text-sky-400"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-panel)',
                    }}
                  >
                    {loadingMore ? 'Loading next 1000...' : 'Load More Objects →'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Table Status Bar */}
          <div
            className="flex items-center justify-between gap-2 border-t px-3 py-1 text-[11px]"
            style={{
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
              backgroundColor: 'var(--bg-panel)',
            }}
          >
            <span className="shrink-0 whitespace-nowrap font-mono-num">
              {searchResults
                ? `${searchResults.length} recursive match(es)`
                : page
                  ? `${page.folders.length} folders · ${page.objects.length} objects`
                  : 'Ready'}
            </span>
            <span className="truncate">
              Right-click any file for quick actions · Click Parquet/CSV/JSONL for live SQL &
              Preview
            </span>
          </div>
        </div>

        {/* Live Object Inspector & SQL Drawer */}
        {inspectedKey && (
          <div
            className="flex w-[58%] min-w-[420px] max-w-[780px] shrink-0 flex-col border-l"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
          >
            {/* Inspector Header */}
            <div
              className="flex items-center justify-between gap-2 border-b px-3 py-2"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="min-w-0">
                <div className="truncate font-semibold text-[12.5px]">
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
                    props.onNotify('Copied s3:// URI')
                  }}
                  title="Copy s3:// URI"
                  className="rounded border p-1.5 hover:text-sky-400"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onAskCopilot(
                      `Analyze object "${inspectedKey}" in bucket "${props.bucket}" (connection "${props.conn}") — inspect its schema, data anomalies, or storage efficiency.`,
                    )
                  }
                  title="Ask AI Copilot"
                  className="flex items-center gap-1 rounded border px-2 py-1 text-[11px] text-sky-400 hover:bg-sky-500/10"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <Sparkles className="h-3 w-3" />
                  AI
                </button>
                <a
                  href={`/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: inspectedKey })}`}
                  className="rounded border p-1.5 hover:text-sky-400"
                  style={{ borderColor: 'var(--border-subtle)' }}
                  title={t(props.lang, 'download')}
                >
                  <Download className="h-3.5 w-3.5" />
                </a>
                <button
                  type="button"
                  onClick={() => void handlePresign(inspectedKey)}
                  className="rounded border p-1.5 hover:text-sky-400"
                  style={{ borderColor: 'var(--border-subtle)' }}
                  title={t(props.lang, 'presign')}
                >
                  <Link2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setInspectedKey(null)}
                  className="rounded p-1 opacity-60 hover:opacity-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Presigned URL Banner with TTL picker */}
            {presignedUrl && (
              <div
                className="flex items-center gap-2 border-b bg-emerald-500/10 px-3 py-1.5 text-[11px]"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <select
                  value={presignTtl}
                  onChange={(e) => {
                    const sec = Number(e.target.value)
                    setPresignTtl(sec)
                    void handlePresign(inspectedKey, sec)
                  }}
                  className="rounded bg-black/30 px-1.5 py-0.5 font-mono-num text-[10.5px] text-emerald-300"
                >
                  <option value={900}>15m</option>
                  <option value={3600}>1h</option>
                  <option value={86400}>24h</option>
                  <option value={604800}>7d</option>
                </select>
                <input
                  readOnly
                  value={presignedUrl}
                  className="min-w-0 flex-1 truncate bg-transparent font-mono-num outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(presignedUrl)
                    setCopiedKey(true)
                    setTimeout(() => setCopiedKey(false), 1500)
                  }}
                  className="flex items-center gap-1 rounded bg-emerald-500/20 px-2 py-0.5 text-emerald-300"
                >
                  {copiedKey ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  Copy
                </button>
              </div>
            )}

            {/* Inspector Sub-Tabs */}
            <div
              className="flex items-center gap-1 border-b px-3 py-1.5 text-[11.5px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {[
                { id: 'preview', label: t(props.lang, 'preview'), icon: Eye, show: true },
                {
                  id: 'sql',
                  label: 'SQL Query',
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
                      className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                        active ? 'text-sky-400' : 'opacity-70 hover:opacity-100'
                      }`}
                      style={{ backgroundColor: active ? 'var(--accent-soft)' : 'transparent' }}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {tab.label}
                    </button>
                  )
                })}
            </div>

            {/* Inspector Body */}
            <div className="flex-1 overflow-auto p-3">
              {inspectLoading ? (
                <div className="flex h-36 items-center justify-center gap-2 text-xs opacity-60">
                  <RefreshCw className="h-4 w-4 animate-spin" />
                  Streaming Range preview...
                </div>
              ) : inspectorTab === 'sql' ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {sqlPresets.map((pr) => (
                      <button
                        key={pr.label}
                        type="button"
                        onClick={() => {
                          setSqlText(pr.sql)
                          void runSql(inspectedKey, pr.sql)
                        }}
                        className="rounded-full border px-2.5 py-0.5 text-[11px] hover:border-sky-500 hover:text-sky-400"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-elevated)',
                        }}
                      >
                        ⚡ {pr.label}
                      </button>
                    ))}
                  </div>

                  <div
                    className="overflow-hidden rounded-lg border"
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
                      className="w-full resize-none bg-transparent p-2.5 font-mono-num text-[12px] outline-none"
                    />
                    <div
                      className="flex items-center justify-between border-t px-2.5 py-1.5 text-[11px]"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-panel)',
                      }}
                    >
                      <span className="font-mono-num opacity-60">
                        {sqlResult
                          ? `${sqlResult.rows.length}/${sqlResult.totalMatched} rows · scanned ${sqlResult.scannedRows} · ${sqlResult.elapsedMs}ms`
                          : 'Table alias: data · ⌘↵ to run'}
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
                              className="rounded border px-2 py-0.5 text-[11px] hover:border-sky-400"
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
                              className="rounded border px-2 py-0.5 text-[11px] hover:border-sky-400"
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
                          className="flex items-center gap-1 rounded bg-sky-500 px-2.5 py-0.5 font-semibold text-slate-950 hover:bg-sky-400"
                        >
                          <Play className="h-3 w-3" />
                          {sqlRunning ? 'Running...' : 'Run SQL'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {sqlError && (
                    <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                      {sqlError}
                    </div>
                  )}

                  {sqlResult && (
                    <div
                      className="overflow-auto rounded-lg border"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <table className="w-full border-collapse text-left font-mono-num text-[11px]">
                        <thead>
                          <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                            {sqlResult.columns.map((c) => (
                              <th
                                key={c}
                                className="whitespace-nowrap border-b px-2.5 py-1.5 font-semibold"
                                style={{ borderColor: 'var(--border-subtle)' }}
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
                              className="border-b hover:bg-white/[0.02]"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              {sqlResult.columns.map((c) => (
                                <td
                                  key={c}
                                  className="max-w-[200px] truncate whitespace-nowrap px-2.5 py-1"
                                >
                                  {r[c] === null || r[c] === undefined ? 'null' : String(r[c])}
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
                        <span className="rounded bg-violet-500/15 px-2 py-0.5 font-semibold text-violet-300">
                          PARQUET
                        </span>
                        <span
                          className="rounded px-2 py-0.5"
                          style={{ backgroundColor: 'var(--bg-elevated)' }}
                        >
                          {preview.rowCount.toLocaleString()} rows · {preview.schema.length} cols
                        </span>
                        <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-300">
                          Range fetched {formatBytes(preview.rangeBytesFetched)} /{' '}
                          {formatBytes(preview.size)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            exportRowsFile(
                              inspectedKey.split('/').pop() || 'parquet',
                              preview.columns,
                              preview.rows,
                              'csv',
                            )
                          }
                          className="rounded border px-2 py-0.5 text-[11px] hover:border-sky-400"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          Export CSV
                        </button>
                        <div
                          className="flex rounded-md border p-0.5 text-[11px]"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          <button
                            type="button"
                            onClick={() => setParquetSubTab('data')}
                            className={`rounded px-2 py-0.5 ${parquetSubTab === 'data' ? 'bg-sky-500/20 text-sky-300' : ''}`}
                          >
                            Data ({preview.rows.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setParquetSubTab('schema')}
                            className={`rounded px-2 py-0.5 ${parquetSubTab === 'schema' ? 'bg-sky-500/20 text-sky-300' : ''}`}
                          >
                            Schema ({preview.schema.length})
                          </button>
                        </div>
                      </div>
                    </div>

                    {parquetSubTab === 'schema' ? (
                      <table className="w-full border-collapse text-left font-mono-num text-[11.5px]">
                        <thead>
                          <tr
                            className="border-b"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            <th className="py-1.5 pr-3">Column</th>
                            <th className="py-1.5 pr-3">Physical Type</th>
                            <th className="py-1.5">Logical / Repetition</th>
                          </tr>
                        </thead>
                        <tbody>
                          {preview.schema.map((col) => (
                            <tr
                              key={col.name}
                              className="border-b"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              <td className="py-1.5 pr-3 font-semibold text-sky-300">{col.name}</td>
                              <td className="py-1.5 pr-3 text-violet-300">{col.type}</td>
                              <td className="py-1.5 opacity-70">
                                {col.convertedType || col.repetition || '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <div
                        className="overflow-auto rounded-lg border"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <table className="w-full border-collapse text-left font-mono-num text-[11px]">
                          <thead>
                            <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                              {preview.columns.map((c) => (
                                <th
                                  key={c}
                                  className="whitespace-nowrap border-b px-2.5 py-1.5 font-semibold"
                                  style={{ borderColor: 'var(--border-subtle)' }}
                                >
                                  {c}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {preview.rows.map((row, idx) => (
                              <tr
                                key={idx}
                                className="border-b hover:bg-white/[0.02]"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                {preview.columns.map((c) => (
                                  <td
                                    key={c}
                                    className="max-w-[200px] truncate whitespace-nowrap px-2.5 py-1"
                                  >
                                    {row[c] === null || row[c] === undefined
                                      ? 'null'
                                      : typeof row[c] === 'object'
                                        ? JSON.stringify(row[c])
                                        : String(row[c])}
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
                  <div className="space-y-2">
                    <div
                      className="flex items-center justify-between font-mono-num text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span>
                        {preview.format.toUpperCase()} · {preview.rows.length} rows previewed ·{' '}
                        {preview.columns.length} columns
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          exportRowsFile(
                            inspectedKey.split('/').pop() || 'table',
                            preview.columns,
                            preview.rows,
                            'csv',
                          )
                        }
                        className="rounded border px-2 py-0.5 hover:border-sky-400"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        Export CSV
                      </button>
                    </div>
                    <div
                      className="overflow-auto rounded-lg border"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <table className="w-full border-collapse text-left font-mono-num text-[11px]">
                        <thead>
                          <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                            {preview.columns.map((c) => (
                              <th
                                key={c}
                                className="whitespace-nowrap border-b px-2.5 py-1.5"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                {c}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {preview.rows.map((r, i) => (
                            <tr
                              key={i}
                              className="border-b"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              {preview.columns.map((c) => (
                                <td
                                  key={c}
                                  className="max-w-[220px] truncate whitespace-nowrap px-2.5 py-1"
                                >
                                  {String(r[c] ?? '')}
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
                      className="flex max-h-[380px] w-full items-center justify-center overflow-hidden rounded-lg border p-4"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <img
                        src={preview.dataUrl}
                        alt={preview.key}
                        className="max-h-[340px] max-w-full object-contain"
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
                  <div className="space-y-2">
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(preview.text)
                          props.onNotify('Copied content')
                        }}
                        className="flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] hover:border-sky-400"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <Copy className="h-3 w-3" /> Copy
                      </button>
                    </div>
                    <pre
                      className="overflow-auto rounded-lg border p-3 font-mono-num text-[11.5px] leading-relaxed"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        borderColor: 'var(--border-subtle)',
                      }}
                    >
                      {preview.text}
                    </pre>
                  </div>
                ) : (
                  <pre
                    className="overflow-auto rounded-lg border p-3 font-mono-num text-[11px]"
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
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      ['Size', formatBytes(stat.size)],
                      ['Storage Class', stat.storageClass || 'STANDARD'],
                      ['Content-Type', stat.contentType || '—'],
                      ['ETag', stat.etag || '—'],
                      ['Last Modified', stat.lastModified || '—'],
                      ['Version ID', stat.versionId || '—'],
                    ].map(([k, v]) => (
                      <div
                        key={k}
                        className="rounded-md border p-2"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {k}
                        </div>
                        <div className="truncate font-mono-num text-[11.5px] font-medium">{v}</div>
                      </div>
                    ))}
                  </div>

                  <div>
                    <div className="mb-1.5 font-semibold">Object Tags</div>
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {Object.entries(stat.tags).length === 0 ? (
                        <span className="text-xs opacity-50">No tags</span>
                      ) : (
                        Object.entries(stat.tags).map(([k, v]) => (
                          <span
                            key={k}
                            className="rounded-full border px-2 py-0.5 font-mono-num text-[11px]"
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
                        className="w-28 rounded border px-2 py-1 text-xs"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      />
                      <input
                        value={tagDraftVal}
                        onChange={(e) => setTagDraftVal(e.target.value)}
                        placeholder="value"
                        className="flex-1 rounded border px-2 py-1 text-xs"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => void handleAddTag()}
                        className="rounded bg-sky-500 px-2.5 py-1 text-xs font-medium text-slate-950"
                      >
                        Add Tag
                      </button>
                    </div>
                  </div>
                </div>
              ) : inspectorTab === 'versions' ? (
                <div className="space-y-2">
                  {versions.length === 0 ? (
                    <div className="text-xs opacity-60">
                      No version history available for this object.
                    </div>
                  ) : (
                    versions.map((v) => (
                      <div
                        key={v.versionId}
                        className="flex items-center justify-between rounded-lg border p-2.5 text-[12px]"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        <div>
                          <div className="flex items-center gap-1.5 font-mono-num">
                            <span className="font-semibold">{v.versionId}</span>
                            {v.isLatest && (
                              <span className="rounded bg-sky-500/15 px-1.5 py-0.2 text-[10px] text-sky-400">
                                LATEST
                              </span>
                            )}
                            {v.isDeleteMarker && (
                              <span className="rounded bg-rose-500/15 px-1.5 py-0.2 text-[10px] text-rose-400">
                                DELETE MARKER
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
                            className="flex items-center gap-1 rounded bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-400 hover:bg-emerald-500/25"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Undelete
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

      {/* Native Right-Click Context Menu */}
      {ctxMenu && (
        <div
          style={{
            top: Math.min(ctxMenu.y, window.innerHeight - 240),
            left: Math.min(ctxMenu.x, window.innerWidth - 210),
            backgroundColor: 'var(--bg-panel)',
            borderColor: 'var(--border-strong)',
          }}
          className="fixed z-50 w-48 overflow-hidden rounded-xl border py-1 text-xs shadow-2xl"
        >
          <button
            type="button"
            onClick={() => void loadInspector(ctxMenu.entry.key, 'preview')}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-sky-500/15"
          >
            <Eye className="h-3.5 w-3.5 text-sky-400" /> Preview Object
          </button>
          {isQueryableKey(ctxMenu.entry.key) && (
            <button
              type="button"
              onClick={() => void loadInspector(ctxMenu.entry.key, 'sql')}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-sky-500/15"
            >
              <Database className="h-3.5 w-3.5 text-violet-400" /> Query with SQL
            </button>
          )}
          <a
            href={`/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: ctxMenu.entry.key })}`}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-sky-500/15"
          >
            <Download className="h-3.5 w-3.5" /> Download
          </a>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(`s3://${props.bucket}/${ctxMenu.entry.key}`)
              props.onNotify('Copied s3:// URI')
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-sky-500/15"
          >
            <Copy className="h-3.5 w-3.5" /> Copy URI
          </button>
          <button
            type="button"
            onClick={() => {
              void loadInspector(ctxMenu.entry.key, 'preview')
              void handlePresign(ctxMenu.entry.key)
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-sky-500/15"
          >
            <Link2 className="h-3.5 w-3.5 text-emerald-400" /> Share Link
          </button>
          <button
            type="button"
            onClick={() => props.onOpenCopySync([ctxMenu.entry.key])}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-sky-500/15"
          >
            <ArrowRightLeft className="h-3.5 w-3.5" /> Copy / Sync to...
          </button>
          <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
          <button
            type="button"
            onClick={() => void handleDeleteKeys([ctxMenu.entry.key])}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-rose-400 hover:bg-rose-500/15"
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete Object
          </button>
        </div>
      )}
    </div>
  )
}
