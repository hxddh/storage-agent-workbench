import {
  ChevronDown,
  ChevronRight,
  Cloud,
  Database,
  DownloadCloud,
  HardDrive,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { useState } from 'react'
import { type Lang, t } from '../i18n'
import type { BucketInfo, ConnectionSummary } from '../types'

const PROVIDER_BADGE: Record<string, { label: string; cls: string }> = {
  aws: { label: 'AWS', cls: 'bg-amber-500/15 text-amber-400 border-amber-500/30' },
  oss: { label: 'OSS', cls: 'bg-orange-500/15 text-orange-400 border-orange-500/30' },
  cos: { label: 'COS', cls: 'bg-sky-500/15 text-sky-400 border-sky-500/30' },
  r2: { label: 'R2', cls: 'bg-yellow-500/15 text-yellow-400 border-yellow-500/30' },
  minio: { label: 'MINIO', cls: 'bg-rose-500/15 text-rose-400 border-rose-500/30' },
  's3-compatible': { label: 'S3', cls: 'bg-indigo-500/15 text-indigo-400 border-indigo-500/30' },
  sandbox: { label: 'DEMO', cls: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' },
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
      className="flex h-full w-60 shrink-0 flex-col border-r select-none"
      style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)' }}
    >
      {/* Header */}
      <div
        className="flex h-11 items-center justify-between border-b px-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2 font-semibold tracking-tight">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-sky-500/15 text-sky-400">
            <HardDrive className="h-3.5 w-3.5" />
          </div>
          <span className="text-[13px]">Storage Agent</span>
        </div>
        <button
          type="button"
          onClick={() => props.onOpenConnect('new')}
          title={t(props.lang, 'addConnection')}
          className="flex h-6 w-6 items-center justify-center rounded-md border text-xs transition hover:border-sky-500/50 hover:text-sky-400"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Quick Connect Actions */}
      <div className="flex gap-1.5 border-b p-2" style={{ borderColor: 'var(--border-subtle)' }}>
        <button
          type="button"
          onClick={() => props.onOpenConnect('new')}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-sky-500 px-2 py-1.5 text-[11.5px] font-medium text-slate-950 transition hover:bg-sky-400"
        >
          <Plus className="h-3.5 w-3.5" />
          {t(props.lang, 'addConnection')}
        </button>
        <button
          type="button"
          onClick={() => props.onOpenConnect('discover')}
          title={t(props.lang, 'autoImport')}
          className="flex items-center justify-center rounded-md border px-2 py-1.5 transition hover:border-sky-500/50 hover:text-sky-400"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <DownloadCloud className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Connections & Buckets Tree */}
      <div className="flex-1 overflow-y-auto p-2">
        <div
          className="mb-1.5 px-1.5 text-[10.5px] font-semibold uppercase tracking-wider"
          style={{ color: 'var(--text-muted)' }}
        >
          {t(props.lang, 'connections')} ({props.connections.length})
        </div>

        <div className="space-y-1">
          {props.connections.map((conn) => {
            const expanded = Boolean(props.expandedConns[conn.id])
            const buckets = props.bucketsByConn[conn.id] || []
            const loading = Boolean(props.loadingConn[conn.id])
            const badge = PROVIDER_BADGE[conn.provider] || PROVIDER_BADGE['s3-compatible']!

            return (
              <div key={conn.id} className="rounded-md">
                <div
                  className="group flex items-center gap-1.5 rounded-md px-1.5 py-1.5 text-[12px] transition"
                  style={{
                    backgroundColor:
                      props.activeConn === conn.id ? 'var(--bg-elevated)' : 'transparent',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => props.onToggleConn(conn.id)}
                    className="flex flex-1 items-center gap-1.5 truncate text-left"
                  >
                    {expanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-60" />
                    )}
                    <span
                      className={`shrink-0 rounded border px-1 py-0.2 text-[9.5px] font-semibold ${badge.cls}`}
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
                      className="rounded p-1 hover:text-sky-400"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => props.onRefreshConn(conn.id)}
                      title={t(props.lang, 'refresh')}
                      className="rounded p-1 hover:text-sky-400"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                    </button>
                    {!conn.builtIn && (
                      <button
                        type="button"
                        onClick={() => props.onDeleteConn(conn.id)}
                        title="Remove connection"
                        className="rounded p-1 hover:text-rose-400"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                {creatingFor === conn.id && (
                  <div className="mt-1 ml-3 flex gap-1 pl-2">
                    <input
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
                      className="min-w-0 flex-1 rounded border px-2 py-0.5 font-mono-num text-[11px] outline-none focus:border-sky-500"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        borderColor: 'var(--border-subtle)',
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
                      className="rounded bg-sky-500 px-2 py-0.5 text-[11px] font-semibold text-slate-950"
                    >
                      OK
                    </button>
                  </div>
                )}

                {expanded && (
                  <div
                    className="mt-0.5 ml-3 space-y-0.5 border-l pl-2"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {loading && buckets.length === 0 ? (
                      <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Loading buckets...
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
                            className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] transition ${
                              active ? 'font-medium text-sky-400' : 'hover:opacity-90'
                            }`}
                            style={{
                              backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                              color: active ? 'var(--accent)' : 'var(--text-secondary)',
                            }}
                          >
                            <Database className="h-3.5 w-3.5 shrink-0 opacity-75" />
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

      {/* Footer Hint */}
      <div
        className="flex items-center justify-between border-t px-3 py-2 text-[11px]"
        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
      >
        <span className="flex items-center gap-1.5">
          <Cloud className="h-3 w-3 text-emerald-400" />
          Official Multi-Cloud SDKs
        </span>
      </div>
    </aside>
  )
}
