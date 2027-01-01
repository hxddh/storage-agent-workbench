import {
  ArrowUpCircle,
  ChevronRight,
  Database,
  History,
  House,
  MoreHorizontal,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Settings,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { copyToClipboard } from '../api'
import { type Lang, t } from '../i18n'
import { mod, uriSchemeOf } from '../platform'
import type { ActiveTab, BucketInfo, ConnectionSummary } from '../types'
import { ContextMenu, type MenuItem, menuPoint } from './ContextMenu'

const PROVIDER: Record<string, string> = {
  aws: 'AWS',
  oss: 'OSS',
  cos: 'COS',
  bos: 'BOS',
  r2: 'R2',
  minio: 'MinIO',
  's3-compatible': 'S3',
}

/** One line of the list, as high as a row everywhere else. */
const item = (active: boolean) =>
  `flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left ${
    active ? 'bg-[var(--bg-selected)] font-medium' : 'hover:bg-[var(--bg-hover)]'
  }`
const icon = (active: boolean) =>
  `h-4 w-4 shrink-0 ${active ? 'text-[var(--accent-text)]' : 'text-[var(--text-muted)]'}`

export function Sidebar(props: {
  lang: Lang
  /** The window buttons of a Mac are at the top of it. */
  underWindowButtons: boolean
  activeTab: ActiveTab
  connections: ConnectionSummary[]
  bucketsByConn: Record<string, BucketInfo[]>
  loadingConn: Record<string, boolean>
  /** Why the buckets of a connection could not be listed. */
  connErrors: Record<string, string>
  /** An older version's data folder, when its connections have to be added again. */
  legacyHome?: string
  expandedConns: Record<string, boolean>
  activeConn: string
  activeBucket: string
  pendingChanges: number
  version: string
  availableUpdate?: { version: string; url: string } | null
  onHome: () => void
  onCollapse: () => void
  onOpenPalette: () => void
  onOpenChanges: () => void
  onToggleConn: (connId: string) => void
  onRefreshConn: (connId: string) => void
  onCheckConn: (connId: string) => void
  onCreateBucket: (connId: string, name: string) => Promise<boolean>
  /** Without a view, the one that is open shows it. */
  onSelectBucket: (connId: string, bucket: string, tab?: ActiveTab) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
  onDeleteConn: (connId: string) => void
  onSetDefaultConn: (connId: string) => void
  onOpenConnect: (tab?: 'new' | 'discover') => void
  onOpenSettings: () => void
}) {
  /** The open bucket is in sight, also when it was opened somewhere else. */
  const activeRef = useRef<HTMLButtonElement>(null)
  const listed = Boolean(
    props.expandedConns[props.activeConn] && props.bucketsByConn[props.activeConn]?.length,
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are what moves it
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [props.activeConn, props.activeBucket, listed])
  const [creatingFor, setCreatingFor] = useState<string | null>(null)
  const [newBucketName, setNewBucketName] = useState('')
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [confirmDeleteConnId, setConfirmDeleteConnId] = useState<string | null>(null)
  /** Without a bucket it is the menu of the connection. */
  const [menu, setMenu] = useState<{
    x: number
    y: number
    conn: ConnectionSummary
    bucket?: string
  } | null>(null)
  const zh = props.lang === 'zh'
  const saved = props.connections.filter((c) => !c.builtIn)

  const setDefault = zh ? '设为默认连接' : 'Make this the default connection'

  const connItems = (conn: ConnectionSummary): MenuItem[] => [
    {
      label: t(props.lang, 'newBucket'),
      run: () => {
        setCreatingFor(conn.id)
        setNewBucketName('')
      },
    },
    { label: t(props.lang, 'refresh'), run: () => props.onRefreshConn(conn.id) },
    ...(conn.builtIn
      ? []
      : [
          {
            label: setDefault,
            disabled: conn.isDefault,
            run: () => props.onSetDefaultConn(conn.id),
          },
          {
            label: zh ? '连接体检' : 'Check this connection',
            run: () => props.onCheckConn(conn.id),
          },
          {
            label: t(props.lang, 'removeConn'),
            sep: true,
            run: () => setConfirmDeleteConnId(conn.id),
          },
        ]),
  ]
  const bucketItems = (conn: ConnectionSummary, bucket: string): MenuItem[] => [
    ...(['objects', 'insights', 'governance'] as const).map((tab) => ({
      label: `${zh ? '打开' : 'Open in '}${t(props.lang, tab)}`,
      run: () => props.onSelectBucket(conn.id, bucket, tab),
    })),
    {
      label: t(props.lang, 'copyUri'),
      run: () =>
        void copyToClipboard(`${uriSchemeOf(conn.provider)}://${bucket}/`).then((ok) =>
          props.onNotify(
            ok ? t(props.lang, 'copied') : zh ? '剪贴板写入失败' : 'Copy failed',
            ok ? 'ok' : 'err',
          ),
        ),
    },
  ]

  const submitCreateBucket = async (connId: string) => {
    const trimmed = newBucketName.trim()
    if (!trimmed || creatingBusy) return
    setCreatingBusy(true)
    try {
      const ok = await props.onCreateBucket(connId, trimmed)
      if (ok) {
        setCreatingFor(null)
        setNewBucketName('')
      }
    } finally {
      setCreatingBusy(false)
    }
  }

  return (
    <aside className="chrome flex h-full w-full shrink-0 flex-col">
      <div
        data-tauri-drag-region="deep"
        className={`flex h-[52px] shrink-0 items-center gap-1 pr-2 ${
          props.underWindowButtons ? 'pl-[calc(76px/var(--desktop-zoom,1))]' : 'pl-4'
        }`}
      >
        <span className="min-w-0 flex-1 truncate font-semibold">
          {props.underWindowButtons ? '' : 'Storage Agent'}
        </span>
        <button
          type="button"
          onClick={props.onOpenPalette}
          title={`${t(props.lang, 'commandHint')} (${mod('K')})`}
          aria-label={t(props.lang, 'commandHint')}
          className="icon-btn"
        >
          <Search className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={props.onCollapse}
          title={`${t(props.lang, 'toggleSidebar')} (${mod('B')})`}
          className="icon-btn"
        >
          <PanelLeft className="h-4 w-4" />
        </button>
      </div>

      <nav className="px-2" aria-label={t(props.lang, 'home')}>
        <button
          type="button"
          onClick={props.onHome}
          aria-current={props.activeTab === 'home' ? 'page' : undefined}
          className={item(props.activeTab === 'home')}
        >
          <House className={icon(props.activeTab === 'home')} />
          {t(props.lang, 'home')}
        </button>
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {props.connections.map((conn) => {
          const expanded = Boolean(props.expandedConns[conn.id])
          const buckets = props.bucketsByConn[conn.id] || []
          const loading = Boolean(props.loadingConn[conn.id])
          return (
            <section key={conn.id} aria-label={conn.name}>
              <div
                onContextMenu={(e) => {
                  e.preventDefault()
                  setMenu({ ...menuPoint(e), conn })
                }}
                className="group sticky top-0 z-10 flex h-8 items-center gap-1 bg-[var(--bg-sidebar)] pt-2 text-[11px] font-semibold"
                style={{ color: 'var(--text-muted)' }}
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  title={conn.name}
                  onClick={() => {
                    setConfirmDeleteConnId(null)
                    props.onToggleConn(conn.id)
                  }}
                  className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded px-1 text-left"
                >
                  <ChevronRight
                    className={`h-3 w-3 shrink-0 opacity-60 ${expanded ? 'rotate-90' : ''}`}
                  />
                  <span className="truncate">{conn.name}</span>
                  <span className="shrink-0 font-normal">
                    {conn.builtIn
                      ? zh
                        ? '演示'
                        : 'demo'
                      : [
                          PROVIDER[conn.provider],
                          conn.isDefault && saved.length > 1 && (zh ? '默认' : 'default'),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                  </span>
                </button>
                {loading && <RefreshCw className="h-3 w-3 animate-spin" />}
                <button
                  type="button"
                  aria-haspopup="menu"
                  title={zh ? '连接操作' : 'Connection actions'}
                  aria-label={`${zh ? '连接操作' : 'Connection actions'}: ${conn.name}`}
                  onClick={(e) => {
                    const box = e.currentTarget.getBoundingClientRect()
                    setMenu({ x: box.left, y: box.bottom + 2, conn })
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)] md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              </div>

              {confirmDeleteConnId === conn.id && (
                <div className="space-y-2 px-2 pb-2 text-[11px]">
                  <div>
                    {zh
                      ? '只移除这里保存的连接，云上的数据不受影响。'
                      : 'This removes the saved connection only. Nothing in the cloud changes.'}
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDeleteConnId(null)
                        props.onDeleteConn(conn.id)
                      }}
                      className="btn-danger"
                    >
                      {zh ? '移除' : 'Remove'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteConnId(null)}
                      className="btn"
                    >
                      {t(props.lang, 'cancel')}
                    </button>
                  </div>
                </div>
              )}

              {creatingFor === conn.id && (
                <div className="flex gap-2 px-2 pb-1">
                  <input
                    autoFocus
                    value={newBucketName}
                    onChange={(e) => setNewBucketName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return
                      if (e.key === 'Enter') void submitCreateBucket(conn.id)
                      else if (e.key === 'Escape') {
                        e.preventDefault()
                        setCreatingFor(null)
                      }
                    }}
                    placeholder={zh ? '输入新桶名称' : 'new-bucket-name'}
                    aria-label={zh ? '新桶名称' : 'Name of the new bucket'}
                    className="field min-w-0 flex-1"
                  />
                  <button
                    type="button"
                    disabled={creatingBusy}
                    onClick={() => void submitCreateBucket(conn.id)}
                    className="btn-primary"
                  >
                    {zh ? '创建' : 'Create'}
                  </button>
                </div>
              )}

              {expanded &&
                (loading && buckets.length === 0 ? (
                  <div className="space-y-3 px-3 py-2">
                    <div className="h-3 w-32 animate-pulse rounded bg-current opacity-10" />
                    <div className="h-3 w-24 animate-pulse rounded bg-current opacity-10" />
                  </div>
                ) : props.connErrors[conn.id] ? (
                  <div
                    data-testid={`conn-error-${conn.id}`}
                    className="space-y-1 px-3 py-1 text-[11px] text-rose-700 dark:text-rose-300"
                  >
                    <div className="line-clamp-4 break-words">{props.connErrors[conn.id]}</div>
                    <button
                      type="button"
                      onClick={() => props.onRefreshConn(conn.id)}
                      className="underline"
                    >
                      {t(props.lang, 'bootRetry')}
                    </button>
                  </div>
                ) : buckets.length === 0 ? (
                  <div className="px-3 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {t(props.lang, 'noBuckets')}
                  </div>
                ) : (
                  buckets.map((b) => {
                    const active = props.activeConn === conn.id && props.activeBucket === b.name
                    return (
                      <button
                        key={b.name}
                        ref={active ? activeRef : undefined}
                        aria-current={active || undefined}
                        type="button"
                        title={b.name}
                        onClick={() => props.onSelectBucket(conn.id, b.name)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          setMenu({ ...menuPoint(e), conn, bucket: b.name })
                        }}
                        className={`${item(active)} scroll-mt-9`}
                      >
                        <Database className={icon(active)} />
                        <span className="truncate">{b.name}</span>
                      </button>
                    )
                  })
                ))}
            </section>
          )
        })}

        {props.legacyHome && (
          <div
            data-testid="legacy-notice"
            className="m-2 text-[11px] text-amber-800 dark:text-amber-300"
          >
            <div className="font-semibold">
              {zh ? '需要重新连接存储' : 'Connect your storage again'}
            </div>
            <div className="mt-0.5 break-words">
              {zh
                ? `新版本不读取旧数据，原来的文件仍在 ${props.legacyHome}，没有改动。`
                : `This version does not read the old data. It is still in ${props.legacyHome}, unchanged.`}
            </div>
          </div>
        )}
      </div>

      <div className="shrink-0 px-2 pt-1 pb-2">
        {props.availableUpdate && (
          <a
            href={props.availableUpdate.url}
            target="_blank"
            rel="noreferrer"
            className={`${item(false)} link`}
          >
            <ArrowUpCircle className="h-4 w-4 shrink-0" />
            {zh
              ? `新版本 v${props.availableUpdate.version}`
              : `Version v${props.availableUpdate.version}`}
          </a>
        )}
        <button type="button" onClick={() => props.onOpenConnect('new')} className={item(false)}>
          <Plus className={icon(false)} />
          {t(props.lang, 'addConnection')}…
        </button>
        <button
          type="button"
          data-testid="open-changes"
          onClick={props.onOpenChanges}
          className={item(false)}
        >
          <History className={icon(false)} />
          {t(props.lang, 'changes')}
          {props.pendingChanges > 0 && (
            <span className="ml-auto text-[11px] text-amber-700 dark:text-amber-300">
              {zh ? `${props.pendingChanges} 待确认` : `${props.pendingChanges} waiting`}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={props.onOpenSettings}
          title={`v${props.version}`}
          className={item(false)}
        >
          <Settings className={icon(false)} />
          {zh ? '设置' : 'Settings'}
        </button>
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={menu.bucket ?? menu.conn.name}
          onClose={() => setMenu(null)}
          items={
            menu.bucket === undefined ? connItems(menu.conn) : bucketItems(menu.conn, menu.bucket)
          }
        />
      )}
    </aside>
  )
}
