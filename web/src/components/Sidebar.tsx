import {
  ChevronDown,
  ChevronRight,
  Database,
  DownloadCloud,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { useState } from 'react'
import { type Lang, t } from '../i18n'
import type { BucketInfo, ConnectionSummary } from '../types'

const PROVIDER_BADGE: Record<string, { label: string; cls: string }> = {
  aws: {
    label: 'AWS',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
  oss: {
    label: 'OSS',
    cls: 'bg-orange-500/12 text-orange-700 dark:text-orange-300 border-orange-500/25',
  },
  cos: {
    label: 'COS',
    cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25',
  },
  r2: {
    label: 'R2',
    cls: 'bg-yellow-500/12 text-yellow-700 dark:text-yellow-300 border-yellow-500/25',
  },
  minio: {
    label: 'MINIO',
    cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
  's3-compatible': {
    label: 'S3',
    cls: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border-indigo-500/25',
  },
  sandbox: {
    label: 'DEMO',
    cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
  },
}

function BrandMark() {
  return (
    <svg viewBox="0 0 24 24" className="h-4.5 w-4.5 shrink-0" aria-hidden="true">
      <defs>
        <linearGradient id="saBrandGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#6366f1" />
          <stop offset="100%" stopColor="#38bdf8" />
        </linearGradient>
      </defs>
      <path
        d="M4.5 8.2L12 3.8l7.5 4.4v7.6L12 20.2l-7.5-4.4V8.2z"
        fill="url(#saBrandGrad)"
        fillOpacity="0.14"
        stroke="url(#saBrandGrad)"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M4.5 8.2L12 12.5l7.5-4.3M12 12.5v7.7"
        fill="none"
        stroke="url(#saBrandGrad)"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  )
}

export function Sidebar(props: {
  lang: Lang
  connections: ConnectionSummary[]
  bucketsByConn: Record<string, BucketInfo[]>
  loadingConn: Record<string, boolean>
  expandedConns: Record<string, boolean>
  activeConn: string
  activeBucket: string
  onToggleConn: (connId: string) => void
  onRefreshConn: (connId: string) => void
  onCreateBucket: (connId: string, name: string) => Promise<void>
  onSelectBucket: (connId: string, bucket: string) => void
  onDeleteConn: (connId: string) => void
  onOpenConnect: (tab?: 'new' | 'discover') => void
}) {
  const [creatingFor, setCreatingFor] = useState<string | null>(null)
  const [newBucketName, setNewBucketName] = useState('')

  return (
    <aside
      className="flex h-full w-64 shrink-0 flex-col border-r select-none"
      style={{ backgroundColor: 'var(--bg-sidebar)', borderColor: 'var(--border-subtle)' }}
    >
      {/* Brand Header */}
      <div
        className="flex h-12 items-center justify-between border-b px-3.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2.5">
          <div
            className="flex h-7 w-7 items-center justify-center rounded-lg border"
            style={{
              backgroundColor: 'var(--bg-panel)',
              borderColor: 'var(--border-subtle)',
              boxShadow: 'var(--shadow-card)',
            }}
          >
            <BrandMark />
          </div>
          <div className="leading-tight">
            <div className="text-[13px] font-semibold tracking-[-0.02em]">Storage Agent</div>
            <div className="text-[10px] font-medium" style={{ color: 'var(--text-muted)' }}>
              Object Workbench
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => props.onOpenConnect('discover')}
          title={t(props.lang, 'autoImport')}
          className="btn-ghost flex h-7 w-7 items-center justify-center rounded-lg"
        >
          <DownloadCloud className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Primary Connect Action */}
      <div className="p-2.5">
        <button
          type="button"
          onClick={() => props.onOpenConnect('new')}
          className="btn-primary flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium"
        >
          <Plus className="h-3.5 w-3.5" />
          {t(props.lang, 'addConnection')}
        </button>
      </div>

      {/* Connections & Buckets Tree */}
      <div className="flex-1 overflow-y-auto px-2.5 pb-3">
        <div
          className="mb-1.5 flex items-center justify-between px-2 text-[10.5px] font-semibold uppercase tracking-[0.06em]"
          style={{ color: 'var(--text-muted)' }}
        >
          <span>{t(props.lang, 'connections')}</span>
          <span className="font-mono-num opacity-75">{props.connections.length}</span>
        </div>

        <div className="space-y-1">
          {props.connections.map((conn) => {
            const expanded = Boolean(props.expandedConns[conn.id])
            const buckets = props.bucketsByConn[conn.id] || []
            const loading = Boolean(props.loadingConn[conn.id])
            const badge = PROVIDER_BADGE[conn.provider] || PROVIDER_BADGE['s3-compatible']!

            return (
              <div key={conn.id}>
                <div
                  className="group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] transition"
                  style={{
                    backgroundColor:
                      props.activeConn === conn.id ? 'var(--bg-hover)' : 'transparent',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => props.onToggleConn(conn.id)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    {expanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-50" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-50" />
                    )}
                    <span
                      className={`shrink-0 rounded-md border px-1.5 py-0.2 font-mono-num text-[9.5px] font-semibold ${badge.cls}`}
                    >
                      {badge.label}
                    </span>
                    <span className="truncate font-medium">{conn.name}</span>
                  </button>

                  <div className="hidden items-center gap-0.5 group-hover:flex">
                    <button
                      type="button"
                      onClick={() => {
                        setCreatingFor((cur) => (cur === conn.id ? null : conn.id))
                        setNewBucketName('')
                      }}
                      title={props.lang === 'zh' ? '新建存储桶' : 'New Bucket'}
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
                    {!conn.builtIn && (
                      <button
                        type="button"
                        onClick={() => props.onDeleteConn(conn.id)}
                        title="Remove connection"
                        className="rounded-md p-1 text-rose-500/80 hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                {creatingFor === conn.id && (
                  <div className="mt-1.5 ml-4 flex gap-1.5 pr-1">
                    <input
                      autoFocus
                      value={newBucketName}
                      onChange={(e) => setNewBucketName(e.target.value)}
                      onKeyDown={async (e) => {
                        if (e.key === 'Enter' && newBucketName.trim()) {
                          await props.onCreateBucket(conn.id, newBucketName.trim())
                          setCreatingFor(null)
                          setNewBucketName('')
                        }
                      }}
                      placeholder="new-bucket-name"
                      className="min-w-0 flex-1 rounded-md border px-2 py-1 font-mono-num text-[11px] outline-none focus:border-indigo-500"
                      style={{
                        backgroundColor: 'var(--bg-panel)',
                        borderColor: 'var(--border-strong)',
                      }}
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        if (!newBucketName.trim()) return
                        await props.onCreateBucket(conn.id, newBucketName.trim())
                        setCreatingFor(null)
                        setNewBucketName('')
                      }}
                      className="btn-primary rounded-md px-2 py-1 text-[11px] font-medium"
                    >
                      OK
                    </button>
                  </div>
                )}

                {expanded && (
                  <div
                    className="mt-1 ml-3.5 space-y-0.5 border-l pl-2.5"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {loading && buckets.length === 0 ? (
                      <div className="space-y-1.5 px-2 py-1">
                        <div className="h-3.5 w-32 animate-pulse rounded bg-current opacity-10" />
                        <div className="h-3.5 w-24 animate-pulse rounded bg-current opacity-10" />
                      </div>
                    ) : buckets.length === 0 ? (
                      <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        No buckets visible
                      </div>
                    ) : (
                      buckets.map((b) => {
                        const active = props.activeConn === conn.id && props.activeBucket === b.name
                        return (
                          <button
                            key={b.name}
                            type="button"
                            onClick={() => props.onSelectBucket(conn.id, b.name)}
                            className={`relative flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition ${
                              active ? 'font-medium' : 'btn-ghost'
                            }`}
                            style={{
                              backgroundColor: active ? 'var(--accent-soft)' : undefined,
                              color: active ? 'var(--accent)' : undefined,
                            }}
                          >
                            {active && (
                              <span className="absolute top-1.5 bottom-1.5 left-0 w-[2.5px] rounded-full bg-indigo-500" />
                            )}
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
      </div>

      {/* Subtle Trust Footer */}
      <div
        className="flex items-center gap-2 border-t px-3.5 py-2 text-[11px]"
        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
      >
        <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
        <span className="truncate">Official SDKs · Local Secrets</span>
      </div>
    </aside>
  )
}
