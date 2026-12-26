import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowRightLeft,
  Check,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderPlus,
  History,
  Layers,
  Link2,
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
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [batchClass, setBatchClass] = useState('STANDARD_IA')

  // Inspector Drawer state
  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<'preview' | 'meta' | 'versions'>('preview')
  const [parquetSubTab, setParquetSubTab] = useState<'data' | 'schema'>('data')
  const [preview, setPreview] = useState<ObjectPreviewResult | null>(null)
  const [stat, setStat] = useState<ObjectStat | null>(null)
  const [versions, setVersions] = useState<ObjectVersion[]>([])
  const [inspectLoading, setInspectLoading] = useState(false)
  const [presignedUrl, setPresignedUrl] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState(false)
  const [tagDraftKey, setTagDraftKey] = useState('')
  const [tagDraftVal, setTagDraftVal] = useState('')

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const loadList = useCallback(async () => {
    if (!props.bucket) return
    setLoading(true)
    setError('')
    setConfirmDelete(false)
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

  useEffect(() => {
    void loadList()
    setInspectedKey(null)
    props.onSelectedKeysChange([])
  }, [loadList])

  const loadInspector = useCallback(
    async (key: string) => {
      setInspectedKey(key)
      setInspectLoading(true)
      setPresignedUrl(null)
      setPreview(null)
      setStat(null)
      setVersions([])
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
      } catch (err) {
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      } finally {
        setInspectLoading(false)
      }
    },
    [props.conn, props.bucket, props.onNotify],
  )

  const rows = useMemo<ObjectEntry[]>(() => {
    if (!page) return []
    const all = [...page.folders, ...page.objects]
    const q = filter.trim().toLowerCase()
    return q ? all.filter((it) => it.name.toLowerCase().includes(q)) : all
  }, [page, filter])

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

  const handleDeleteSelected = async () => {
    if (props.selectedKeys.length === 0) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    try {
      const res = await apiJson<{ deleted: number }>('/api/objects/delete', {
        method: 'POST',
        body: JSON.stringify({
          conn: props.conn,
          bucket: props.bucket,
          items: props.selectedKeys.map((key) => ({ key })),
        }),
      })
      props.onNotify(`Deleted ${res.deleted} object(s)`)
      props.onSelectedKeysChange([])
      setConfirmDelete(false)
      if (inspectedKey && props.selectedKeys.includes(inspectedKey)) setInspectedKey(null)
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

  const handlePresign = async (key: string, sec = 3600) => {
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
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t(props.lang, 'searchPlaceholder')}
              className="w-44 rounded-md border py-1 pr-2 pl-7 text-[12px] outline-none focus:border-sky-500"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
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
            className="flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] hover:border-sky-500/50"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => props.onOpenCopySync(props.selectedKeys)}
            className="flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] hover:border-sky-500/50"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <ArrowRightLeft className="h-3.5 w-3.5" />
            {t(props.lang, 'copySync')}
          </button>

          <button
            type="button"
            onClick={() => void loadList()}
            className="rounded-md border p-1.5 hover:border-sky-500/50"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
            }}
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
              onClick={() => void handleDeleteSelected()}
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
            className={`grid items-center border-b px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider ${
              inspectedKey ? 'grid-cols-[28px_1fr_82px]' : 'grid-cols-[28px_1fr_92px_115px_100px]'
            }`}
            style={{
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            <div />
            <div>Name</div>
            <div className="text-right">Size</div>
            {!inspectedKey && <div className="text-center">Class</div>}
            {!inspectedKey && <div className="text-right">Modified</div>}
          </div>

          {error ? (
            <div className="p-4 text-xs text-rose-400">{error}</div>
          ) : (
            <div ref={scrollRef} className="flex-1 overflow-y-auto">
              {rows.length === 0 && !loading ? (
                <div className="flex h-48 flex-col items-center justify-center gap-2 text-xs opacity-60">
                  <Folder className="h-7 w-7 opacity-40" />
                  <div>Empty prefix — drag & drop files here to upload</div>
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
              {page ? `${page.folders.length} folders · ${page.objects.length} objects` : 'Ready'}
              {page?.truncated ? ' (1000+)' : ''}
            </span>
            <span className="truncate">
              Click any Parquet / CSV / JSONL / Image to inspect live without downloading
            </span>
          </div>
        </div>

        {/* Live Object Inspector & Preview Drawer */}
        {inspectedKey && (
          <div
            className="flex w-[58%] min-w-[400px] max-w-[740px] shrink-0 flex-col border-l"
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
                  onClick={() =>
                    props.onAskCopilot(
                      `Analyze object "${inspectedKey}" in bucket "${props.bucket}" (connection "${props.conn}") — inspect its schema, storage efficiency, or anomalies.`,
                    )
                  }
                  title="Ask AI Copilot about this object"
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

            {/* Presigned URL Banner */}
            {presignedUrl && (
              <div
                className="flex items-center gap-2 border-b bg-emerald-500/10 px-3 py-1.5 text-[11px]"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <span className="shrink-0 font-semibold text-emerald-400">1h Share URL:</span>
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
                { id: 'preview', label: t(props.lang, 'preview'), icon: Eye },
                { id: 'meta', label: t(props.lang, 'metadata'), icon: Tag },
                {
                  id: 'versions',
                  label: `${t(props.lang, 'versions')} (${versions.length})`,
                  icon: History,
                },
              ].map((tab) => {
                const Icon = tab.icon
                const active = inspectorTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setInspectorTab(tab.id as any)}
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
                      className="font-mono-num text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {preview.format.toUpperCase()} · {preview.rows.length} rows previewed ·{' '}
                      {preview.columns.length} columns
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
                  <pre
                    className="overflow-auto rounded-lg border p-3 font-mono-num text-[11.5px] leading-relaxed"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    {preview.text}
                  </pre>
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
    </div>
  )
}
