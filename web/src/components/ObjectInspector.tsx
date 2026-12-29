import {
  Check,
  Copy,
  Database,
  Download,
  Eye,
  History,
  Link2,
  Maximize2,
  Minimize2,
  Pencil,
  Play,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Tag,
  X,
} from 'lucide-react'
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  apiJson,
  assistObjectSql,
  copyToClipboard,
  qs,
  queryObjectSql,
  restoreDeletedItems,
  type SqlQueryResponse,
  triggerSafeDownload,
} from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type { ObjectPreviewResult, ObjectStat, ObjectVersion } from '../types'
import { BrandMark } from './BrandMark'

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

export function ObjectInspector(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  objectKey: string
  initialTab?: 'preview' | 'sql' | 'meta' | 'versions'
  initialSql?: { key: string; sql: string; nonce: number } | null
  presignRequest?: { key: string; nonce: number } | null
  width: number
  expanded: boolean
  onToggleExpanded: () => void
  onClose: () => void
  onAskCopilot: (prompt: string) => void
  onMutated: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [inspectorTab, setInspectorTab] = useState<'preview' | 'sql' | 'meta' | 'versions'>(
    props.initialTab || 'preview',
  )
  const [parquetSubTab, setParquetSubTab] = useState<'data' | 'schema'>('data')
  const [previewFilter, setPreviewFilter] = useState('')
  const [preview, setPreview] = useState<ObjectPreviewResult | null>(null)
  const [stat, setStat] = useState<ObjectStat | null>(null)
  const [versions, setVersions] = useState<ObjectVersion[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')

  const [presignedUrl, setPresignedUrl] = useState<string | null>(null)
  const [presignTtl, setPresignTtl] = useState(3600)
  const [copiedUrl, setCopiedUrl] = useState(false)

  const [editing, setEditing] = useState(false)
  const [editDraft, setEditDraft] = useState('')
  const [editSaving, setEditSaving] = useState(false)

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
  const [sqlAssistNote, setSqlAssistNote] = useState('')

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
  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify

  const zh = props.lang === 'zh'
  const uriScheme = props.provider === 'oss' ? 'oss' : props.provider === 'cos' ? 'cos' : 's3'
  const fileName = props.objectKey.split('/').pop() || props.objectKey
  const isGzipped =
    /\.gz$/i.test(props.objectKey) || stat?.contentEncoding?.toLowerCase() === 'gzip'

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
        setSqlError(err instanceof Error ? err.message : String(err))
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
      setSqlAssistNote('')
      try {
        const cols =
          preview && (preview.kind === 'parquet' || preview.kind === 'table')
            ? preview.columns
            : sqlResult?.columns || []
        const res = await assistObjectSql({
          conn: targetConn,
          bucket: targetBucket,
          key: targetKey,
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
          setSqlAssistNote(res.explanation)
          if (!errToFix) setSqlAssistInput('')
          void runSql(targetKey, res.sql)
        }
      } catch (err) {
        if (seq !== sqlAssistSeqRef.current) return
        onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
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
      setLoadError('')
      setEditing(false)
      setEditDraft('')
      setTagDraftKey('')
      setTagDraftVal('')
      setRestoringVersionId(null)
      setPresignedUrl(null)
      setCopiedUrl(false)
      setSqlResult(null)
      setSqlError('')
      setSqlAssistNote('')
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
      try {
        const [statRes, prevRes] = await Promise.all([
          apiJson<{ stat: ObjectStat; versions: ObjectVersion[] }>(
            `/api/objects/stat${qs({ conn: props.conn, bucket: props.bucket, key })}`,
          ),
          apiJson<ObjectPreviewResult>(
            `/api/objects/preview${qs({ conn: props.conn, bucket: props.bucket, key, maxRows: 100 })}`,
          ),
        ])
        if (seq !== loadSeqRef.current) return
        setStat(statRes.stat)
        setVersions(statRes.versions || [])
        setPreview(prevRes)
        if (tab === 'sql' && (prevRes.kind === 'parquet' || prevRes.kind === 'table')) {
          void runSql(key, defaultSql)
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        setLoadError(msg)
        onNotifyRef.current(msg, 'err')
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    },
    [props.conn, props.bucket, runSql],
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
      try {
        const res = await apiJson<{ url: string }>('/api/objects/presign', {
          method: 'POST',
          body: JSON.stringify({
            conn: props.conn,
            bucket: props.bucket,
            key: props.objectKey,
            expiresInSec,
          }),
        })
        if (seq !== presignSeqRef.current) return
        setPresignedUrl(res.url)
        const copied = await copyToClipboard(res.url)
        onNotifyRef.current(
          copied
            ? zh
              ? '已生成并复制临时分享链接'
              : 'Generated and copied presigned share URL'
            : zh
              ? '已生成临时分享链接（请手动复制）'
              : 'Generated presigned share URL',
        )
      } catch (err) {
        if (seq !== presignSeqRef.current) return
        onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
      }
    },
    [props.conn, props.bucket, props.objectKey, zh],
  )

  useEffect(() => {
    const req = props.presignRequest
    if (req && req.key === props.objectKey && req.nonce !== handledPresignNonceRef.current) {
      handledPresignNonceRef.current = req.nonce
      void handlePresign()
    }
  }, [props.presignRequest, props.objectKey, handlePresign])

  const handleSaveInlineEdit = async () => {
    if (editSaving || isGzipped || loadError) return
    if (!preview || (preview.kind !== 'json' && preview.kind !== 'text') || preview.truncated)
      return
    const target = { ...activeObjRef.current }
    const isJson = preview.kind === 'json' || target.key.toLowerCase().endsWith('.json')
    if (isJson) {
      try {
        JSON.parse(editDraft)
      } catch (err) {
        onNotifyRef.current(
          zh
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
      await apiJson('/api/objects/upload', {
        method: 'POST',
        headers: {
          'x-sagent-conn': target.conn,
          'x-sagent-bucket': encodeURIComponent(target.bucket),
          'x-sagent-key': encodeURIComponent(target.key),
          'content-type': contentType,
        },
        body: new Blob([editDraft], { type: contentType }),
      })
      onNotifyRef.current(zh ? `已保存 ${fileName} 到云端` : `Saved ${fileName} to cloud`)
      if (
        activeObjRef.current.conn === target.conn &&
        activeObjRef.current.bucket === target.bucket &&
        activeObjRef.current.key === target.key
      ) {
        setEditing(false)
        await loadObject(target.key, 'preview')
        props.onMutated()
      }
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setEditSaving(false)
    }
  }

  const handleAddTag = async () => {
    if (!stat || !tagDraftKey.trim() || tagSaving || loadError) return
    const target = { ...activeObjRef.current }
    const nextTags = { ...stat.tags, [tagDraftKey.trim()]: tagDraftVal.trim() }
    setTagSaving(true)
    try {
      await apiJson('/api/objects/tags', {
        method: 'POST',
        body: JSON.stringify({
          conn: target.conn,
          bucket: target.bucket,
          key: target.key,
          tags: nextTags,
        }),
      })
      if (
        activeObjRef.current.conn === target.conn &&
        activeObjRef.current.bucket === target.bucket &&
        activeObjRef.current.key === target.key
      ) {
        setStat((cur) => (cur ? { ...cur, tags: nextTags } : cur))
        setTagDraftKey('')
        setTagDraftVal('')
      }
      onNotifyRef.current(zh ? '已保存对象标签' : 'Saved object tag')
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setTagSaving(false)
    }
  }

  const handleRestoreDeleteMarker = async (v: ObjectVersion) => {
    if (restoringVersionId) return
    const target = { ...activeObjRef.current }
    setRestoringVersionId(v.versionId)
    try {
      await restoreDeletedItems({
        conn: target.conn,
        bucket: target.bucket,
        items: [{ key: v.key, deleteMarkerVersionId: v.versionId }],
      })
      onNotifyRef.current(zh ? `已恢复 ${v.key}` : `Restored ${v.key}`)
      if (
        activeObjRef.current.conn === target.conn &&
        activeObjRef.current.bucket === target.bucket &&
        activeObjRef.current.key === target.key
      ) {
        void loadObject(target.key, 'versions')
        props.onMutated()
      }
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      if (
        activeObjRef.current.conn === target.conn &&
        activeObjRef.current.bucket === target.bucket &&
        activeObjRef.current.key === target.key
      ) {
        setRestoringVersionId(null)
      }
    }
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
      data-inspector-panel="true"
      style={
        {
          '--inspector-w': props.expanded ? '100%' : `min(${props.width}px, 60%)`,
          backgroundColor: 'var(--bg-panel)',
        } as CSSProperties
      }
      className="animate-drawer absolute inset-0 z-20 flex w-full min-w-0 max-w-full shrink-0 flex-col overflow-hidden sm:static sm:z-auto sm:w-[var(--inspector-w)]"
    >
      {/* Layer 1: Calm Inspector Titlebar with Compact Grouped Action Pill */}
      <div className="flex items-center justify-between gap-2 px-4 pt-3.5 pb-2 sm:px-5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold tracking-[-0.015em]">{fileName}</div>
          <div
            className="truncate font-mono-num text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            {props.objectKey}
            {stat ? ` · ${formatBytes(stat.size)}` : ''}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            onClick={() =>
              props.onAskCopilot(
                zh
                  ? `请深入分析对象 "${props.objectKey}"（位于 ${props.bucket}，连接 ${props.conn}），检查字段结构、数据异常或存储优化建议。`
                  : `Analyze object "${props.objectKey}" in bucket "${props.bucket}" (connection "${props.conn}") — inspect its schema, data anomalies, or storage efficiency.`,
              )
            }
            className="flex items-center gap-1 rounded-xl bg-indigo-500/12 px-2 py-1.5 text-[11.5px] font-medium text-indigo-600 transition hover:bg-indigo-500/20 sm:px-2.5 dark:text-indigo-300"
          >
            <Sparkles className="h-3 w-3" />
            <span className="hidden sm:inline">{t(props.lang, 'askAi')}</span>
          </button>

          <div
            className="inline-flex items-center rounded-xl border p-0.5"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <button
              type="button"
              onClick={() =>
                void copySafe(
                  `${uriScheme}://${props.bucket}/${props.objectKey}`,
                  t(props.lang, 'copied'),
                )
              }
              title={t(props.lang, 'copyUri')}
              className="btn-ghost rounded-lg p-1.5"
            >
              <Copy className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                void triggerSafeDownload(
                  `/api/objects/download${qs({ conn: props.conn, bucket: props.bucket, key: props.objectKey })}`,
                  {
                    filename: fileName,
                    onError: (msg) => onNotifyRef.current(msg, 'err'),
                  },
                )
              }
              className="btn-ghost rounded-lg p-1.5"
              title={t(props.lang, 'download')}
            >
              <Download className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void handlePresign()}
              className="btn-ghost rounded-lg p-1.5"
              title={t(props.lang, 'presign')}
            >
              <Link2 className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={props.onToggleExpanded}
            title={
              props.expanded
                ? zh
                  ? '退出全宽预览'
                  : 'Restore split view'
                : zh
                  ? '全宽专注预览'
                  : 'Expand preview'
            }
            className="btn-ghost hidden rounded-lg p-1.5 sm:inline-flex"
          >
            {props.expanded ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setEditing(false)
              props.onClose()
            }}
            className="btn-ghost rounded-lg p-1.5"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Presigned URL Share Strip (only visible on demand) */}
      {presignedUrl && (
        <div
          className="mx-5 mb-2 flex items-center gap-2 rounded-xl border bg-emerald-500/8 px-3 py-1.5 text-[11.5px]"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <select
            value={presignTtl}
            onChange={(e) => {
              const sec = Number(e.target.value)
              setPresignTtl(sec)
              presignTtlRef.current = sec
              void handlePresign(sec)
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
              void copySafe(presignedUrl).then((ok) => {
                if (ok) {
                  setCopiedUrl(true)
                  setTimeout(() => setCopiedUrl(false), 1500)
                }
              })
            }}
            className="flex items-center gap-1 rounded-md bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
          >
            {copiedUrl ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copiedUrl ? t(props.lang, 'copied') : t(props.lang, 'copy')}
          </button>
        </div>
      )}

      {/* Layer 2: Linear-Style Whisper-Quiet Hairline Underline Tabs */}
      <div
        className="flex items-center gap-4 border-b px-4 text-[12px] sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        {[
          { id: 'preview' as const, label: t(props.lang, 'preview'), icon: Eye, show: true },
          {
            id: 'sql' as const,
            label: t(props.lang, 'sqlQuery'),
            icon: Database,
            show: isQueryableKey(props.objectKey),
          },
          { id: 'meta' as const, label: t(props.lang, 'metadata'), icon: Tag, show: true },
          {
            id: 'versions' as const,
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
                  setInspectorTab(tab.id)
                  if (tab.id === 'sql' && !sqlResult && !sqlRunning) {
                    void runSql(props.objectKey)
                  }
                }}
                className={`relative flex items-center gap-1.5 py-2.5 font-medium transition ${
                  active ? '' : 'opacity-60 hover:opacity-100'
                }`}
                style={{ color: active ? 'var(--text-primary)' : 'var(--text-secondary)' }}
              >
                <Icon
                  className={`h-3.5 w-3.5 ${active ? 'text-indigo-500 dark:text-indigo-400' : ''}`}
                />
                {tab.label}
                {active && (
                  <span className="absolute right-0 bottom-0 left-0 h-[2px] rounded-full bg-indigo-500" />
                )}
              </button>
            )
          })}
      </div>

      {/* Inspector Body */}
      <div className="flex-1 overflow-auto p-4 sm:p-5">
        {loading ? (
          <div className="space-y-3 py-4">
            <div className="h-5 w-52 animate-pulse rounded-lg bg-current opacity-10" />
            <div className="h-44 w-full animate-pulse rounded-xl bg-current opacity-5" />
          </div>
        ) : loadError ? (
          <div className="rounded-xl border border-rose-500/25 bg-rose-500/8 p-4 text-xs text-rose-700 dark:text-rose-300">
            <div className="font-semibold">{zh ? '对象加载失败' : 'Failed to load object'}</div>
            <div className="mt-1 break-words opacity-85">{loadError}</div>
            <button
              type="button"
              onClick={() => void loadObject(props.objectKey, inspectorTab)}
              className="btn-primary mt-3 inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11.5px] font-medium"
            >
              <RotateCcw className="h-3 w-3" />
              {zh ? '重试加载' : 'Retry'}
            </button>
          </div>
        ) : inspectorTab === 'sql' ? (
          <div className="space-y-3.5">
            {/* Compact 1-line Inline NL-to-SQL Bar */}
            <div
              className="flex items-center gap-2 rounded-xl border px-2.5 py-1.5 transition focus-within:border-indigo-500/60"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-canvas)',
              }}
            >
              <BrandMark className="h-3.5 w-3.5 shrink-0 opacity-70" />
              <input
                type="text"
                value={sqlAssistInput}
                disabled={sqlAssisting}
                onChange={(e) => setSqlAssistInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return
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
                className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:opacity-60"
              />
              <button
                type="button"
                disabled={sqlAssisting || !sqlAssistInput.trim()}
                onClick={() => void handleSqlAssist()}
                className="btn-ghost shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                style={{ borderColor: 'var(--border-subtle)' }}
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
            {sqlAssistNote && (
              <div className="px-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {sqlAssistNote}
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
                    void runSql(props.objectKey)
                  }
                }}
                className="w-full resize-none bg-transparent p-3 font-mono-num text-[12px] leading-relaxed outline-none"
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
                          ? `返回 ${sqlResult.rows.length}/${sqlResult.totalMatched} 行 · 扫描 ${sqlResult.scannedRows.toLocaleString()} 行 · ${sqlResult.elapsedMs}ms`
                          : `${sqlResult.rows.length}/${sqlResult.totalMatched} rows · scanned ${sqlResult.scannedRows.toLocaleString()} · ${sqlResult.elapsedMs}ms`}
                      </span>
                      {sqlResult.truncatedSource && (
                        <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                          {zh ? '源数据已截断' : 'Source truncated'}
                        </span>
                      )}
                    </>
                  ) : zh ? (
                    '表名: data · ⌘↵ 执行'
                  ) : (
                    'Table: data · ⌘↵'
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
                        className="btn-ghost rounded-md border px-2 py-0.5 text-[11px] font-medium"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        CSV
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          exportRowsFile(fileName, sqlResult.columns, sqlResult.rows, 'json')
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
                    onClick={() => void runSql(props.objectKey)}
                    className="btn-accent flex items-center gap-1 rounded-lg px-3 py-1 font-medium"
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
                <button
                  type="button"
                  disabled={sqlAssisting}
                  onClick={() =>
                    void handleSqlAssist(zh ? '修复此 SQL 报错' : 'Fix this SQL error', sqlError)
                  }
                  className="shrink-0 rounded-lg border border-rose-500/35 bg-rose-500/12 px-2.5 py-1 text-[11px] font-medium hover:bg-rose-500/20 disabled:opacity-50"
                >
                  {sqlAssisting
                    ? zh
                      ? '修复中...'
                      : 'Fixing...'
                    : zh
                      ? '自动修复 SQL'
                      : 'Fix SQL'}
                </button>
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
                      exportRowsFile(fileName, preview.columns, filteredPreviewRows, 'csv')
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
                  {preview.format.toUpperCase()} · {filteredPreviewRows.length} {zh ? '行' : 'rows'}{' '}
                  · {preview.columns.length} {zh ? '列' : 'cols'}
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
                      exportRowsFile(fileName, preview.columns, filteredPreviewRows, 'csv')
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
              <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {preview.contentType} · {formatBytes(preview.size)}
              </div>
            </div>
          ) : preview.kind === 'json' || preview.kind === 'text' ? (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {preview.kind === 'json' ? 'JSON' : preview.language.toUpperCase()} ·{' '}
                  {formatBytes(preview.size)}
                  {isGzipped
                    ? zh
                      ? ' (gzip, 只读)'
                      : ' (gzip, read-only)'
                    : preview.truncated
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
                        onClick={() => {
                          setEditing(false)
                          setEditDraft('')
                        }}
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
                      {!preview.truncated && !isGzipped && (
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
                        onClick={() => void copySafe(preview.text, t(props.lang, 'copied'))}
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
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditing(false)
                      setEditDraft('')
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
                  <div className="mt-0.5 truncate font-mono-num text-[11.5px] font-medium">{v}</div>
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
                  className="w-24 min-w-0 rounded-lg border px-2.5 py-1 text-xs outline-none focus:border-indigo-500 sm:w-28"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
                <input
                  value={tagDraftVal}
                  onChange={(e) => setTagDraftVal(e.target.value)}
                  placeholder="value"
                  className="min-w-0 flex-1 rounded-lg border px-2.5 py-1 text-xs outline-none focus:border-indigo-500"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
                <button
                  type="button"
                  disabled={tagSaving || !tagDraftKey.trim()}
                  onClick={() => void handleAddTag()}
                  className="btn-primary shrink-0 rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-50"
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
                  className="flex items-center justify-between gap-2 rounded-xl border p-3 text-[12px]"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-canvas)',
                  }}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono-num">
                      <span className="truncate font-semibold">{v.versionId}</span>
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
