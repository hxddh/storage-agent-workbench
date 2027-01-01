import {
  ArrowDownUp,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  FolderOpen,
  History,
  House,
  Languages,
  Moon,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  Stethoscope,
  Sun,
  Trash2,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { copyToClipboard } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import { mod, uriSchemeOf } from '../platform'
import type { ActiveTab, BucketInfo, ConnectionSummary } from '../types'
import { BrandMark } from './BrandMark'
import { ContextMenu, type MenuItem, menuPoint } from './ContextMenu'

const PROVIDER_BADGE: Record<string, { label: string; cls: string }> = {
  aws: {
    label: 'AWS',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/20',
  },
  oss: {
    label: 'OSS',
    cls: 'bg-orange-500/12 text-orange-700 dark:text-orange-300 border-orange-500/20',
  },
  cos: {
    label: 'COS',
    cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/20',
  },
  bos: {
    label: 'BOS',
    cls: 'bg-blue-500/12 text-blue-700 dark:text-blue-300 border-blue-500/20',
  },
  r2: {
    label: 'R2',
    cls: 'bg-yellow-500/12 text-yellow-700 dark:text-yellow-300 border-yellow-500/20',
  },
  minio: {
    label: 'MINIO',
    cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/20',
  },
  's3-compatible': {
    label: 'S3',
    cls: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border-indigo-500/20',
  },
  sandbox: {
    label: 'DEMO',
    cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/20',
  },
}

export function Sidebar(props: {
  lang: Lang
  dark: boolean
  isTauriMac?: boolean
  isFullscreen?: boolean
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
  activeTransferCount: number
  totalTransferSpeed: number
  totalTransfers: number
  pendingChanges: number
  version: string
  availableUpdate?: { version: string; url: string } | null
  onSelectTab: (tab: ActiveTab) => void
  onCollapse: () => void
  onOpenPalette: () => void
  onToggleLang: () => void
  onToggleTheme: () => void
  onToggleTransfers: () => void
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
  const onlySandbox = props.connections.length <= 1 && props.connections[0]?.builtIn

  const setDefault = zh ? '设为默认连接' : 'Make this the default connection'

  const connItems = (conn: ConnectionSummary): MenuItem[] => [
    {
      label: t(props.lang, 'newBucket'),
      icon: Plus,
      run: () => {
        setCreatingFor(conn.id)
        setNewBucketName('')
      },
    },
    { label: t(props.lang, 'refresh'), icon: RefreshCw, run: () => props.onRefreshConn(conn.id) },
    ...(conn.builtIn
      ? []
      : [
          {
            label: setDefault,
            icon: Star,
            disabled: conn.isDefault,
            run: () => props.onSetDefaultConn(conn.id),
          },
          {
            label: zh ? '连接体检' : 'Check this connection',
            icon: Stethoscope,
            run: () => props.onCheckConn(conn.id),
          },
          {
            label: t(props.lang, 'removeConn'),
            icon: Trash2,
            danger: true,
            run: () => setConfirmDeleteConnId(conn.id),
          },
        ]),
  ]
  const bucketItems = (conn: ConnectionSummary, bucket: string): MenuItem[] => [
    ...(['objects', 'insights', 'governance'] as const).map((tab) => ({
      label: `${zh ? '打开' : 'Open in '}${t(props.lang, tab)}`,
      icon: navItems.find((n) => n.id === tab)!.icon,
      run: () => props.onSelectBucket(conn.id, bucket, tab),
    })),
    {
      label: t(props.lang, 'copyUri'),
      icon: Copy,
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

  const navItems: Array<{ id: ActiveTab; label: string; icon: typeof FolderOpen; kbd: string }> = [
    { id: 'home', label: t(props.lang, 'home'), icon: House, kbd: mod('1') },
    { id: 'objects', label: t(props.lang, 'objects'), icon: FolderOpen, kbd: mod('2') },
    { id: 'insights', label: t(props.lang, 'insights'), icon: BarChart3, kbd: mod('3') },
    { id: 'governance', label: t(props.lang, 'governance'), icon: ShieldCheck, kbd: mod('4') },
  ]

  return (
    <aside className="flex h-full w-full shrink-0 flex-col px-2.5 py-2 select-none">
      {/* Brand Row (draggable macOS titlebar zone aligned to 52px sheet header) */}
      <div
        data-tauri-drag-region="deep"
        className={`flex h-[52px] shrink-0 items-center justify-between gap-1 pr-1 transition-[padding] duration-150 ${
          props.isTauriMac && !props.isFullscreen ? 'pl-[76px]' : 'pl-2'
        }`}
      >
        <div className="pointer-events-none flex min-w-0 items-center gap-2">
          <BrandMark />
          <span className="truncate text-[13px] font-semibold tracking-[-0.02em]">
            Storage Agent
          </span>
        </div>
        <button
          type="button"
          onClick={props.onCollapse}
          title={`${t(props.lang, 'toggleSidebar')} (${mod('B')})`}
          className="btn-ghost flex h-7 w-7 shrink-0 items-center justify-center rounded-lg opacity-65 hover:opacity-100"
        >
          <PanelLeftClose className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Spotlight Command + AI Intent Trigger */}
      <button
        type="button"
        onClick={props.onOpenPalette}
        className="mt-1 flex w-full items-center justify-between rounded-xl bg-[var(--bg-hover)] px-2.5 py-1.5 text-[12px] transition hover:bg-black/[0.075] dark:hover:bg-white/[0.085]"
        style={{ color: 'var(--text-muted)' }}
      >
        <span className="flex items-center gap-2 truncate">
          <Search className="h-3.5 w-3.5 shrink-0 opacity-75" />
          <span className="truncate">{t(props.lang, 'commandHint')}...</span>
        </span>
        <kbd
          className="shrink-0 rounded-md px-1.5 py-0.5 font-mono-num text-[11px]"
          style={{ backgroundColor: 'var(--bg-panel)', boxShadow: 'var(--shadow-card)' }}
        >
          {mod('K')}
        </kbd>
      </button>

      {/* Primary Workspace Navigation */}
      <nav className="mt-3.5 space-y-0.5">
        {navItems.map((item) => {
          const Icon = item.icon
          const active = props.activeTab === item.id
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => props.onSelectTab(item.id)}
              className={`group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[13px] transition-all ${
                active ? 'font-medium' : 'btn-ghost'
              }`}
              style={{
                backgroundColor: active ? 'var(--bg-panel)' : undefined,
                color: active ? 'var(--text-primary)' : undefined,
                boxShadow: active ? 'var(--shadow-card)' : undefined,
              }}
            >
              <Icon
                className={`h-3.5 w-3.5 shrink-0 ${
                  active ? 'text-indigo-500 dark:text-indigo-400' : 'opacity-70'
                }`}
              />
              <span className="truncate">{item.label}</span>
              <span
                className="ml-auto font-mono-num text-[11px] opacity-0 transition-opacity group-hover:opacity-65 group-focus-visible:opacity-65"
                style={{ color: 'var(--text-muted)' }}
              >
                {item.kbd}
              </span>
            </button>
          )
        })}
      </nav>

      {/* Connections & Buckets Tree */}
      <div className="mt-5 flex-1 overflow-y-auto">
        <div
          className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-semibold uppercase tracking-[0.06em]"
          style={{ color: 'var(--text-muted)' }}
        >
          <span>{t(props.lang, 'connections')}</span>
          <button
            type="button"
            onClick={() => props.onOpenConnect('new')}
            title={t(props.lang, 'addConnection')}
            className="btn-ghost flex h-5 w-5 items-center justify-center rounded-md"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-1">
          {props.connections.map((conn) => {
            const expanded = Boolean(props.expandedConns[conn.id])
            const buckets = props.bucketsByConn[conn.id] || []
            const loading = Boolean(props.loadingConn[conn.id])
            const badge = PROVIDER_BADGE[conn.provider] || PROVIDER_BADGE['s3-compatible']!
            const confirmingDelete = confirmDeleteConnId === conn.id

            return (
              <div key={conn.id}>
                <div
                  onContextMenu={(e) => {
                    e.preventDefault()
                    setMenu({ ...menuPoint(e), conn })
                  }}
                  className="group sticky top-0 z-10 flex items-center gap-1 rounded-xl bg-[var(--bg-sidebar)] px-2 py-1.5 text-[13px] transition hover:bg-[var(--bg-elevated)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteConnId(null)
                      props.onToggleConn(conn.id)
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    {expanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0 opacity-45" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 opacity-45" />
                    )}
                    <span
                      className={`shrink-0 rounded-md border px-1.5 py-0.2 font-mono-num text-[11px] font-semibold ${badge.cls}`}
                    >
                      {badge.label}
                    </span>
                    <span className="truncate font-medium" title={conn.name}>
                      {conn.name}
                    </span>
                    {conn.isDefault && saved.length > 1 && (
                      <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {zh ? '默认' : 'default'}
                      </span>
                    )}
                  </button>

                  <div
                    className={`flex items-center gap-0.5 ${
                      confirmingDelete
                        ? 'flex'
                        : 'md:hidden md:group-hover:flex md:group-focus-within:flex'
                    }`}
                  >
                    {!confirmingDelete && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setCreatingFor((cur) => (cur === conn.id ? null : conn.id))
                            setNewBucketName('')
                          }}
                          title={t(props.lang, 'newBucket')}
                          className="btn-ghost rounded-md p-1"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => props.onRefreshConn(conn.id)}
                          title={t(props.lang, 'refresh')}
                          className="btn-ghost rounded-md p-1"
                        >
                          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                        </button>
                        {!conn.builtIn && !conn.isDefault && (
                          <button
                            type="button"
                            onClick={() => props.onSetDefaultConn(conn.id)}
                            title={setDefault}
                            className="btn-ghost rounded-md p-1"
                          >
                            <Star className="h-3 w-3" />
                          </button>
                        )}
                        {!conn.builtIn && (
                          <button
                            type="button"
                            onClick={() => props.onCheckConn(conn.id)}
                            title={props.lang === 'zh' ? '连接体检' : 'Check this connection'}
                            className="btn-ghost rounded-md p-1"
                          >
                            <Stethoscope className="h-3 w-3" />
                          </button>
                        )}
                      </>
                    )}
                    {!conn.builtIn &&
                      (confirmingDelete ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteConnId(null)
                              props.onDeleteConn(conn.id)
                            }}
                            className="rounded-md bg-rose-600 px-1.5 py-0.5 text-[11px] font-medium text-white hover:bg-rose-500"
                          >
                            {props.lang === 'zh' ? '移除' : 'Remove'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteConnId(null)}
                            className="btn-ghost rounded-md px-1 py-0.5 text-[11px]"
                          >
                            {props.lang === 'zh' ? '取消' : 'Cancel'}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteConnId(conn.id)}
                          title={t(props.lang, 'removeConn')}
                          className="rounded-md p-1 text-rose-500/80 hover:bg-rose-500/10 hover:text-rose-500"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      ))}
                  </div>
                </div>

                {creatingFor === conn.id && (
                  <div className="mt-1 ml-4 flex gap-1.5 pr-1">
                    <input
                      autoFocus
                      value={newBucketName}
                      onChange={(e) => setNewBucketName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return
                        if (e.key === 'Enter') {
                          void submitCreateBucket(conn.id)
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setCreatingFor(null)
                        }
                      }}
                      placeholder={props.lang === 'zh' ? '输入新桶名称' : 'new-bucket-name'}
                      className="min-w-0 flex-1 rounded-lg border px-2 py-1 font-mono-num text-[11px] outline-none focus:border-indigo-500"
                      style={{
                        backgroundColor: 'var(--bg-panel)',
                        borderColor: 'var(--border-strong)',
                      }}
                    />
                    <button
                      type="button"
                      disabled={creatingBusy}
                      onClick={() => void submitCreateBucket(conn.id)}
                      className="btn-primary rounded-lg px-2 py-1 text-[11px] font-medium disabled:opacity-50"
                    >
                      {props.lang === 'zh' ? '创建' : 'Create'}
                    </button>
                  </div>
                )}

                {expanded && (
                  <div className="mt-0.5 space-y-0.5 pl-3">
                    {loading && buckets.length === 0 ? (
                      <div className="space-y-1.5 px-2 py-1">
                        <div className="h-3.5 w-32 animate-pulse rounded bg-current opacity-10" />
                        <div className="h-3.5 w-24 animate-pulse rounded bg-current opacity-10" />
                      </div>
                    ) : props.connErrors[conn.id] ? (
                      <div
                        data-testid={`conn-error-${conn.id}`}
                        className="space-y-1 rounded-lg bg-rose-500/8 px-2 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
                      >
                        <div className="line-clamp-4 break-words">{props.connErrors[conn.id]}</div>
                        <button
                          type="button"
                          onClick={() => props.onRefreshConn(conn.id)}
                          className="font-medium underline"
                        >
                          {t(props.lang, 'bootRetry')}
                        </button>
                      </div>
                    ) : buckets.length === 0 ? (
                      <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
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
                            className={`flex w-full scroll-mt-9 items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition ${
                              active ? 'font-medium' : 'btn-ghost'
                            }`}
                            style={{
                              backgroundColor: active ? 'var(--accent-soft)' : undefined,
                              color: active ? 'var(--accent)' : undefined,
                            }}
                          >
                            <Database className="h-3.5 w-3.5 shrink-0 opacity-70" />
                            <span className="truncate">{b.name}</span>
                          </button>
                        )
                      })
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {props.legacyHome && (
          <div
            data-testid="legacy-notice"
            className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-[12px] text-amber-800 dark:text-amber-300"
          >
            <div className="font-semibold">
              {props.lang === 'zh' ? '需要重新连接存储' : 'Connect your storage again'}
            </div>
            <div className="mt-0.5 break-words leading-relaxed">
              {props.lang === 'zh'
                ? `新版本不读取旧数据，原来的文件仍在 ${props.legacyHome}，没有改动。`
                : `This version does not read the old data. It is still in ${props.legacyHome}, unchanged.`}
            </div>
          </div>
        )}

        {/* Gentle, non-shouting Connect CTA when only Sandbox Demo is connected */}
        {onlySandbox && (
          <button
            type="button"
            onClick={() => props.onOpenConnect('new')}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed px-3 py-2 text-[12px] font-medium transition hover:border-indigo-500/50 hover:text-indigo-600 dark:hover:text-indigo-400"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t(props.lang, 'addConnection')}</span>
          </button>
        )}
      </div>

      {/* Ultra-Quiet Bottom Utility Strip (replaces bottom IDE status bar!) */}
      <div
        className="mt-2 flex items-center justify-between border-t pt-2 px-1"
        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={props.onToggleTransfers}
            title={`${t(props.lang, 'transfers')} (${props.totalTransfers})`}
            className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 font-mono-num text-[11px]"
          >
            <ArrowDownUp
              className={`h-3.5 w-3.5 ${
                props.activeTransferCount > 0 ? 'animate-pulse text-indigo-500' : ''
              }`}
            />
            {props.activeTransferCount > 0 ? (
              <span className="text-indigo-600 dark:text-indigo-400">
                {props.totalTransferSpeed > 0
                  ? `${formatBytes(props.totalTransferSpeed)}/s`
                  : props.activeTransferCount}
              </span>
            ) : props.totalTransfers > 0 ? (
              <span>{props.totalTransfers}</span>
            ) : null}
          </button>

          <button
            type="button"
            data-testid="open-changes"
            onClick={props.onOpenChanges}
            title={`${t(props.lang, 'changes')}${props.pendingChanges > 0 ? (props.lang === 'zh' ? `：${props.pendingChanges} 个待确认` : `: ${props.pendingChanges} waiting`) : ''} · v${props.version}`}
            className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 font-mono-num text-[11px]"
          >
            <History className="h-3.5 w-3.5" />
            {props.pendingChanges > 0 && (
              <span className="rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold text-white">
                {props.pendingChanges}
              </span>
            )}
          </button>

          {props.availableUpdate && (
            <a
              href={props.availableUpdate.url}
              target="_blank"
              rel="noreferrer"
              title={
                props.lang === 'zh'
                  ? `发现新版本 v${props.availableUpdate.version}，点击前往下载`
                  : `New version v${props.availableUpdate.version} available`
              }
              className="flex items-center gap-1 rounded-full bg-indigo-500/12 px-2 py-0.5 font-mono-num text-[11px] font-medium text-indigo-600 transition hover:bg-indigo-500/20 dark:text-indigo-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" />
              <span>v{props.availableUpdate.version}</span>
            </a>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={props.onToggleLang}
            title={t(props.lang, 'switchLang')}
            className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium"
          >
            <Languages className="h-3.5 w-3.5" />
            <span>{props.lang === 'zh' ? '中' : 'EN'}</span>
          </button>
          <button
            type="button"
            onClick={props.onToggleTheme}
            title={t(props.lang, 'toggleTheme')}
            className="btn-ghost rounded-lg p-1.5"
          >
            {props.dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>
        </div>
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
