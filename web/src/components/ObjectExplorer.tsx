import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Download,
  FileArchive,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderPlus,
  MoreHorizontal,
  PanelRight,
  Search,
  Table2,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { storageClassesOf } from '../../../src/storage/classes'
import {
  copyToClipboard,
  downloadZip,
  messageOf,
  qs,
  searchObjects,
  serverText,
  triggerSafeDownload,
} from '../api'
import { type UploadProgress, useChanges } from '../changes'
import type { MenuAction } from '../desktop'
import { guard, hasDrafts } from '../dirty'
import { classLabel, formatBytes, formatCount, formatDateTime, type Lang, t } from '../i18n'
import {
  join,
  type Place,
  readAgain,
  readEarly,
  readPage,
  recall,
  remember,
  rememberScroll,
  size,
} from '../lists'
import { IS_MAC, isComposing, isTyping, mod, uriSchemeOf } from '../platform'
import type { Intent, ListPage, ObjectEntry } from '../types'
import { ContextMenu, type MenuItem, menuPoint } from './ContextMenu'
import { useShown } from './Kept'
import { isQueryableKey, ObjectInspector } from './ObjectInspector'
import { StatusBar, Toolbar, useShell } from './Shell'

/** What can be chosen for this provider, the same as on the server. */
export const getStorageClassOptions = storageClassesOf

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

type SortKey = 'name' | 'size' | 'class' | 'modified'
type InspectorTab = 'preview' | 'sql' | 'meta' | 'versions'

const ROW = 28
const INSPECTOR = { min: 280, usual: 340 }
const INSPECTOR_PREF = 'sagent.inspector'
/** Holding an arrow key passes many files. Only the one where it stops is read. */
const SETTLE_MS = 120

function FileIcon(props: { entry: ObjectEntry }) {
  if (props.entry.isFolder) {
    return <Folder className="h-4 w-4 shrink-0 text-[var(--accent-text)]" />
  }
  const ext = /\.([a-z0-9]+)$/.exec(props.entry.name.toLowerCase())?.[1] ?? ''
  const Icon = /^(parquet|csv|tsv|xlsx?)$/.test(ext)
    ? Table2
    : /^(jsonl?|ya?ml|sql|js|ts|py|xml|html?|css)$/.test(ext)
      ? FileCode2
      : /^(gz|tgz|zip|zst|tar|7z|rar|bz2)$/.test(ext)
        ? FileArchive
        : /^(png|jpe?g|gif|webp|svg|heic|avif)$/.test(ext)
          ? FileImage
          : FileText
  return <Icon className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
}

export type FileCommands = Partial<Record<MenuAction, () => void>>

