import {
  Copy,
  Download,
  Link2,
  Maximize2,
  Minimize2,
  Pencil,
  Play,
  RotateCcw,
  Save,
  Search,
  X,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiError,
  apiJson,
  assistObjectSql,
  copyToClipboard,
  messageOf,
  qs,
  queryObjectSql,
  type SqlQueryResponse,
  serverText,
} from '../api'
import { useChanges } from '../changes'
import { guard, useDirty } from '../dirty'
import { classLabel, formatBytes, formatDateTime, type Lang, t } from '../i18n'
import { isComposing, mod, uriSchemeOf } from '../platform'
import type { ObjectPreviewResult, ObjectStat, ObjectVersion } from '../types'

type SqlResult = SqlQueryResponse

export function isQueryableKey(key: string): boolean {
  return /\.(parquet|csv|tsv|jsonl|ndjson)(\.gz)?$/i.test(key)
}

function rawCellString(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'object') return JSON.stringify(val)
  return String(val)
}

function csvEscapeCell(raw: string): string {
  return /[",\r\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw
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
          columns.map((c) => csvEscapeCell(c)).join(','),
          ...rows.map((r) => columns.map((c) => csvEscapeCell(rawCellString(r[c]))).join(',')),
        ].join('\n')
  const blob = new Blob([content], {
    type: fmt === 'json' ? 'application/json' : 'text/csv;charset=utf-8',
  })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${filename}.${fmt}`
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

function renderCellValue(col: string, val: unknown) {
  if (val === null || val === undefined) {
    return <span className="italic opacity-55">null</span>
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
    return <span className="text-[var(--accent-text)]">{val ? 'true' : 'false'}</span>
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
          ? 'text-[var(--accent-text)] font-medium'
          : 'text-emerald-700 dark:text-emerald-300'
      } else if (tok === 'true' || tok === 'false') {
        cls = 'text-[var(--accent-text)]'
      } else if (tok === 'null') {
        cls = 'opacity-55 italic'
      }
      out.push({ text: tok, cls })
      last = idx + tok.length
    }
    if (last < props.text.length) out.push({ text: props.text.slice(last) })
    return out
  }, [props.text])

  return (
    <pre
      className="overflow-auto rounded-lg p-3 font-code leading-[18px]"
      style={{ backgroundColor: 'var(--bg-field)' }}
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

const VERSIONS_CUT = {
  zh: '版本太多，只显示了最近的一部分。',
  en: 'There are too many versions. Only the newest are shown.',
}

const READ_ONLY: Record<string, { zh: string; en: string }> = {
  truncated: { zh: '只读：文件太大，只载入了一部分', en: 'Read-only: only part of it is loaded' },
  too_large: { zh: '只读：文件太大，不能在这里编辑', en: 'Read-only: too large to edit here' },
  gzip: { zh: '只读：gzip 压缩文件', en: 'Read-only: gzip' },
  not_utf8: { zh: '只读：不是 UTF-8 文本', en: 'Read-only: not UTF-8 text' },
  mixed_eol: { zh: '只读：换行符不统一，保存会改动原文', en: 'Read-only: mixed line endings' },
}

/** What the preview leaves out, so that part of a file is never taken for all of it. */
function PreviewNotes(props: { lang: Lang; preview: ObjectPreviewResult }) {
  const { preview: p } = props
  const zh = props.lang === 'zh'
  const notes = p.warnings.map(serverText)
  if (p.kind === 'table' || p.kind === 'parquet') {
    if (p.truncated && p.rows.length > 0) {
      notes.push(
        zh
          ? `只载入了前 ${p.rows.length} 行。筛选和导出也只针对这些行。`
          : `Only the first ${p.rows.length} rows are loaded. Filter and export cover only these.`,
      )
    }
    if (p.kind === 'table' && p.badRows > 0) {
      notes.push(
        p.format === 'jsonl'
          ? zh
            ? `有 ${p.badRows} 行无法解析，没有显示。`
            : `${p.badRows} rows could not be parsed and are not shown.`
          : zh
            ? `有 ${p.badRows} 行的列数和表头不同。`
            : `${p.badRows} rows do not have the same number of columns as the header.`,
      )
    }
    if (p.kind === 'parquet' && p.schemaOnly) {
      notes.push(
        zh ? '数据行太大，没有载入，只显示结构。' : 'The rows are too large to load. Schema only.',
      )
    }
  } else if (p.kind === 'image' && p.truncated) {
    notes.push(zh ? '图片太大，没有完整载入。' : 'The image is too large to load in full.')
  }
  if (notes.length === 0) return null
  return (
    <div
      data-testid="preview-notes"
      className="mb-3 space-y-0.5 text-amber-800 dark:text-amber-300"
    >
      {notes.map((n) => (
        <div key={n} className="break-words">
          {n}
        </div>
      ))}
    </div>
  )
}

/** What the server says about an object that has to be restored first. */
const ARCHIVED =
  'This object is archived, so its content cannot be read. Restore it in the console of your cloud first, which can take hours and cost money.'
const isArchived = (err: unknown) => err instanceof ApiError && err.code === 'archived'

export function ObjectInspector(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  objectKey: string
  initialTab?: 'preview' | 'sql' | 'meta' | 'versions'
  initialSql?: { key: string; sql: string; nonce: number } | null
  presignRequest?: { key: string; nonce: number } | null
  expanded: boolean
  /** A model can write SQL from words. */
  canAsk: boolean
  onToggleExpanded: () => void
  onClose: () => void
  onDownload: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
  /** Goes up when a change may have touched this object. */
  refreshNonce?: number
}) {
  const [inspectorTab, setInspectorTab] = useState<'preview' | 'sql' | 'meta' | 'versions'>(
    props.initialTab || 'preview',
  )
  const [parquetSubTab, setParquetSubTab] = useState<'data' | 'schema'>('data')
  const [previewFilter, setPreviewFilter] = useState('')
  const [preview, setPreview] = useState<ObjectPreviewResult | null>(null)
  const [stat, setStat] = useState<ObjectStat | null>(null)
  const [versions, setVersions] = useState<ObjectVersion[]>([])
  /** Why the version list is missing or not complete. */
  const [versionsNote, setVersionsNote] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  /** Only the content failed, e.g. an archived object. The rest of the inspector still works. */
  const [previewError, setPreviewError] = useState('')
  const [archived, setArchived] = useState(false)

  const [presignedUrl, setPresignedUrl] = useState<string | null>(null)
  const [presignTtl, setPresignTtl] = useState(3600)
  const [copiedUrl, setCopiedUrl] = useState(false)

  const [editing, setEditing] = useState(false)
  const editingRef = useRef(editing)
  editingRef.current = editing
  const [editDraft, setEditDraft] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  const [editStart, setEditStart] = useState('')
  useDirty('object-edit', editing && editDraft !== editStart, () => setEditing(false))
  const changes = useChanges()

  const [tagDraftKey, setTagDraftKey] = useState('')
  const [tagDraftVal, setTagDraftVal] = useState('')
  const [tagSaving, setTagSaving] = useState(false)
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null)

  const [sqlText, setSqlText] = useState('SELECT * FROM data LIMIT 50')
  const [sqlResult, setSqlResult] = useState<SqlResult | null>(null)
  const [sqlRunning, setSqlRunning] = useState(false)
  const [sqlError, setSqlError] = useState('')
  const [sqlAssistInput, setSqlAssistInput] = useState('')
  const [sqlAssisting, setSqlAssisting] = useState(false)

  const sqlTextRef = useRef(sqlText)
  sqlTextRef.current = sqlText
  const presignTtlRef = useRef(presignTtl)
  presignTtlRef.current = presignTtl
  const handledPresignNonceRef = useRef<number>(0)
  const handledInitialSqlNonceRef = useRef<number>(0)
  const loadSeqRef = useRef(0)
  const sqlSeqRef = useRef(0)
  const sqlAssistSeqRef = useRef(0)
  const presignSeqRef = useRef(0)
  const loadedIdentityRef = useRef('')
  const activeObjRef = useRef({ conn: props.conn, bucket: props.bucket, key: props.objectKey })
  activeObjRef.current = { conn: props.conn, bucket: props.bucket, key: props.objectKey }
  const langRef = useRef(props.lang)
  langRef.current = props.lang
  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify

  const zh = props.lang === 'zh'
  const uriScheme = uriSchemeOf(props.provider)
  const fileName = props.objectKey.split('/').pop() || props.objectKey
  const copySafe = useCallback(
    async (text: string, okMsg?: string) => {
      const ok = await copyToClipboard(text)
      if (ok) {
        if (okMsg) onNotifyRef.current(okMsg)
      } else {
        onNotifyRef.current(zh ? '剪贴板写入失败，请手动复制' : 'Clipboard copy failed', 'err')
      }
      return ok
    },
    [zh],
  )

  const runSql = useCallback(
    async (key: string, sqlOverride?: string) => {
      const q = (sqlOverride ?? sqlTextRef.current).trim()
      if (!q) return
      const seq = ++sqlSeqRef.current
      setSqlRunning(true)
      setSqlError('')
      setSqlResult(null)
      try {
        const res = await queryObjectSql({
          conn: props.conn,
          bucket: props.bucket,
          key,
          sql: q,
        })
        if (seq !== sqlSeqRef.current) return
        setSqlResult(res)
      } catch (err) {
        if (seq !== sqlSeqRef.current) return
        setSqlError(messageOf(err))
      } finally {
        if (seq === sqlSeqRef.current) setSqlRunning(false)
      }
    },
    [props.conn, props.bucket],
  )

  const handleSqlAssist = useCallback(
    async (instructionOverride?: string, errToFix?: string) => {
      const inst = (instructionOverride ?? sqlAssistInput).trim()
      if ((!inst && !errToFix) || sqlAssisting) return
      const targetConn = props.conn
      const targetBucket = props.bucket
      const targetKey = props.objectKey
      const seq = ++sqlAssistSeqRef.current
      setSqlAssisting(true)
      try {
        const cols =
          preview && (preview.kind === 'parquet' || preview.kind === 'table')
            ? preview.columns
            : sqlResult?.columns || []
        const res = await assistObjectSql({
          instruction: inst || (zh ? '修复当前 SQL 报错' : 'Fix the current SQL error'),
          currentSql: sqlTextRef.current,
          lastError: errToFix,
          columns: cols,
        })
        if (
          seq !== sqlAssistSeqRef.current ||
          activeObjRef.current.conn !== targetConn ||
          activeObjRef.current.bucket !== targetBucket ||
          activeObjRef.current.key !== targetKey
        ) {
          return
        }
        if (res.sql) {
          setSqlText(res.sql)
          sqlTextRef.current = res.sql
          if (!errToFix) setSqlAssistInput('')
          void runSql(targetKey, res.sql)
        }
      } catch (err) {
        if (seq !== sqlAssistSeqRef.current) return
        onNotifyRef.current(messageOf(err), 'err')
      } finally {
        if (seq === sqlAssistSeqRef.current) setSqlAssisting(false)
      }
    },
    [
      props.conn,
      props.bucket,
      props.objectKey,
      preview,
      sqlResult,
      sqlAssistInput,
      sqlAssisting,
      runSql,
      zh,
    ],
  )

  const initialSqlRef = useRef(props.initialSql)
  initialSqlRef.current = props.initialSql

  const fetchStat = useCallback(
    (key: string) =>
      apiJson<{
        stat: ObjectStat
        versions: ObjectVersion[]
        versionsTruncated?: boolean
        versionsUnreadable?: string
      }>(`/api/objects/stat${qs({ conn: props.conn, bucket: props.bucket, key })}`),
    [props.conn, props.bucket],
  )
  const fetchPreview = useCallback(
    (key: string) =>
      apiJson<ObjectPreviewResult>(
        `/api/objects/preview${qs({ conn: props.conn, bucket: props.bucket, key, maxRows: 100 })}`,
      ),
    [props.conn, props.bucket],
  )
  const showStat = useCallback((res: Awaited<ReturnType<typeof fetchStat>>) => {
    setStat(res.stat)
    setVersions(res.versions)
    setVersionsNote(
      res.versionsUnreadable
        ? serverText(res.versionsUnreadable)
        : res.versionsTruncated
          ? VERSIONS_CUT[langRef.current]
          : '',
    )
  }, [])

  const loadObject = useCallback(
    async (key: string, tab: 'preview' | 'sql' | 'meta' | 'versions' = 'preview') => {
      const seq = ++loadSeqRef.current
      loadedIdentityRef.current = `${props.conn}\0${props.bucket}\0${key}`
      presignSeqRef.current++
      sqlSeqRef.current++
      sqlAssistSeqRef.current++
      setSqlRunning(false)
      setSqlAssisting(false)
      setInspectorTab(tab)
      setParquetSubTab('data')
      setPreviewFilter('')
      setPreview(null)
      setStat(null)
      setVersions([])
      setVersionsNote('')
      setLoadError('')
      setPreviewError('')
      setArchived(false)
      setEditing(false)
      setEditDraft('')
      setTagDraftKey('')
      setTagDraftVal('')
      setRestoringVersionId(null)
      setPresignedUrl(null)
      setCopiedUrl(false)
      setSqlResult(null)
      setSqlError('')
      const incomingSql =
        initialSqlRef.current &&
        initialSqlRef.current.key === key &&
        initialSqlRef.current.nonce !== handledInitialSqlNonceRef.current
          ? initialSqlRef.current
          : null
      if (incomingSql) handledInitialSqlNonceRef.current = incomingSql.nonce
      const defaultSql = incomingSql?.sql || 'SELECT * FROM data LIMIT 50'
      setSqlText(defaultSql)
      sqlTextRef.current = defaultSql
      setLoading(true)
      // The content is shown as soon as it is there, not after the slower list of versions.
      const content = fetchPreview(key).then(
        (next) => {
          if (seq !== loadSeqRef.current) return
          setPreview(next)
          setLoading(false)
          if (tab === 'sql' && ['parquet', 'table'].includes(next.kind))
            void runSql(key, defaultSql)
        },
        (err) => {
          if (seq !== loadSeqRef.current) return
          setPreviewError(messageOf(err))
          setArchived(isArchived(err))
        },
      )
      await fetchStat(key).then(
        (res) => {
          if (seq === loadSeqRef.current) showStat(res)
        },
        (err) => {
          if (seq === loadSeqRef.current) setLoadError(messageOf(err))
        },
      )
      await content
      if (seq === loadSeqRef.current) setLoading(false)
    },
    [props.conn, props.bucket, runSql, fetchStat, fetchPreview, showStat],
  )

  const initialTabRef = useRef(props.initialTab || 'preview')
  initialTabRef.current = props.initialTab || 'preview'

  const tabSwitchCtxRef = useRef({
    conn: props.conn,
    bucket: props.bucket,
    objectKey: props.objectKey,
    sqlResult,
    sqlRunning,
    runSql,
  })
  tabSwitchCtxRef.current = {
    conn: props.conn,
    bucket: props.bucket,
    objectKey: props.objectKey,
    sqlResult,
    sqlRunning,
    runSql,
  }

  useEffect(() => {
    void loadObject(props.objectKey, initialTabRef.current)
  }, [props.objectKey, loadObject])

  useEffect(() => {
    const ctx = tabSwitchCtxRef.current
    const identity = `${ctx.conn}\0${ctx.bucket}\0${ctx.objectKey}`
    if (loadedIdentityRef.current === identity && props.initialTab) {
      setInspectorTab(props.initialTab)
      if (props.initialTab === 'sql' && !ctx.sqlResult && !ctx.sqlRunning) {
        void ctx.runSql(ctx.objectKey)
      }
    }
  }, [props.initialTab])

  useEffect(() => {
    const req = props.initialSql
    if (!req || req.key !== props.objectKey || req.nonce === handledInitialSqlNonceRef.current) {
      return
    }
    const ctx = tabSwitchCtxRef.current
    const identity = `${ctx.conn}\0${ctx.bucket}\0${ctx.objectKey}`
    if (loadedIdentityRef.current !== identity) return
    handledInitialSqlNonceRef.current = req.nonce
    setInspectorTab('sql')
    setSqlText(req.sql)
    sqlTextRef.current = req.sql
    void ctx.runSql(ctx.objectKey, req.sql)
  }, [props.initialSql, props.objectKey])

  const handlePresign = useCallback(
    async (ttl?: number) => {
      const expiresInSec = ttl ?? presignTtlRef.current
      const seq = ++presignSeqRef.current
      const done = await changes.run(
        {
          conn: props.conn,
          bucket: props.bucket,
          intent: { type: 'share', key: props.objectKey, expiresInSec },
        },
        { quiet: true },
      )
      const url = done?.receipt?.shareUrl
      if (seq !== presignSeqRef.current || !url) return
      setPresignedUrl(url)
      setPresignTtl(expiresInSec)
      const copied = await copyToClipboard(url)
      onNotifyRef.current(
        copied
          ? zh
            ? '已生成并复制临时分享链接'
            : 'Generated and copied presigned share URL'
          : zh
            ? '已生成临时分享链接（请手动复制）'
            : 'Generated presigned share URL',
      )
    },
    [props.conn, props.bucket, props.objectKey, zh, changes],
  )

  useEffect(() => {
    const req = props.presignRequest
    if (req && req.key === props.objectKey && req.nonce !== handledPresignNonceRef.current) {
      handledPresignNonceRef.current = req.nonce
      void handlePresign()
    }
  }, [props.presignRequest, props.objectKey, handlePresign])

  /** After a change elsewhere, e.g. Undo. Leaves the tab, the SQL and an open editor as they are. */
  const refresh = async () => {
    const key = props.objectKey
    const seq = loadSeqRef.current
    if (loading) return
    try {
      const res = await fetchStat(key)
      if (seq !== loadSeqRef.current) return
      const changed = res.stat.etag !== stat?.etag
      showStat(res)
      setLoadError('')
      // Restoring an archived object does not change its content.
      if ((!changed && !archived) || editingRef.current) return
      const next = await fetchPreview(key).catch((err) => {
        if (!isArchived(err)) throw err
        return null
      })
      if (seq !== loadSeqRef.current || editingRef.current) return
      setArchived(!next)
      setPreview(next)
      setPreviewError(next ? '' : serverText(ARCHIVED))
    } catch (err) {
      // An unsaved edit is worth more than this message; saving will report the problem.
      if (seq === loadSeqRef.current && !editingRef.current) setLoadError(messageOf(err))
    }
  }
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const lastNonceRef = useRef(props.refreshNonce)
  useEffect(() => {
    if (lastNonceRef.current === props.refreshNonce) return
    lastNonceRef.current = props.refreshNonce
    void refreshRef.current()
  }, [props.refreshNonce])

  const isOpen = (target: { conn: string; bucket: string; key: string }) =>
    activeObjRef.current.conn === target.conn &&
    activeObjRef.current.bucket === target.bucket &&
    activeObjRef.current.key === target.key

  const handleSaveInlineEdit = async () => {
    if (editSaving || !preview || (preview.kind !== 'json' && preview.kind !== 'text')) return
    if (!preview.editable) return
    const target = { ...activeObjRef.current }
    if (preview.kind === 'json' || target.key.toLowerCase().endsWith('.json')) {
      try {
        JSON.parse(editDraft)
      } catch (err) {
        onNotifyRef.current(`${zh ? 'JSON 格式错误' : 'Invalid JSON'}: ${messageOf(err)}`, 'err')
        return
      }
    }
    // Text boxes only know "\n", so put back what the file had.
    const lines = preview.eol === 'crlf' ? editDraft.replace(/\n/g, '\r\n') : editDraft
    setEditSaving(true)
    try {
      const [done] = await changes.upload([
        {
          ...target,
          body: new Blob([preview.hasBom ? '\uFEFF' : '', lines]),
          contentType: stat?.contentType,
          baseEtag: preview.etag,
        },
      ])
      if (done?.status !== 'applied') return
      onNotifyRef.current(zh ? `已保存 ${fileName}` : `Saved ${fileName}`)
      if (isOpen(target)) {
        setEditing(false)
        await loadObject(target.key, 'preview')
      }
    } finally {
      setEditSaving(false)
    }
  }

  const handleAddTag = async () => {
    if (!stat || !tagDraftKey.trim() || tagSaving || stat.tagsUnreadable) return
    const target = { ...activeObjRef.current }
    const tags = { ...stat.tags, [tagDraftKey.trim()]: tagDraftVal.trim() }
    setTagSaving(true)
    try {
      const done = await changes.run({
        conn: target.conn,
        bucket: target.bucket,
        intent: { type: 'tags', key: target.key, tags, baseTags: stat.tags },
      })
      if (done?.status !== 'applied' || !isOpen(target)) return
      setStat((cur) => (cur ? { ...cur, tags } : cur))
      setTagDraftKey('')
      setTagDraftVal('')
    } finally {
      setTagSaving(false)
    }
  }

  const handleRestoreDeleteMarker = (v: ObjectVersion) => {
    if (restoringVersionId) return
    guard(
      async () => {
        const target = { ...activeObjRef.current }
        setRestoringVersionId(v.versionId)
        try {
          const done = await changes.run({
            conn: target.conn,
            bucket: target.bucket,
            intent: { type: 'undelete', keys: [v.key] },
          })
          if (done?.status === 'applied' && isOpen(target)) void loadObject(target.key, 'versions')
        } finally {
          if (isOpen(target)) setRestoringVersionId(null)
        }
      },
      undefined,
      'object-edit',
    )
  }

  const stopEditing = () => {
    guard(
      () => {
        setEditing(false)
        setEditDraft('')
      },
      undefined,
      'object-edit',
    )
  }

  const copyCell = (val: unknown) => {
    const s = rawCellString(val)
    if (!s) return
    void copySafe(s, zh ? `已复制：${s.slice(0, 36)}` : `Copied: ${s.slice(0, 36)}`)
  }

  const filteredPreviewRows = useMemo(() => {
    if (!preview || (preview.kind !== 'parquet' && preview.kind !== 'table')) return []
    const q = previewFilter.trim().toLowerCase()
    if (!q) return preview.rows
    return preview.rows.filter((r) =>
      preview.columns.some((c) => rawCellString(r[c]).toLowerCase().includes(q)),
    )
  }, [preview, previewFilter])

  const sqlPresets = useMemo(() => {
    if (!preview || (preview.kind !== 'parquet' && preview.kind !== 'table')) return []
    const cols = preview.columns
    const firstStr = cols[1] ?? cols[0] ?? ''
    const quoted = `"${firstStr.replaceAll('"', '""')}"`
    const out = [
      { label: 'Top 50', sql: 'SELECT * FROM data LIMIT 50' },
      {
        label: zh ? `按 ${firstStr} 分组` : `Group by ${firstStr}`,
        sql: `SELECT ${quoted}, COUNT(*) AS cnt FROM data GROUP BY ${quoted} ORDER BY cnt DESC LIMIT 25`,
      },
    ]
    if (['http_status', 'bucket', 'operation', 'latency_ms'].every((c) => cols.includes(c))) {
      out.push({
        label: zh ? '4xx/5xx 异常' : '4xx/5xx Errors',
        sql: 'SELECT bucket, operation, http_status, COUNT(*) AS errs, AVG(latency_ms) AS avg_ms FROM data WHERE http_status >= 400 GROUP BY bucket, operation, http_status ORDER BY errs DESC',
      })
    } else if (cols.includes('amount_usd') && cols.includes('region')) {
      out.push({
        label: zh ? '按区域汇总金额' : 'Revenue by Region',
        sql: 'SELECT region, COUNT(*) AS orders, SUM(amount_usd) AS total_usd, AVG(amount_usd) AS avg_usd FROM data GROUP BY region ORDER BY total_usd DESC',
      })
    }
    return out
  }, [preview, zh])

  const details: Array<[string, string, string?]> = stat
    ? [
        [t(props.lang, 'colSize'), formatBytes(stat.size)],
        [
          t(props.lang, 'colClass'),
          classLabel(stat.storageClass || 'STANDARD', props.lang),
          stat.storageClass || 'STANDARD',
        ],
        [t(props.lang, 'colModified'), formatDateTime(stat.lastModified)],
        [zh ? '类型' : 'Type', stat.contentType || '—'],
        ['ETag', stat.etag || '—'],
        ...(stat.versionId ? ([[zh ? '版本号' : 'Version', stat.versionId]] as const) : []),
      ].map(([k, v, full]) => [k!, v!, full] as [string, string, string?])
    : []
  const kv = (
    <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-y-1.5">
      {details.map(([k, v, full]) => (
        <Fragment key={k}>
          <dt className="text-[var(--text-muted)]">{k}</dt>
          <dd className="truncate" title={full ?? v}>
            {v}
          </dd>
        </Fragment>
      ))}
    </dl>
  )
  const tabs: Array<['preview' | 'sql' | 'meta' | 'versions', string]> = [
    ['preview', t(props.lang, 'preview')],
    ...(isQueryableKey(props.objectKey) ? ([['sql', 'SQL']] as Array<['sql', string]>) : []),
    ['meta', t(props.lang, 'metadata')],
    [
      'versions',
      versions.length > 1
        ? `${t(props.lang, 'versions')} ${versions.length}`
        : t(props.lang, 'versions'),
    ],
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start gap-1 pt-3 pr-2 pl-4">
        <div className="min-w-0 flex-1 py-1">
          <div className="text-base font-semibold break-words [overflow-wrap:anywhere]">
            <span className="line-clamp-2" title={props.objectKey}>
              {fileName}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={props.onDownload}
          className="icon-btn"
          title={t(props.lang, 'download')}
          aria-label={t(props.lang, 'download')}
        >
          <Download className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => void handlePresign()}
          className="icon-btn"
          title={t(props.lang, 'presign')}
          aria-label={t(props.lang, 'presign')}
        >
          <Link2 className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() =>
            void copySafe(
              `${uriScheme}://${props.bucket}/${props.objectKey}`,
              t(props.lang, 'copied'),
            )
          }
          className="icon-btn"
          title={t(props.lang, 'copyUri')}
          aria-label={t(props.lang, 'copyUri')}
        >
          <Copy className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={props.onToggleExpanded}
          title={
            props.expanded
              ? zh
                ? '回到列表（Esc）'
                : 'Back to the list (Esc)'
              : zh
                ? '放大（回车）'
                : 'Enlarge (Enter)'
          }
          className="icon-btn max-sm:hidden"
        >
          {props.expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
        </button>
        <button
          type="button"
          onClick={props.onClose}
          className="icon-btn"
          aria-label={serverText('Close')}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {presignedUrl && (
        <div className="mx-4 mt-2 flex items-center gap-1.5">
          <select
            value={presignTtl}
            onChange={(e) => void handlePresign(Number(e.target.value))}
            aria-label={zh ? '有效期' : 'Valid for'}
            className="field shrink-0"
          >
            <option value={900}>{zh ? '15 分钟' : '15 min'}</option>
            <option value={3600}>{zh ? '1 小时' : '1 hour'}</option>
            <option value={86400}>{zh ? '24 小时' : '24 hours'}</option>
            <option value={604800}>{zh ? '7 天' : '7 days'}</option>
          </select>
          <input
            readOnly
            value={presignedUrl}
            aria-label={t(props.lang, 'presign')}
            className="field min-w-0 flex-1"
          />
          <button
            type="button"
            onClick={() => {
              void copySafe(presignedUrl).then((ok) => {
                if (ok) {
                  setCopiedUrl(true)
                  setTimeout(() => setCopiedUrl(false), 1500)
                }
              })
            }}
            className="btn"
          >
            {copiedUrl ? t(props.lang, 'copied') : t(props.lang, 'copy')}
          </button>
        </div>
      )}

      <div
        role="tablist"
        className="segmented mx-4 mt-2 w-fit max-w-[calc(100%-32px)] overflow-x-auto"
      >
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={inspectorTab === id}
            onClick={() => {
              setInspectorTab(id)
              if (id === 'sql' && !sqlResult && !sqlRunning) void runSql(props.objectKey)
            }}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-auto p-4 [overflow-wrap:anywhere]">
        {loading ? (
          <div className="appear-late space-y-3">
            <div className="h-5 w-52 animate-pulse rounded-lg bg-current opacity-10" />
            <div className="h-44 w-full animate-pulse rounded-xl bg-current opacity-5" />
          </div>
        ) : loadError ||
          (previewError && (inspectorTab === 'preview' || inspectorTab === 'sql')) ? (
          <div
            data-testid="inspector-error"
            className={`rounded-xl border p-4 text-xs ${
              archived && !loadError
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                : 'border-rose-500/25 bg-rose-500/8 text-rose-700 dark:text-rose-300'
            }`}
          >
            <div className="font-semibold">
              {archived && !loadError
                ? zh
                  ? '对象已归档'
                  : 'Archived object'
                : loadError
                  ? zh
                    ? '对象加载失败'
                    : 'Failed to load object'
                  : zh
                    ? '内容无法预览'
                    : 'The content cannot be shown'}
            </div>
            <div className="mt-1 break-words opacity-85">{loadError || previewError}</div>
            {/* Trying again cannot help before it is restored. */}
            {(!archived || loadError) && (
              <button
                type="button"
                onClick={() => void loadObject(props.objectKey, inspectorTab)}
                className="btn-primary"
              >
                <RotateCcw className="h-3 w-3" />
                {zh ? '重试加载' : 'Retry'}
              </button>
            )}
          </div>
        ) : inspectorTab === 'sql' ? (
          <div className="space-y-3.5">
            {props.canAsk && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={sqlAssistInput}
                  disabled={sqlAssisting}
                  onChange={(e) => setSqlAssistInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (isComposing(e.nativeEvent)) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handleSqlAssist()
                    }
                  }}
                  placeholder={
                    zh
                      ? '用自然语言生成 SQL（如：按第一列分组统计前 10）...'
                      : 'Generate SQL in plain English (e.g. top 10 grouped by first column)...'
                  }
                  aria-label={zh ? '自然语言生成 SQL' : 'Natural language to SQL'}
                  className="field min-w-0 flex-1"
                />
                <button
                  type="button"
                  disabled={sqlAssisting || !sqlAssistInput.trim()}
                  onClick={() => void handleSqlAssist()}
                  className="btn"
                >
                  {sqlAssisting
                    ? zh
                      ? '生成中...'
                      : 'Generating...'
                    : zh
                      ? '生成 SQL'
                      : 'Write SQL'}
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {sqlPresets.map((pr) => (
                <button
                  key={pr.label}
                  type="button"
                  onClick={() => {
                    setSqlText(pr.sql)
                    sqlTextRef.current = pr.sql
                    void runSql(props.objectKey, pr.sql)
                  }}
                  className="btn"
                >
                  {pr.label}
                </button>
              ))}
            </div>

            <div
              className="overflow-hidden rounded-xl border transition focus-within:border-[var(--accent)]"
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
                    void runSql(props.objectKey)
                  }
                }}
                className="w-full resize-none bg-transparent p-3 font-code leading-[18px] outline-none"
              />
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-[11px]"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-panel)',
                }}
              >
                <span
                  className="flex flex-wrap items-center gap-1.5 font-mono-num"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {sqlResult ? (
                    <>
                      <span>
                        {zh
                          ? `返回 ${sqlResult.rows.length}/${sqlResult.totalMatched ?? '?'} 行 · 扫描 ${sqlResult.scannedRows.toLocaleString('en-US')} 行 · ${sqlResult.elapsedMs}ms`
                          : `${sqlResult.rows.length}/${sqlResult.totalMatched ?? '?'} rows · scanned ${sqlResult.scannedRows.toLocaleString('en-US')} · ${sqlResult.elapsedMs}ms`}
                      </span>
                      {sqlResult.truncatedSource && (
                        <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                          {zh ? '只查询了文件的一部分' : 'Only part of the file was queried'}
                        </span>
                      )}
                    </>
                  ) : zh ? (
                    `表名: data · ${mod('↵')} 执行`
                  ) : (
                    `Table: data · ${mod('↵')}`
                  )}
                </span>
                <div className="flex items-center gap-1.5">
                  {sqlResult && sqlResult.rows.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          exportRowsFile(fileName, sqlResult.columns, sqlResult.rows, 'csv')
                        }
                        className="btn"
                      >
                        CSV
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          exportRowsFile(fileName, sqlResult.columns, sqlResult.rows, 'json')
                        }
                        className="btn"
                      >
                        JSON
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={sqlRunning}
                    onClick={() => void runSql(props.objectKey)}
                    className="btn-primary"
                  >
                    <Play className="h-3 w-3" />
                    {sqlRunning ? t(props.lang, 'runningSql') : t(props.lang, 'runSql')}
                  </button>
                </div>
              </div>
            </div>

            {sqlError && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
                <span className="min-w-0 flex-1 break-words">{sqlError}</span>
                {props.canAsk && (
                  <button
                    type="button"
                    disabled={sqlAssisting}
                    onClick={() =>
                      void handleSqlAssist(zh ? '修复此 SQL 报错' : 'Fix this SQL error', sqlError)
                    }
                    className="btn"
                  >
                    {sqlAssisting
                      ? zh
                        ? '修复中...'
                        : 'Fixing...'
                      : zh
                        ? '自动修复 SQL'
                        : 'Fix SQL'}
                  </button>
                )}
              </div>
            )}

            {sqlResult && sqlResult.notes.length > 0 && (
              <div className="space-y-0.5 text-xs text-amber-700 dark:text-amber-300">
                {sqlResult.notes.map((n) => (
                  <div key={n}>{serverText(n)}</div>
                ))}
              </div>
            )}

            {sqlResult && (
              <div
                className="max-h-[500px] overflow-auto rounded-xl border"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <table className="w-full border-collapse text-left text-xs">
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
                        className="border-b last:border-b-0 hover:bg-[var(--bg-hover)]"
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
          <div className="space-y-4">
            <PreviewNotes lang={props.lang} preview={preview} />
            {preview.kind === 'parquet' ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5 font-mono-num text-[11px]">
                    <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-semibold text-[var(--accent-text)]">
                      PARQUET
                    </span>
                    <span
                      className="rounded-md px-2 py-0.5"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {preview.rowCount.toLocaleString('en-US')} {zh ? '行' : 'rows'} ·{' '}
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
                        className="flex items-center rounded-lg border px-2 py-0.5 transition focus-within:border-[var(--accent)]"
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
                        exportRowsFile(fileName, preview.columns, filteredPreviewRows, 'csv')
                      }
                      className="btn"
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
                    <table className="w-full border-collapse text-left text-xs">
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
                            <td className="px-3 py-2 font-semibold text-[var(--accent-text)]">
                              {col.name}
                            </td>
                            <td className="px-3 py-2 text-[var(--accent-text)]">{col.type}</td>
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
                    <table className="w-full border-collapse text-left text-xs">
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
                            className="border-b last:border-b-0 hover:bg-[var(--bg-hover)]"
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
                      className="flex items-center rounded-lg border px-2 py-0.5 transition focus-within:border-[var(--accent)]"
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
                        exportRowsFile(fileName, preview.columns, filteredPreviewRows, 'csv')
                      }
                      className="btn"
                    >
                      {t(props.lang, 'exportCsv')}
                    </button>
                  </div>
                </div>
                <div
                  className="max-h-[580px] overflow-auto rounded-xl border"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <table className="w-full border-collapse text-left text-xs">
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
                          className="border-b last:border-b-0 hover:bg-[var(--bg-hover)]"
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
                <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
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
                    {preview.readOnlyReason &&
                      ` · ${READ_ONLY[preview.readOnlyReason]?.[props.lang] ?? preview.readOnlyReason}`}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {editing ? (
                      <>
                        <button type="button" onClick={stopEditing} className="btn">
                          {t(props.lang, 'cancel')}
                        </button>
                        <button
                          type="button"
                          disabled={editSaving}
                          onClick={() => void handleSaveInlineEdit()}
                          className="btn-primary"
                        >
                          <Save className="h-3 w-3" />
                          {editSaving
                            ? t(props.lang, 'saving')
                            : zh
                              ? `保存到云端 (${mod('S')})`
                              : `Save to Cloud (${mod('S')})`}
                        </button>
                      </>
                    ) : (
                      <>
                        {preview.editable && (
                          <button
                            type="button"
                            onClick={() => {
                              const start = preview.text.replace(/\r\n/g, '\n')
                              setEditStart(start)
                              setEditDraft(start)
                              setEditing(true)
                            }}
                            className="btn"
                          >
                            <Pencil className="h-3 w-3" />
                            {zh ? '编辑' : 'Edit'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void copySafe(preview.text, t(props.lang, 'copied'))}
                          className="btn"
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
                    readOnly={editSaving}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                        e.preventDefault()
                        void handleSaveInlineEdit()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        stopEditing()
                      }
                    }}
                    className="w-full rounded-xl border p-4 font-code leading-[18px] outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-strong)',
                    }}
                  />
                ) : preview.kind === 'json' ? (
                  <JsonSyntaxView text={preview.pretty} />
                ) : (
                  <pre
                    className="overflow-auto rounded-lg p-3 font-code leading-[18px]"
                    style={{ backgroundColor: 'var(--bg-field)' }}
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
            )}
            {!props.expanded && kv}
          </div>
        ) : inspectorTab === 'meta' && stat ? (
          <div className="space-y-4 text-xs">
            {kv}

            <div>
              <div className="mb-2 font-semibold">{t(props.lang, 'objectTags')}</div>
              <div className="mb-2.5 flex flex-wrap gap-1.5">
                {stat.tagsUnreadable ? (
                  <span className="text-amber-700 dark:text-amber-300">
                    {zh
                      ? '标签无法读取，不能编辑'
                      : 'Tags could not be read, so they cannot be edited'}
                  </span>
                ) : Object.entries(stat.tags).length === 0 ? (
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
                  className="w-24 min-w-0 rounded-lg border px-2.5 py-1 text-xs outline-none focus:border-[var(--accent)] sm:w-28"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
                <input
                  value={tagDraftVal}
                  onChange={(e) => setTagDraftVal(e.target.value)}
                  placeholder="value"
                  className="min-w-0 flex-1 rounded-lg border px-2.5 py-1 text-xs outline-none focus:border-[var(--accent)]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
                <button
                  type="button"
                  disabled={tagSaving || stat.tagsUnreadable || !tagDraftKey.trim()}
                  onClick={() => void handleAddTag()}
                  className="btn-primary"
                >
                  {t(props.lang, 'addTag')}
                </button>
              </div>
            </div>
          </div>
        ) : inspectorTab === 'versions' ? (
          <div className="space-y-2">
            {versionsNote && (
              <div className="text-xs text-amber-700 dark:text-amber-300">{versionsNote}</div>
            )}
            {versions.length === 0 && !versionsNote ? (
              <div className="text-xs opacity-55">{t(props.lang, 'noVersions')}</div>
            ) : (
              versions.map((v) => (
                <div
                  key={v.versionId}
                  className="flex items-center justify-between gap-2 border-b py-2"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono-num">
                      <span className="truncate font-semibold">{v.versionId}</span>
                      {v.isLatest && (
                        <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.2 text-[11px] font-medium text-[var(--accent-text)]">
                          {zh ? '最新' : 'LATEST'}
                        </span>
                      )}
                      {v.isDeleteMarker && (
                        <span className="rounded-md bg-rose-500/12 px-1.5 py-0.2 text-[11px] font-medium text-rose-600 dark:text-rose-300">
                          {zh ? '删除标记' : 'DELETE MARKER'}
                        </span>
                      )}
                    </div>
                    <div
                      className="mt-0.5 font-mono-num text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {formatBytes(v.size)} · {formatDateTime(v.lastModified)}
                    </div>
                  </div>
                  {v.isLatest && v.isDeleteMarker && (
                    <button
                      type="button"
                      disabled={Boolean(restoringVersionId)}
                      onClick={() => void handleRestoreDeleteMarker(v)}
                      className="flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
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
  )
}