export function ObjectExplorer(props: {
  lang: Lang
  conn: string
  provider?: string
  bucket: string
  prefix: string
  refreshNonce?: number
  /** What every action is about. A folder ends in "/". */
  selectedKeys: string[]
  modalOpen?: boolean
  maxUploadBytes?: number
  externalInspect?: {
    key: string
    tab?: InspectorTab
    sql?: string
    nonce: number
  } | null
  onConsumeExternalInspect?: () => void
  onPrefixChange: (prefix: string) => void
  onSelectedKeysChange: (keys: string[]) => void
  onInspectedKeyChange?: (key: string | null) => void
  onOpenLakehouse: () => void
  onOpenTransfer: (what: { move: boolean; keys: string[]; prefixes: string[] }) => void
  onOpenInsights: (prefix: string) => void
  /** What the menu of the desktop app can ask of this list now. */
  commands: RefObject<FileCommands>
  onCommands: (can: string, inspector: boolean) => void
  onOpenDeleted: () => void
  onAskCopilot: (prompt: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const { lang, conn, bucket, prefix, selectedKeys, onSelectedKeysChange } = props
  const zh = lang === 'zh'
  const shell = useShell()
  const shown = useShown()
  const changes = useChanges()
  const place = useMemo<Place>(() => ({ conn, bucket, prefix }), [conn, bucket, prefix])
  const placeRef = useRef(place)
  placeRef.current = place

  const [page, setPage] = useState<ListPage | null>(() => recall(place)?.page ?? null)
  /** What is shown is from before, and is being read again. */
  const [checking, setChecking] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState<{
    objects: ObjectEntry[]
    scanned: number
    truncated: boolean
    coverage: string
  } | null>(null)
  const [searching, setSearching] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [dragOver, setDragOver] = useState(false)
  const [upload, setUpload] = useState<(UploadProgress & { speed: number }) | null>(null)
  const [newFolder, setNewFolder] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ key: string; name: string } | null>(null)
  /** A change from this view is being decided or sent. */
  const [busy, setBusy] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  /** The list has the keys, so its selection is in the accent colour. */
  const [hasKeys, setHasKeys] = useState(true)
  useEffect(() => {
    // Not onFocus: React drops the events of a dialog that gives the focus back while it goes away.
    const onFocus = (e: FocusEvent) =>
      setHasKeys(Boolean(scrollRef.current?.contains(e.target as Node)))
    document.addEventListener('focusin', onFocus)
    return () => document.removeEventListener('focusin', onFocus)
  }, [])

  /** The last row that was chosen: the preview shows it, and arrow keys start from it. */
  const [lead, setLead] = useState<string | null>(null)
  const [inspected, setInspected] = useState<string | null>(null)
  const [inspectorOpen, setInspectorOpen] = useState(() => {
    try {
      const own = localStorage.getItem(INSPECTOR_PREF)
      return own ? own === 'open' : window.innerWidth >= 1100
    } catch {
      return true
    }
  })
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('preview')
  const [inspectorSql, setInspectorSql] = useState<{
    key: string
    sql: string
    nonce: number
  } | null>(null)
  const [presign, setPresign] = useState<{ key: string; nonce: number } | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [inspectorWidth, setInspectorWidth] = useState(INSPECTOR.usual)

  const filesRef = useRef<HTMLInputElement | null>(null)
  const folderRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const inspectedRef = useRef(inspected)
  inspectedRef.current = inspected
  /** Where a range of Shift starts. */
  const anchor = useRef<string | null>(null)
  const settle = useRef(0)
  const listSeq = useRef(0)
  const listAbort = useRef<AbortController | null>(null)
  const searchAbort = useRef<AbortController | null>(null)
  const typed = useRef({ text: '', at: 0 })
  /** The folder that was left with "up": it is chosen when its parent is shown. */
  const cameFrom = useRef<string | null>(null)
  const notify = useRef(props.onNotify)
  notify.current = props.onNotify
  const fail = (msg: string) => notify.current(msg, 'err')

  // ── Reading ──────────────────────────────────────────────────────────────────────────────
  const stopSearch = useCallback(() => {
    searchAbort.current?.abort()
    searchAbort.current = null
    setSearching(false)
    setSearch(null)
  }, [])

  /** Whether this was the last request, so that its answer is what is shown. */
  const load = useCallback(async (at: Place, rows = 0): Promise<boolean> => {
    listAbort.current?.abort()
    const ac = new AbortController()
    listAbort.current = ac
    const seq = ++listSeq.current
    setChecking(true)
    setLoadingMore(false)
    try {
      const next = await readAgain(at, rows, ac.signal)
      if (seq !== listSeq.current || ac.signal.aborted) return false
      remember(at, next)
      setPage(next)
      setError('')
    } catch (err) {
      if (seq !== listSeq.current || ac.signal.aborted) return false
      // An old list under a new error would look as if it were true.
      setPage(null)
      setError(messageOf(err))
    } finally {
      if (seq === listSeq.current) setChecking(false)
    }
    return true
  }, [])

  const [shownPlace, setShownPlace] = useState(place)
  if (shownPlace !== place) {
    // While rendering, so that a row of one folder is never seen, or acted on, in another.
    const otherBucket = shownPlace.conn !== conn || shownPlace.bucket !== bucket
    setShownPlace(place)
    setPage(recall(place)?.page ?? null)
    setError('')
    setLead(null)
    setInspected(null)
    setPresign(null)
    setExpanded(false)
    setRenaming(null)
    setMenu(null)
    setSearch(null)
    setSearching(false)
    setFilter('')
    if (otherBucket) {
      setNewFolder(null)
      setSearchOpen(false)
    }
  }
  useLayoutEffect(() => {
    searchAbort.current?.abort()
    window.clearTimeout(settle.current)
    setMoreFailed(false)
    anchor.current = null
    const before = recall(place)
    if (scrollRef.current) scrollRef.current.scrollTop = before?.scroll ?? 0
    void load(place, before ? size(before.page) : 0)
    return () => {
      listAbort.current?.abort()
      searchAbort.current?.abort()
    }
  }, [place, load])

  /** Reads the same view again: what was loaded and searched stays on screen. */
  const reload = () => {
    const nonce = props.refreshNonce
    setMoreFailed(false)
    if (search) void runSearch(filter, true)
    void load(place, page ? size(page) : 0).then((last) => last && setLoadedNonce(nonce))
  }
  const reloadRef = useRef(reload)
  reloadRef.current = reload
  const lastNonce = useRef(props.refreshNonce)
  /** The preview reads again after the list, which knows what is gone. */
  const [loadedNonce, setLoadedNonce] = useState(props.refreshNonce)
  const [listedNonce, setListedNonce] = useState(props.refreshNonce)
  useEffect(() => {
    if (lastNonce.current === props.refreshNonce) return
    lastNonce.current = props.refreshNonce
    reloadRef.current()
  }, [props.refreshNonce])

  /** What failed is not asked for again and again. A reload or the button tries once more. */
  const [moreFailed, setMoreFailed] = useState(false)
  const loadMore = async () => {
    if (!page?.nextCursor || loadingMore || checking) return
    const seq = listSeq.current
    setLoadingMore(true)
    setMoreFailed(false)
    try {
      const next = join(page, await readPage(place, page.nextCursor))
      if (seq !== listSeq.current) return
      remember(place, next)
      setPage(next)
    } catch (err) {
      if (seq === listSeq.current) {
        setMoreFailed(true)
        fail(messageOf(err))
      }
    } finally {
      if (seq === listSeq.current) setLoadingMore(false)
    }
  }

  const runSearch = async (query: string, again = false) => {
    const q = query.trim()
    if (!q) return
    searchAbort.current?.abort()
    const abort = new AbortController()
    searchAbort.current = abort
    setSearching(true)
    try {
      const res = await searchObjects({ conn, bucket, prefix, q, maxScan: 20_000 }, abort.signal)
      if (abort.signal.aborted) return
      setSearch({
        objects: res.objects,
        scanned: res.scanned,
        truncated: Boolean(res.truncated),
        coverage: res.coverage ?? '',
      })
      if (!again && scrollRef.current) scrollRef.current.scrollTop = 0
    } catch (err) {
      if (!abort.signal.aborted) fail(messageOf(err))
    } finally {
      if (searchAbort.current === abort) setSearching(false)
    }
  }
  /** Results belong to the text they were searched with. */
  const changeFilter = (text: string) => {
    setFilter(text)
    if (search || searching) stopSearch()
  }

  // ── Rows ─────────────────────────────────────────────────────────────────────────────────
  const rows = useMemo<ObjectEntry[]>(() => {
    // Until Enter searches everything below, this filters what is loaded.
    const q = search ? '' : filter.trim().normalize('NFC').toLowerCase()
    const fits = (e: ObjectEntry) => !q || e.name.normalize('NFC').toLowerCase().includes(q)
    const up = sortDir === 'asc' ? 1 : -1
    const byName = new Intl.Collator(undefined, { numeric: true }).compare
    const folders = (search ? [] : (page?.folders ?? [])).filter(fits)
    const objects = (search ? search.objects : (page?.objects ?? [])).filter(fits)
    return [
      ...folders.sort((a, b) => byName(a.name, b.name) * (sortKey === 'name' ? up : 1)),
      ...objects.sort((a, b) => {
        const order =
          sortKey === 'size'
            ? a.size - b.size
            : sortKey === 'class'
              ? (a.storageClass ?? '').localeCompare(b.storageClass ?? '')
              : sortKey === 'modified'
                ? (a.lastModified ?? '').localeCompare(b.lastModified ?? '')
                : 0
        return (order || byName(a.name, b.name)) * up
      }),
    ]
  }, [page, filter, search, sortKey, sortDir])
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [r.key, i])), [rows])
  const at = lead === null ? -1 : (indexOf.get(lead) ?? -1)
  const selected = useMemo(() => new Set(selectedKeys), [selectedKeys])
  const chosen = useMemo(
    () => selectedKeys.flatMap((k) => rows[indexOf.get(k) ?? -1] ?? []),
    [selectedKeys, rows, indexOf],
  )
  const chosenBytes = chosen.reduce((n, e) => n + e.size, 0)

  // What cannot be seen is not selected, so no action can touch it. An edit that is not saved
  // or a local filter keeps its preview open.
  useEffect(() => {
    if (!page || chosen.length === selectedKeys.length) return
    const keys = chosen.map((e) => e.key)
    onSelectedKeysChange(keys)
    const open = inspectedRef.current
    if (!open) setLead((cur) => (cur !== null && indexOf.has(cur) ? cur : null))
    if (
      !open ||
      !selectedKeys.includes(open) ||
      keys.includes(open) ||
      filter.trim() ||
      hasDrafts('object-edit')
    )
      return
    setLead(null)
    setInspected(null)
  }, [page, chosen, selectedKeys, indexOf, filter, onSelectedKeysChange])
  useEffect(() => setListedNonce(loadedNonce), [loadedNonce])

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW,
    overscan: 20,
  })
  // A list that was hidden while it scrolled was measured without a size. It has to look again.
  useLayoutEffect(() => {
    if (shown) scrollRef.current?.dispatchEvent(new Event('scroll'))
  }, [shown])

  // More is read before the end is reached. A filter would read everything to find nothing.
  const lastSeen = virtual.getVirtualItems().at(-1)?.index ?? 0
  const loadMoreRef = useRef(loadMore)
  loadMoreRef.current = loadMore
  const wantMore =
    shown && Boolean(page?.nextCursor) && !search && !filter.trim() && lastSeen > rows.length - 200
  useEffect(() => {
    if (wantMore && !checking && !loadingMore && !moreFailed) void loadMoreRef.current()
  }, [wantMore, checking, loadingMore, moreFailed])

  // ── Selection ────────────────────────────────────────────────────────────────────────────
  const inspect = (key: string | null, wait = 0) => {
    window.clearTimeout(settle.current)
    const show = () => {
      setInspectorTab('preview')
      setPresign(null)
      setInspected(key)
    }
    if (wait > 0) settle.current = window.setTimeout(show, wait)
    else show()
  }
  useEffect(() => () => window.clearTimeout(settle.current), [])

  /** How often the person has chosen something. */
  const choices = useRef(0)
  /** The one way to choose something. Unsaved edits of the file that is shown are asked about. */
  const choose = (
    keys: string[],
    next: string | null,
    opts: { wait?: number; then?: () => void } = {},
  ) => {
    const go = () => {
      // Whatever was about to be chosen or shown by itself is out of date now.
      cameFrom.current = null
      choices.current += 1
      window.clearTimeout(settle.current)
      onSelectedKeysChange(keys)
      setLead(next)
      const file = next !== null && !rows[indexOf.get(next) ?? -1]?.isFolder ? next : null
      if (file !== inspectedRef.current) inspect(file, opts.wait)
      opts.then?.()
    }
    if (next === inspectedRef.current || inspectedRef.current === null) go()
    else guard(go, undefined, 'object-edit')
  }
  const only = (key: string, wait?: number, then?: () => void) => {
    anchor.current = key
    choose([key], key, { wait, then })
  }
  const toggle = (key: string) => {
    anchor.current = key
    const keys = selected.has(key) ? selectedKeys.filter((k) => k !== key) : [...selectedKeys, key]
    choose(keys, selected.has(key) ? (keys.at(-1) ?? null) : key)
  }
  /** From the last chosen row to this one, as file managers do. */
  const extendTo = (index: number, wait?: number) => {
    const from = indexOf.get(anchor.current ?? '') ?? Math.max(0, at)
    anchor.current ??= rows[from]?.key ?? null
    const range = rows.slice(Math.min(from, index), Math.max(from, index) + 1)
    choose(
      range.map((r) => r.key),
      rows[index]?.key ?? null,
      { wait },
    )
  }
  const moveTo = (index: number, extend: boolean) => {
    const i = Math.max(0, Math.min(rows.length - 1, index))
    const row = rows[i]
    if (!row) return
    virtual.scrollToIndex(i, { align: 'auto' })
    if (extend) extendTo(i, SETTLE_MS)
    else only(row.key, SETTLE_MS)
  }

  // Back in the parent, the folder one comes from is the chosen one.
  useEffect(() => {
    const key = cameFrom.current
    if (!key || !page || !indexOf.has(key)) return
    cameFrom.current = null
    anchor.current = key
    setLead(key)
    onSelectedKeysChange([key])
    if (!hasDrafts('object-edit')) inspect(key.endsWith('/') ? null : key)
    virtual.scrollToIndex(indexOf.get(key)!, { align: 'auto' })
  }, [page, indexOf, onSelectedKeysChange, virtual])

  const setInspector = (open: boolean) => {
    const go = () => {
      setInspectorOpen(open)
      if (!open) setExpanded(false)
      try {
        localStorage.setItem(INSPECTOR_PREF, open ? 'open' : 'closed')
      } catch {}
    }
    if (open) go()
    else guard(go, undefined, 'object-edit')
  }
  const goTo = (next: string) => guard(() => props.onPrefixChange(next), undefined, 'object-edit')
  const goUp = () => {
    if (!prefix) return
    const here = prefix.replace(/\/$/, '')
    cameFrom.current = prefix
    goTo(here.slice(0, here.lastIndexOf('/') + 1))
  }
  const open = (entry: ObjectEntry, tab: InspectorTab = 'preview') => {
    if (entry.isFolder) return goTo(entry.key)
    only(entry.key, 0, () => {
      inspect(entry.key)
      setInspectorTab(tab)
      setInspector(true)
      setExpanded(true)
    })
  }

  const consume = useRef(props.onConsumeExternalInspect)
  consume.current = props.onConsumeExternalInspect
  const lastExternal = useRef(0)
  useEffect(() => {
    const ext = props.externalInspect
    if (!ext || ext.nonce === lastExternal.current) return
    lastExternal.current = ext.nonce
    window.clearTimeout(settle.current)
    setInspectorOpen(true)
    setExpanded(Boolean(ext.sql))
    setInspectorTab(ext.tab ?? 'preview')
    setInspectorSql(ext.sql ? { key: ext.key, sql: ext.sql, nonce: ext.nonce } : null)
    setPresign(null)
    setInspected(ext.key)
    setLead(ext.key)
    consume.current?.()
  }, [props.externalInspect])
  // A file that was opened from elsewhere is chosen as soon as the list shows it.
  useEffect(() => {
    if (lead && lead === inspected && selectedKeys.length === 0 && indexOf.has(lead)) {
      anchor.current = lead
      onSelectedKeysChange([lead])
      virtual.scrollToIndex(indexOf.get(lead)!, { align: 'auto' })
    }
    // Only when it arrives: afterwards the person may choose nothing.
  }, [inspected, page])

  const onInspected = useRef(props.onInspectedKeyChange)
  onInspected.current = props.onInspectedKeyChange
  const visible = shown && inspectorOpen ? inspected : null
  useEffect(() => onInspected.current?.(visible), [visible])

  // ── Actions, always about the selection ──────────────────────────────────────────────────
  const run = async (intent: Intent) => {
    if (busy) return null
    setBusy(true)
    try {
      return await changes.run({ conn, bucket, intent })
    } finally {
      setBusy(false)
    }
  }
  const split = (entries: ObjectEntry[]) => ({
    keys: entries.filter((e) => !e.isFolder).map((e) => e.key),
    prefixes: entries.filter((e) => e.isFolder).map((e) => e.key),
  })

  const remove = (entries: ObjectEntry[]) => {
    if (entries.length === 0) return
    const { keys, prefixes } = split(entries)
    guard(
      () => void run({ type: 'delete', items: keys.map((key) => ({ key })), prefixes }),
      undefined,
      'object-edit',
    )
  }
  const createFolder = async () => {
    const clean = (newFolder ?? '').trim().replace(/^\/+|\/+$/g, '')
    if (!clean) return
    const before = choices.current
    const done = await run({ type: 'folder', prefix: `${prefix}${clean}/` })
    if (done?.status !== 'applied') return
    setNewFolder(null)
    if (placeRef.current === place && choices.current === before)
      cameFrom.current = `${prefix}${clean.split('/')[0]}/`
  }
  const startRename = (entry: ObjectEntry) => {
    const name = entry.key.replace(/\/$/, '').split('/').pop() ?? ''
    setRenaming({ key: entry.key, name })
  }
  const rename = async () => {
    if (!renaming || busy) return
    const { key } = renaming
    const name = renaming.name.trim()
    const folder = key.endsWith('/')
    const bare = key.replace(/\/$/, '')
    const old = bare.slice(bare.lastIndexOf('/') + 1)
    if (!name || name === old) return setRenaming(null)
    if (name.includes('/')) {
      return fail(zh ? '名称里不能有“/”。要换目录，请用“移动到…”。' : 'A name cannot contain "/".')
    }
    const next = `${bare.slice(0, bare.length - old.length)}${name}${folder ? '/' : ''}`
    const to = { destConnectionId: conn, destBucket: bucket }
    const before = choices.current
    const done = await run(
      folder
        ? { type: 'move', prefixes: [key], base: key, destPrefix: next, ...to }
        : { type: 'move', keys: [key], destKey: next, ...to },
    )
    if (done && done.status !== 'applied' && done.status !== 'applying') return
    setRenaming(null)
    if (done && placeRef.current === place && choices.current === before) cameFrom.current = next
  }
  const download = (entries: ObjectEntry[]) => {
    const [first] = entries
    if (!first) return
    if (entries.length === 1 && !first.isFolder) {
      void triggerSafeDownload(`/api/objects/download${qs({ conn, bucket, key: first.key })}`, {
        filename: first.name,
        onError: fail,
      })
      return
    }
    const here = prefix.replace(/\/$/, '').split('/').pop() || bucket
    const name = entries.length === 1 ? first.key.replace(/\/$/, '').split('/').pop()! : here
    void downloadZip({ conn, bucket, ...split(entries), base: prefix, name, lang }, fail).then(
      (made) => {
        if (!made) return
        const count = formatCount(made.objects)
        const bytes = formatBytes(made.bytes)
        notify.current(
          zh ? `正在下载 ${count} 个对象（${bytes}）` : `Downloading ${count} objects (${bytes})`,
        )
      },
    )
  }
  const scheme = uriSchemeOf(props.provider)
  const copyUris = (keys: string[]) =>
    void copyToClipboard(keys.map((k) => `${scheme}://${bucket}/${k}`).join('\n')).then((ok) =>
      notify.current(
        ok ? t(lang, 'copied') : zh ? '剪贴板写入失败' : 'Copy failed',
        ok ? 'ok' : 'err',
      ),
    )
  const ask = (entries: ObjectEntry[]) => {
    const names = entries
      .slice(0, 8)
      .map((e) => e.key)
      .join(', ')
    const where = `${scheme}://${bucket}/${prefix}`
    props.onAskCopilot(
      zh
        ? `看看我在 ${where} 选中的 ${entries.length} 项（${names}${entries.length > 8 ? ' 等' : ''}）：内容是什么，有没有问题，可以怎么处理？`
        : `Look at the ${entries.length} item(s) I selected in ${where} (${names}${entries.length > 8 ? ', …' : ''}): what are they, is anything wrong, and what could be done?`,
    )
  }

  const uploading = useRef(false)
  const uploadEntries = async (entries: Array<{ file: File; relPath: string }>) => {
    if (entries.length === 0) return
    if (uploading.current) {
      fail(zh ? '上一批还没有上传完，请稍后再试' : 'The last upload has not finished yet')
      return
    }
    const max = props.maxUploadBytes
    const fits = entries.filter(({ file, relPath }) => {
      if (!max || file.size <= max) return true
      const limit = formatBytes(max)
      fail(
        zh
          ? `${relPath}: 超出单文件上传上限 (${limit})，可通过 SAGENT_MAX_UPLOAD_BYTES 调整`
          : `${relPath}: exceeds the upload limit (${limit}; change it with SAGENT_MAX_UPLOAD_BYTES)`,
      )
      return false
    })
    if (fits.length === 0) return
    uploading.current = true
    let since = 0
    try {
      const results = await changes.upload(
        fits.map(({ file, relPath }) => ({
          conn,
          bucket,
          key: `${prefix}${relPath.replace(/^\/+/, '')}`,
          body: file,
          contentType: file.type,
        })),
        (p) => {
          if (!p.checking) since ||= Date.now()
          const seconds = (Date.now() - since) / 1000
          setUpload({ ...p, speed: seconds > 0.5 ? p.bytes / seconds : 0 })
        },
      )
      const done = fits.filter((_, i) => results[i]?.status === 'applied')
      const failed = fits.filter((_, i) => results[i]?.status !== 'applied')
      // All null means the person said no.
      if (failed.length > 0 && results.some(Boolean)) {
        const names = failed
          .slice(0, 3)
          .map((f) => f.relPath)
          .join(', ')
        fail(
          zh
            ? `已上传 ${done.length} 个，${failed.length} 个没有上传：${names}${failed.length > 3 ? ' 等' : ''}`
            : `Uploaded ${done.length}, not uploaded ${failed.length}: ${names}${failed.length > 3 ? ', …' : ''}`,
        )
      } else if (done.length > 0) {
        const what = done.length === 1 ? done[0]!.relPath : formatCount(done.length)
        props.onNotify(
          zh
            ? `已上传 ${what}${done.length > 1 ? ' 个对象' : ''}`
            : `Uploaded ${what}${done.length > 1 ? ' objects' : ''}`,
        )
      }
    } finally {
      uploading.current = false
      setUpload(null)
    }
  }
  const picked = (list: FileList | null) =>
    void uploadEntries(
      Array.from(list ?? []).map((file) => ({
        file,
        relPath: file.webkitRelativePath || file.name,
      })),
    )

  // ── Menus ────────────────────────────────────────────────────────────────────────────────
  const uploadItems: MenuItem[] = [
    { label: zh ? '上传文件…' : 'Upload files…', run: () => filesRef.current?.click() },
    { label: zh ? '上传目录…' : 'Upload a folder…', run: () => folderRef.current?.click() },
  ]
  const placeItems: MenuItem[] = [
    ...uploadItems,
    { label: zh ? '新建目录' : 'New folder', run: () => setNewFolder('') },
    {
      label: zh ? '刷新' : 'Refresh',
      hint: mod('R'),
      sep: true,
      run: reload,
    },
    {
      label: zh ? '把这里全部拷贝到…' : 'Copy everything here to…',
      run: () => props.onOpenTransfer({ move: false, keys: [], prefixes: [prefix] }),
    },
    {
      label: zh ? '拷贝此处的地址' : 'Copy the address of this place',
      run: () => copyUris([prefix]),
    },
    {
      label: zh ? '空间与成本' : 'Space and cost',
      run: () => props.onOpenInsights(prefix),
    },
    {
      label: zh ? '恢复已删除的文件…' : 'Restore deleted files…',
      run: props.onOpenDeleted,
    },
  ]
  const itemsFor = (entries: ObjectEntry[]): MenuItem[] => {
    const [first] = entries
    if (!first) return placeItems
    const { keys, prefixes } = split(entries)
    const n = entries.length
    const one = n === 1 ? first : null
    const file = one && !one.isFolder ? one : null
    const count = zh ? `${n} 项` : `${n} items`
    return [
      { label: zh ? '打开' : 'Open', hint: '↵', disabled: !one, run: () => open(first) },
      ...(file && isQueryableKey(file.key)
        ? [{ label: t(lang, 'sqlQuery'), run: () => open(file, 'sql') }]
        : []),
      { label: t(lang, 'download'), run: () => download(entries) },
      {
        label: zh ? '重命名' : 'Rename',
        hint: 'F2',
        sep: true,
        disabled: !one || busy,
        run: () => startRename(first),
      },
      {
        label: zh ? '移动到…' : 'Move to…',
        disabled: busy,
        run: () => props.onOpenTransfer({ move: true, keys, prefixes }),
      },
      {
        label: zh ? '拷贝到…' : 'Copy to…',
        disabled: busy,
        run: () => props.onOpenTransfer({ move: false, keys, prefixes }),
      },
      {
        label: zh ? '更改存储类型' : 'Change storage class',
        disabled:
          keys.length === 0 ||
          prefixes.length > 0 ||
          busy ||
          getStorageClassOptions(props.provider).length < 2,
        items: getStorageClassOptions(props.provider).map((sc) => ({
          label: classLabel(sc, lang),
          title: sc,
          run: () => void run({ type: 'storage_class', keys, storageClass: sc }),
        })),
      },
      {
        label: t(lang, 'copyUri'),
        hint: mod('C'),
        sep: true,
        run: () => copyUris(entries.map((e) => e.key)),
      },
      ...(file
        ? [
            {
              label: t(lang, 'presign'),
              run: () => {
                only(file.key)
                setInspector(true)
                setPresign({ key: file.key, nonce: Date.now() })
              },
            },
          ]
        : []),
      ...(one?.isFolder
        ? [
            {
              label: zh ? '空间与成本' : 'Space and cost',
              run: () => props.onOpenInsights(one.key),
            },
          ]
        : []),
      ...(shell.canAsk ? [{ label: t(lang, 'askAi'), run: () => ask(entries) }] : []),
      {
        label: `${t(lang, 'delete')}${n > 1 ? ` ${count}` : ''}…`,
        hint: IS_MAC ? '⌘⌫' : 'Del',
        sep: true,
        disabled: busy,
        run: () => remove(entries),
      },
    ]
  }
  const below = (e: React.MouseEvent<HTMLElement>, items: MenuItem[]) => {
    const box = e.currentTarget.getBoundingClientRect()
    setMenu({ x: box.left, y: box.bottom + 4, items })
  }

  // ── Keyboard ─────────────────────────────────────────────────────────────────────────────
  const focusSearch = () => {
    setSearchOpen(true)
    setTimeout(() => {
      const box = [...document.querySelectorAll<HTMLInputElement>('[data-file-search]')].find(
        (el) => el.offsetParent !== null,
      )
      box?.focus()
      box?.select()
    })
  }
  const onKey = (e: KeyboardEvent) => {
    // An open menu takes the keys itself.
    if (props.modalOpen || !shown || menu || isComposing(e)) return
    const cmd = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey
    const bare = !e.metaKey && !e.ctrlKey && !e.altKey
    const letter = e.key.toLowerCase()
    if (cmd && letter === 'f') {
      e.preventDefault()
      return focusSearch()
    }
    const target = e.target as HTMLElement | null
    if (isTyping(target) || target?.closest('[role="dialog"]')) return
    const beside = target?.closest('[data-inspector-panel], [data-agent-panel], aside')
    const stop = (act: () => void) => {
      e.preventDefault()
      act()
    }
    if (e.key === 'Escape') {
      if (expanded) return stop(() => setExpanded(false))
      if (beside) return stop(() => scrollRef.current?.focus())
      if (search || searching || filter) return stop(() => changeFilter(''))
      if (selectedKeys.length > 0) return stop(() => choose([], null))
      return
    }
    if (beside) return
    // Text that is marked in a panel beside the list is what these are about then.
    const marked = window.getSelection()?.toString()
    if (cmd && letter === 'a' && !marked) {
      return stop(() => {
        scrollRef.current?.focus()
        choose(
          rows.map((r) => r.key),
          lead ?? rows[0]?.key ?? null,
        )
      })
    }
    if (cmd && letter === 'c' && !marked && chosen.length > 0) {
      return stop(() => copyUris(chosen.map((c) => c.key)))
    }
    if (e.key === 'Delete' || (IS_MAC && cmd && e.key === 'Backspace')) {
      if (!hasKeys) return
      if (chosen.length > 0 && !e.repeat) stop(() => remove(chosen))
      return
    }
    const focused = rows[at]
    if (e.key === 'F2' && focused) return stop(() => startRename(focused))
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      const row = scrollRef.current?.querySelector(`[data-row="${at}"]`)
      const box = (row ?? scrollRef.current)?.getBoundingClientRect()
      if (box) {
        stop(() =>
          setMenu({
            x: box.left + 40,
            y: row ? box.bottom : box.top + 40,
            items: itemsFor(chosen),
          }),
        )
      }
      return
    }
    // ⌘↑ and ⌘↓ go out of and into a folder on a Mac.
    if (IS_MAC && cmd && e.key === 'ArrowUp') return stop(goUp)
    if (IS_MAC && cmd && e.key === 'ArrowDown' && focused) return stop(() => open(focused))
    if (!bare) return
    const button = target?.closest('button, a, input, [role="button"]')
    const screen = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 0) / ROW) - 1)
    const to = {
      ArrowDown: at + 1,
      ArrowUp: at < 0 ? rows.length - 1 : at - 1,
      PageDown: at + screen,
      PageUp: at - screen,
      Home: 0,
      End: rows.length - 1,
    }[e.key]
    if (to !== undefined) {
      return stop(() => {
        if (button) scrollRef.current?.focus()
        moveTo(to, e.shiftKey)
      })
    }
    if (button) return
    if (e.key === 'Enter' && focused) return stop(() => open(focused))
    if (e.key === ' ' && (Date.now() - typed.current.at > 800 || !typed.current.text)) {
      return stop(() => setInspector(!inspectorOpen))
    }
    if (e.key === 'Backspace' && prefix) return stop(goUp)
    if (e.key === '/') return stop(focusSearch)
    if (e.key.length === 1) {
      // Typing goes to the first name that starts like this; repeating one letter cycles matches.
      const now = Date.now()
      const char = letter.normalize('NFC')
      const fresh = now - typed.current.at >= 800
      const cycle = !fresh && typed.current.text === char
      const text = fresh || cycle ? char : typed.current.text + char
      typed.current = { text, at: now }
      const matches = (r: ObjectEntry) => r.name.normalize('NFC').toLowerCase().startsWith(text)
      const start = cycle && at >= 0 ? (at + 1) % Math.max(1, rows.length) : 0
      let found = -1
      for (let off = 0; off < rows.length; off++) {
        const idx = (start + off) % rows.length
        if (matches(rows[idx]!)) {
          found = idx
          break
        }
      }
      if (found >= 0) stop(() => moveTo(found, false))
    }
  }
  const commands: FileCommands = {
    find: focusSearch,
    inspector: () => setInspector(!inspectorOpen),
    'select-all': () =>
      choose(
        rows.map((r) => r.key),
        lead ?? rows[0]?.key ?? null,
      ),
    ...(!busy && { upload: () => filesRef.current?.click(), 'new-folder': () => setNewFolder('') }),
    ...(chosen.length > 0 && { download: () => download(chosen) }),
    ...(chosen.length > 0 && !busy && { delete: () => remove(chosen) }),
    ...(prefix && { up: goUp }),
  }
  props.commands.current = shown ? commands : {}
  // The menu of the desktop app shows what can be done now.
  const can = shown ? Object.keys(commands).sort().join() : ''
  const { onCommands } = props
  useEffect(() => {
    onCommands(can, inspectorOpen)
    return () => onCommands('', false)
  }, [can, inspectorOpen, onCommands])
  const keyRef = useRef(onKey)
  keyRef.current = onKey
  useEffect(() => {
    const handle = (e: KeyboardEvent) => keyRef.current(e)
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])

  const resize = (e: React.PointerEvent<HTMLDivElement>) => {
    const from = e.clientX + inspectorWidth
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const most = (el.parentElement?.clientWidth ?? window.innerWidth) - 260
    el.onpointermove = (ev) =>
      setInspectorWidth(Math.max(INSPECTOR.min, Math.min(most, from - ev.clientX)))
    el.onpointerup = () => {
      el.onpointermove = null
      el.onpointerup = null
    }
  }

  // ── What it looks like ───────────────────────────────────────────────────────────────────
  // Empty segments are real: "a//b/" is not "a/b/".
  const segments = prefix.split('/').slice(0, -1)
  const crumbs = [
    { label: bucket, to: '' },
    ...segments.map((seg, i) => ({
      label: seg || (zh ? '(空)' : '(empty)'),
      to: `${segments.slice(0, i + 1).join('/')}/`,
    })),
  ]
  const isLake = page?.folders.some((f) => f.name === '_delta_log' || f.name === 'metadata')
  const partial = Boolean(page?.truncated) && !search

  const searchField = (className: string) => (
    <div className={`field items-center gap-1.5 ${className}`}>
      <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
      <input
        data-file-search
        value={filter}
        onChange={(e) => changeFilter(e.target.value)}
        onKeyDown={(e) => {
          if (isComposing(e.nativeEvent)) return
          if (e.key === 'Enter') {
            e.preventDefault()
            void runSearch(filter)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            if (filter) changeFilter('')
            else {
              setSearchOpen(false)
              scrollRef.current?.focus()
            }
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            scrollRef.current?.focus()
            moveTo(0, false)
          }
        }}
        placeholder={zh ? '搜索' : 'Search'}
        aria-label={zh ? '搜索对象' : 'Search objects'}
        title={
          zh
            ? '输入时筛选已载入的，按回车搜索这里和所有子目录'
            : 'Filters what is loaded. Enter searches here and in all folders below.'
        }
        className="min-w-0 flex-1 bg-transparent outline-none"
      />
      {filter && (
        <button
          type="button"
          onClick={() => changeFilter('')}
          aria-label={zh ? '清除搜索' : 'Clear the search'}
          className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )

  const grid =
    'grid grid-cols-[minmax(0,1fr)_76px] items-center gap-x-4 @md:grid-cols-[minmax(0,1fr)_84px_104px] @xl:grid-cols-[minmax(0,1fr)_84px_96px_136px]'
  const column = (key: SortKey, label: string, className = '') => (
    <button
      type="button"
      role="columnheader"
      aria-sort={sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      onClick={() => {
        if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
        else {
          setSortKey(key)
          setSortDir(key === 'size' || key === 'modified' ? 'desc' : 'asc')
        }
      }}
      className={`flex h-7 items-center gap-1 hover:text-[var(--text-primary)] ${className}`}
    >
      {label}
      {sortKey === key &&
        (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
    </button>
  )
  const empty = (text: string, action?: ReactNode) => (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-[var(--text-muted)]">
      <div className="max-w-md break-words">{text}</div>
      {action}
    </div>
  )

  const count = search
    ? zh
      ? `找到 ${formatCount(search.objects.length)} 个，已搜索 ${formatCount(search.scanned)} 个对象${search.truncated ? '（没有搜完）' : ''}`
      : `${formatCount(search.objects.length)} found in ${formatCount(search.scanned)} objects${search.truncated ? ' (not all)' : ''}`
    : page
      ? `${formatCount(rows.length)}${partial ? '+' : ''} ${zh ? '项' : 'items'}`
      : ''
  const picks = `${zh ? '已选' : 'Selected'} ${formatCount(chosen.length)}${
    chosen.some((e) => !e.isFolder)
      ? `${zh ? '，' : ', '}${formatBytes(chosenBytes)}${chosen.some((e) => e.isFolder) ? (zh ? '（不含目录）' : ' (without folders)') : ''}`
      : ''
  }`
  const cut =
    partial && (sortKey !== 'name' || sortDir === 'desc')
      ? zh
        ? '只排了已载入的部分，向下滚动会继续载入'
        : 'Only what is loaded is sorted. Scroll down to load more.'
      : partial && filter.trim()
        ? zh
          ? '只筛选了已载入的部分，按回车搜索全部'
          : 'Only what is loaded is filtered. Press Enter to search everything.'
        : partial && chosen.length > 1 && chosen.length === rows.length
          ? zh
            ? '只选了已载入的部分'
            : 'Only what is loaded is selected'
          : ''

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
              fail(
                zh
                  ? `${unreadable.length} 项无法读取，没有上传：${names}`
                  : `Could not read ${unreadable.length}, not uploaded: ${names}`,
              )
            }
            void uploadEntries(entries)
          })
          .catch((err) => fail(messageOf(err)))
      }}
    >
      <Toolbar
        tabs
        title={
          <div className="flex min-w-0 items-center overflow-hidden whitespace-nowrap">
            {crumbs.map((c, i) => (
              <span
                key={c.to}
                // The folder that is open stays readable longest.
                className={`flex min-w-0 items-center ${i === crumbs.length - 1 ? 'shrink' : 'shrink-[20]'}`}
              >
                {i > 0 && (
                  <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-60" />
                )}
                <button
                  type="button"
                  title={c.label}
                  aria-current={i === crumbs.length - 1 ? 'location' : undefined}
                  onClick={() => goTo(c.to)}
                  className={`min-w-0 truncate rounded px-1 py-0.5 hover:bg-[var(--bg-hover)] ${
                    i === crumbs.length - 1 ? 'font-semibold' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {c.label}
                </button>
              </span>
            ))}
          </div>
        }
      >
        <button
          type="button"
          onClick={(e) => below(e, uploadItems)}
          title={t(lang, 'upload')}
          aria-label={t(lang, 'upload')}
          aria-haspopup="menu"
          className="icon-btn"
        >
          <Upload className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => setNewFolder('')}
          title={t(lang, 'newFolder')}
          aria-label={t(lang, 'newFolder')}
          className="icon-btn hidden @3xl/bar:inline-flex"
        >
          <FolderPlus className="h-4 w-4" />
        </button>
        <button
          type="button"
          disabled={chosen.length === 0}
          onClick={() => download(chosen)}
          title={t(lang, 'download')}
          aria-label={t(lang, 'download')}
          className="icon-btn hidden @3xl/bar:inline-flex"
        >
          <Download className="h-4 w-4" />
        </button>
        <button
          type="button"
          disabled={chosen.length === 0 || busy}
          onClick={() => remove(chosen)}
          title={t(lang, 'delete')}
          aria-label={t(lang, 'delete')}
          className="icon-btn hidden @3xl/bar:inline-flex"
        >
          <Trash2 className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={(e) => {
            if (chosen.length === 0) return below(e, placeItems)
            const chosenItems = itemsFor(chosen)
            const seen = new Set(chosenItems.map((m) => m.label))
            const extra = placeItems
              .filter((m) => !seen.has(m.label))
              .map((m, i) => ({ ...m, sep: i === 0 }))
            below(e, [...chosenItems, ...extra])
          }}
          title={zh ? '更多操作' : 'More actions'}
          aria-label={zh ? '更多操作' : 'More actions'}
          aria-haspopup="menu"
          className="icon-btn"
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
        {searchField('hidden w-28 @4xl/bar:flex @5xl/bar:w-40')}
        <button
          type="button"
          onClick={() => (searchOpen ? setSearchOpen(false) : focusSearch())}
          aria-pressed={searchOpen}
          title={zh ? '搜索' : 'Search'}
          aria-label={zh ? '搜索' : 'Search'}
          className="icon-btn @4xl/bar:hidden"
        >
          <Search className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => setInspector(!inspectorOpen)}
          aria-pressed={inspectorOpen}
          title={zh ? '预览栏（空格）' : 'Preview panel (Space)'}
          aria-label={zh ? '预览栏' : 'Preview panel'}
          className="icon-btn max-sm:hidden"
        >
          <PanelRight className="h-4 w-4" />
        </button>
      </Toolbar>
      <input
        ref={filesRef}
        data-testid="upload-files"
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          picked(e.target.files)
          e.target.value = ''
        }}
      />
      <input
        ref={folderRef}
        data-testid="upload-folder"
        type="file"
        multiple
        className="hidden"
        {...{ webkitdirectory: '' }}
        onChange={(e) => {
          picked(e.target.files)
          e.target.value = ''
        }}
      />

      <div className="@container/main flex min-h-0 flex-1 flex-col">
        {searchOpen && (
          <div
            className="border-b px-3 py-2 @4xl/main:hidden"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {searchField('flex')}
          </div>
        )}
        {search?.truncated && search.coverage && (
          <div
            data-testid="search-coverage"
            className="border-b px-4 py-1.5 text-[11px] break-words text-[var(--text-secondary)]"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {serverText(search.coverage)}
          </div>
        )}
        <div className="relative flex min-h-0 flex-1">
          <div className="@container flex min-w-0 flex-1 flex-col">
            <div
              role="row"
              className={`chrome ${grid} shrink-0 border-b px-4 text-[11px]`}
              style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
            >
              {column('name', t(lang, 'colName'))}
              {column('size', t(lang, 'colSize'), 'justify-end')}
              {column('class', t(lang, 'colClass'), 'hidden @md:flex')}
              {column('modified', t(lang, 'colModified'), 'hidden @xl:flex')}
            </div>
            <div
              ref={scrollRef}
              role="grid"
              aria-multiselectable="true"
              aria-label={zh ? '文件列表' : 'Files'}
              tabIndex={0}
              data-autofocus-list
              onScroll={(e) => {
                if (shown && !search) rememberScroll(place, e.currentTarget.scrollTop)
              }}
              onMouseDown={(e) => {
                if (e.button === 0 && !(e.target as HTMLElement).closest('[data-row]')) {
                  setNewFolder(null)
                  choose([], null)
                }
              }}
              onContextMenu={(e) => {
                if ((e.target as HTMLElement).closest('[data-row]')) return
                e.preventDefault()
                setMenu({ ...menuPoint(e), items: placeItems })
              }}
              className="min-h-0 flex-1 overflow-y-auto px-2 pb-7 outline-none select-none"
            >
              {newFolder !== null && (
                <div className="flex h-7 items-center gap-2 px-2">
                  <Folder className="h-4 w-4 shrink-0 text-[var(--accent-text)]" />
                  <input
                    autoFocus
                    value={newFolder}
                    readOnly={busy}
                    onChange={(e) => setNewFolder(e.target.value)}
                    onKeyDown={(e) => {
                      if (isComposing(e.nativeEvent)) return
                      if (e.key === 'Enter') void createFolder()
                      else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        setNewFolder(null)
                      }
                    }}
                    onMouseDown={(e) => e.stopPropagation()}
                    placeholder={zh ? '目录名，回车创建' : 'Folder name, Enter creates it'}
                    aria-label={zh ? '新目录名' : 'Name of the new folder'}
                    className="field h-6 min-w-0 flex-1"
                  />
                </div>
              )}
              {error ? (
                empty(
                  error,
                  <button type="button" onClick={() => void load(place)} className="btn">
                    {zh ? '重试' : 'Retry'}
                  </button>,
                )
              ) : !page ? (
                <div className="animate-pulse" aria-hidden="true">
                  {Array.from({ length: 12 }, (_, i) => (
                    <div key={i} className="flex h-7 items-center gap-2 px-2">
                      <div className="h-4 w-4 rounded bg-current opacity-5" />
                      <div
                        className="h-3 rounded bg-current opacity-5"
                        style={{ width: 120 + ((i * 37) % 110) }}
                      />
                    </div>
                  ))}
                </div>
              ) : rows.length === 0 ? (
                search ? (
                  empty(zh ? '没有找到' : 'Nothing found')
                ) : filter.trim() ? (
                  empty(
                    zh ? '已载入的对象里没有匹配的。' : 'No match in what is loaded.',
                    <button type="button" onClick={() => void runSearch(filter)} className="btn">
                      {zh ? '搜索这里和所有子目录' : 'Search here and in all folders below'}
                    </button>,
                  )
                ) : checking ? null : newFolder !== null ? null : (
                  empty(
                    prefix
                      ? zh
                        ? '这个目录是空的。把文件或目录拖进来就会上传。'
                        : 'This folder is empty. Drop files or folders here to upload them.'
                      : zh
                        ? '这个桶是空的。把文件或目录拖进来就会上传。'
                        : 'This bucket is empty. Drop files or folders here to upload them.',
                    <button type="button" onClick={(e) => below(e, uploadItems)} className="btn">
                      {t(lang, 'upload')}…
                    </button>,
                  )
                )
              ) : (
                <div className="relative" style={{ height: virtual.getTotalSize() }}>
                  {virtual.getVirtualItems().map((v) => {
                    const entry = rows[v.index]!
                    const on = selected.has(entry.key)
                    const before = on && selected.has(rows[v.index - 1]?.key ?? '')
                    const after = on && selected.has(rows[v.index + 1]?.key ?? '')
                    const edit = renaming?.key === entry.key ? renaming : null
                    return (
                      <div
                        key={entry.key}
                        data-row={v.index}
                        role="row"
                        aria-selected={on}
                        style={{ height: ROW, transform: `translateY(${v.start}px)` }}
                        className={`absolute inset-x-0 top-0 px-2 ${grid} ${
                          before ? '' : 'rounded-t-lg'
                        } ${after ? '' : 'rounded-b-lg'} ${
                          on
                            ? hasKeys
                              ? 'row-selected'
                              : 'row-selected-away'
                            : 'hover:bg-[var(--bg-hover)]'
                        }`}
                        onMouseDown={(e) => {
                          if (e.button !== 0 || edit) return
                          e.preventDefault()
                          scrollRef.current?.focus({ preventScroll: true })
                          if (renaming) setRenaming(null)
                          if (e.shiftKey) return extendTo(v.index)
                          if (e.metaKey || e.ctrlKey) return toggle(entry.key)
                          if (entry.isFolder) readEarly({ conn, bucket, prefix: entry.key })
                          only(entry.key)
                        }}
                        onClick={(e) => {
                          // There is no double tap on a phone.
                          if (edit || window.innerWidth >= 640) return
                          if (!e.shiftKey && !e.metaKey && !e.ctrlKey) open(entry)
                        }}
                        onDoubleClick={() => {
                          if (!edit) open(entry)
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          const about = on ? chosen : [entry]
                          const show = { ...menuPoint(e), items: itemsFor(about) }
                          if (on) setMenu(show)
                          else only(entry.key, 0, () => setMenu(show))
                        }}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FileIcon entry={entry} />
                          {edit ? (
                            <input
                              autoFocus
                              value={edit.name}
                              readOnly={busy}
                              aria-label={zh ? '新名称' : 'New name'}
                              onFocus={(e) => {
                                const dot = entry.isFolder ? -1 : edit.name.lastIndexOf('.')
                                e.target.setSelectionRange(0, dot > 0 ? dot : edit.name.length)
                              }}
                              onChange={(e) =>
                                setRenaming({ key: entry.key, name: e.target.value })
                              }
                              onKeyDown={(e) => {
                                if (isComposing(e.nativeEvent)) return
                                if (e.key === 'Enter') void rename()
                                else if (e.key === 'Escape') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  setRenaming(null)
                                }
                              }}
                              onBlur={() => {
                                if (!busy) setRenaming(null)
                              }}
                              className="h-6 min-w-0 flex-1 rounded border border-[var(--accent)] bg-[var(--bg-panel)] px-1.5 !text-[var(--text-primary)] outline-none"
                            />
                          ) : (
                            <span className="truncate" title={entry.name}>
                              {entry.name || (zh ? '(空名称)' : '(empty name)')}
                            </span>
                          )}
                        </div>
                        <span className="text-right text-[var(--text-secondary)]">
                          {entry.isFolder ? '—' : formatBytes(entry.size)}
                        </span>
                        <span
                          className="hidden truncate text-[var(--text-secondary)] @md:block"
                          title={entry.storageClass}
                        >
                          {classLabel(entry.storageClass, lang)}
                        </span>
                        <span className="hidden truncate text-[var(--text-secondary)] @xl:block">
                          {entry.isFolder ? '—' : formatDateTime(entry.lastModified)}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {inspectorOpen && (
            <>
              <div
                onPointerDown={resize}
                title={zh ? '拖动调整宽度' : 'Drag to change the width'}
                className="relative z-10 -mr-1 hidden w-1 shrink-0 cursor-col-resize sm:block"
              />
              <section
                data-inspector-panel
                aria-label={zh ? '预览' : 'Preview'}
                style={
                  {
                    '--w': `min(${inspectorWidth}px, 60%)`,
                    borderColor: 'var(--border-subtle)',
                  } as CSSProperties
                }
                className={`flex min-w-0 shrink-0 flex-col overflow-hidden border-l bg-[var(--bg-canvas)] ${
                  expanded ? 'absolute inset-0 z-20 border-l-0' : 'w-[var(--w)] max-sm:hidden'
                }`}
              >
                {chosen.length > 1 && (
                  <div
                    data-testid="selection-summary"
                    className="shrink-0 border-b px-4 py-3"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="text-base font-semibold">
                      {zh ? `已选 ${chosen.length} 项` : `${chosen.length} items selected`}
                    </div>
                    <div className="text-[var(--text-muted)]">
                      {formatBytes(chosenBytes)}
                      {chosen.some((e) => e.isFolder) &&
                        (zh ? '，不含目录里的内容' : ', without what is in the folders')}
                    </div>
                  </div>
                )}
                {inspected ? (
                  <ObjectInspector
                    lang={lang}
                    conn={conn}
                    provider={props.provider}
                    bucket={bucket}
                    objectKey={inspected}
                    initialTab={inspectorTab}
                    initialSql={inspectorSql}
                    presignRequest={presign}
                    expanded={expanded}
                    canAsk={shell.canAsk}
                    onToggleExpanded={() => setExpanded((v) => !v)}
                    onClose={() =>
                      window.innerWidth < 640
                        ? guard(() => setExpanded(false), undefined, 'object-edit')
                        : setInspector(false)
                    }
                    onDownload={() => {
                      const hit = rows[indexOf.get(inspected) ?? -1]
                      download(
                        hit
                          ? [hit]
                          : [
                              {
                                key: inspected,
                                name: inspected.split('/').pop() || inspected,
                                isFolder: false,
                                size: 0,
                              },
                            ],
                      )
                    }}
                    onNotify={props.onNotify}
                    refreshNonce={listedNonce}
                  />
                ) : rows[at]?.isFolder ? (
                  <div className="space-y-3 p-4">
                    <div className="text-base font-semibold break-all">{rows[at]!.name}</div>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" onClick={() => open(rows[at]!)} className="btn">
                        {zh ? '打开' : 'Open'}
                      </button>
                      <button type="button" onClick={() => download(chosen)} className="btn">
                        {t(lang, 'download')}
                      </button>
                      <button
                        type="button"
                        onClick={() => props.onOpenInsights(rows[at]!.key)}
                        className="btn"
                      >
                        {zh ? '空间与成本' : 'Space and cost'}
                      </button>
                    </div>
                  </div>
                ) : (
                  empty(zh ? '选中一个文件，在这里预览' : 'Select a file to preview it here')
                )}
              </section>
            </>
          )}
          {dragOver && (
            <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center border-2 border-[var(--accent)] bg-[var(--accent-soft)]">
              <div className="surface-float rounded-lg px-4 py-2">
                {t(lang, 'dropToUpload')} {bucket}/{prefix}
              </div>
            </div>
          )}
        </div>
      </div>

      <StatusBar>
        <span data-testid="list-count">{chosen.length > 0 ? `${picks} / ${count}` : count}</span>
        {searching && (
          <>
            <span>{zh ? '正在搜索…' : 'Searching…'}</span>
            <button type="button" onClick={stopSearch} className="link">
              {t(lang, 'cancel')}
            </button>
          </>
        )}
        {cut && <span className="truncate">{cut}</span>}
        {loadingMore && <span>{zh ? '正在载入更多…' : 'Loading more…'}</span>}
        {moreFailed && !loadingMore && (
          <button type="button" className="underline" onClick={() => void loadMore()}>
            {zh ? '没有载入完，重试' : 'Not everything was loaded. Retry'}
          </button>
        )}
        {checking && page && (
          <span data-testid="list-checking">{zh ? '正在核对…' : 'Checking…'}</span>
        )}
        {isLake && !search && (
          <button type="button" onClick={props.onOpenLakehouse} className="link">
            {zh ? '这是一张数据湖表，查看结构' : 'This is a lakehouse table. Look at it.'}
          </button>
        )}
        {upload && (
          <span data-testid="upload-progress" className="ml-auto flex items-center gap-2">
            <progress
              max={Math.max(1, upload.totalBytes)}
              value={upload.checking ? undefined : upload.bytes}
              className="h-1 w-24 accent-[var(--accent)]"
            />
            {upload.checking
              ? zh
                ? `正在核对 ${upload.done} / ${upload.total}`
                : `Checking ${upload.done} / ${upload.total}`
              : [
                  `${zh ? '上传' : 'Uploading'} ${upload.done} / ${upload.total}`,
                  upload.speed > 0 && `${formatBytes(upload.speed)}/s`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
          </span>
        )}
      </StatusBar>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={zh ? '对象操作' : 'Object actions'}
          items={menu.items}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  )
}
