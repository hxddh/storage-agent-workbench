import {
  AlertCircle,
  ArrowDownUp,
  BarChart3,
  CheckCircle2,
  Command,
  Cpu,
  FolderOpen,
  History,
  Languages,
  Moon,
  ShieldCheck,
  Sparkles,
  Sun,
  Table2,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiJson, qs } from './api'
import { CopilotSidebar } from './components/CopilotSidebar'
import { GovernanceOpsView } from './components/GovernanceOpsView'
import { LakehouseView } from './components/LakehouseView'
import {
  CommandPaletteModal,
  ConnectCloudModal,
  CopySyncModal,
  ModelSetupModal,
  SafeFixDiffModal,
  SnapshotsModal,
  TransfersDrawer,
} from './components/Modals'
import { ObjectExplorer } from './components/ObjectExplorer'
import { Sidebar } from './components/Sidebar'
import { SpaceAnalyticsView } from './components/SpaceAnalyticsView'
import { formatBytes, type Lang, t } from './i18n'
import type { ActiveTab, BucketInfo, OpsSnapshot, TransferJob, WorkbenchState } from './types'

export function App() {
  const [state, setState] = useState<WorkbenchState | null>(null)
  const [lang, setLang] = useState<Lang>('zh')
  const [dark, setDark] = useState(true)

  const [activeConn, setActiveConn] = useState('sandbox')
  const [activeBucket, setActiveBucket] = useState('')
  const [prefix, setPrefix] = useState('')
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState<ActiveTab>('objects')

  const [bucketsByConn, setBucketsByConn] = useState<Record<string, BucketInfo[]>>({})
  const [loadingConn, setLoadingConn] = useState<Record<string, boolean>>({})
  const [expandedConns, setExpandedConns] = useState<Record<string, boolean>>({})

  const [copilotOpen, setCopilotOpen] = useState(true)
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null)
  const [connectModal, setConnectModal] = useState<{ open: boolean; tab: 'new' | 'discover' }>({
    open: false,
    tab: 'new',
  })
  const [modelModalOpen, setModelModalOpen] = useState(false)
  const [copyModal, setCopyModal] = useState<{ open: boolean; keys: string[] }>({
    open: false,
    keys: [],
  })
  const [fixModal, setFixModal] = useState<{ snap: OpsSnapshot | null; onApplied: () => void }>({
    snap: null,
    onApplied: () => {},
  })
  const [snapshotsOpen, setSnapshotsOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [transfersOpen, setTransfersOpen] = useState(false)
  const [transfers, setTransfers] = useState<TransferJob[]>([])
  const [toasts, setToasts] = useState<Array<{ id: string; msg: string; tone: 'ok' | 'err' }>>([])

  const notify = useCallback((msg: string, tone: 'ok' | 'err' = 'ok') => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    setToasts((prev) => [...prev.slice(-3), { id, msg, tone }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((x) => x.id !== id))
    }, 3600)
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        setCopilotOpen((v) => !v)
      } else if (e.key === 'Escape') {
        setPaletteOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const loadBuckets = useCallback(
    async (connId: string, autoSelectFirst = false) => {
      setLoadingConn((m) => ({ ...m, [connId]: true }))
      try {
        const res = await apiJson<{ ok: boolean; bucketDetails?: BucketInfo[]; error?: string }>(
          `/api/buckets${qs({ conn: connId })}`,
        )
        const list = res.bucketDetails || []
        setBucketsByConn((m) => ({ ...m, [connId]: list }))
        if (!res.ok && res.error) notify(res.error, 'err')
        if (autoSelectFirst && list.length > 0) {
          setActiveConn(connId)
          setActiveBucket(list[0]!.name)
          setPrefix('')
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'err')
      } finally {
        setLoadingConn((m) => ({ ...m, [connId]: false }))
      }
    },
    [notify],
  )

  const refreshState = useCallback(
    async (init = false) => {
      try {
        const s = await apiJson<WorkbenchState>('/api/state')
        setState(s)
        setTransfers(s.transfers || [])
        if (init && s.connections.length > 0) {
          const def = s.connections.find((c) => c.isDefault) || s.connections[0]!
          setExpandedConns({ [def.id]: true })
          void loadBuckets(def.id, true)
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'err')
      }
    },
    [loadBuckets, notify],
  )

  useEffect(() => {
    void refreshState(true)
  }, [refreshState])

  useEffect(() => {
    const es = new EventSource('/api/transfers/stream')
    es.addEventListener('init', (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { jobs: TransferJob[] }
        setTransfers(d.jobs || [])
      } catch {
        // ignore
      }
    })
    es.addEventListener('update', (ev) => {
      try {
        const job = JSON.parse((ev as MessageEvent).data) as TransferJob
        setTransfers((prev) => {
          const idx = prev.findIndex((x) => x.id === job.id)
          if (idx >= 0) {
            const next = [...prev]
            next[idx] = job
            return next
          }
          return [job, ...prev].slice(0, 50)
        })
      } catch {
        // ignore
      }
    })
    return () => es.close()
  }, [])

  const activeJobs = transfers.filter((j) => j.status === 'running' || j.status === 'queued')
  const totalSpeed = activeJobs.reduce((s, j) => s + j.speedBytesPerSec, 0)

  return (
    <div className="ambient-mesh flex h-screen w-screen flex-col overflow-hidden">
      {/* Main 3-Pane Workbench Body */}
      <div className="flex flex-1 overflow-hidden">
        <Sidebar
          lang={lang}
          connections={state?.connections || []}
          bucketsByConn={bucketsByConn}
          loadingConn={loadingConn}
          expandedConns={expandedConns}
          activeConn={activeConn}
          activeBucket={activeBucket}
          onToggleConn={(id) => {
            const nextOpen = !expandedConns[id]
            setExpandedConns((m) => ({ ...m, [id]: nextOpen }))
            if (nextOpen && !bucketsByConn[id]) void loadBuckets(id)
          }}
          onRefreshConn={(id) => void loadBuckets(id)}
          onCreateBucket={async (connId, name) => {
            try {
              const res = await apiJson<{ bucket: string; bucketDetails: BucketInfo[] }>(
                '/api/buckets',
                { method: 'POST', body: JSON.stringify({ conn: connId, name }) },
              )
              setBucketsByConn((m) => ({ ...m, [connId]: res.bucketDetails || [] }))
              setActiveConn(connId)
              setActiveBucket(res.bucket)
              setPrefix('')
              notify(`Created bucket "${res.bucket}"`)
            } catch (err) {
              notify(err instanceof Error ? err.message : String(err), 'err')
            }
          }}
          onSelectBucket={(connId, bucket) => {
            setActiveConn(connId)
            setActiveBucket(bucket)
            setPrefix('')
            setSelectedKeys([])
          }}
          onDeleteConn={async (connId) => {
            await apiJson(`/api/connections/${encodeURIComponent(connId)}`, { method: 'DELETE' })
            notify(`Removed connection ${connId}`)
            void refreshState(false)
          }}
          onOpenConnect={(tab = 'new') => setConnectModal({ open: true, tab })}
        />

        {/* Center Main Workspace */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Airy Linear/Apple Top Header */}
          <header
            className="flex h-12 shrink-0 items-center justify-between border-b px-4"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
          >
            {/* Segmented Pill Navigation */}
            <nav
              className="flex items-center gap-0.5 rounded-lg p-0.5"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                boxShadow: 'inset 0 1px 2px rgba(0,0,0,0.06)',
              }}
            >
              {(
                [
                  { id: 'objects', label: t(lang, 'objects'), icon: FolderOpen },
                  { id: 'analytics', label: t(lang, 'analytics'), icon: BarChart3 },
                  { id: 'lakehouse', label: t(lang, 'lakehouse'), icon: Table2 },
                  { id: 'governance', label: t(lang, 'governance'), icon: ShieldCheck },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon
                const active = activeTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-all ${
                      active ? '' : 'opacity-65 hover:opacity-100'
                    }`}
                    style={{
                      backgroundColor: active ? 'var(--bg-panel)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      boxShadow: active ? 'var(--shadow-card)' : 'none',
                    }}
                  >
                    <Icon
                      className={`h-3.5 w-3.5 ${active ? 'text-indigo-500 dark:text-indigo-400' : ''}`}
                    />
                    {tab.label}
                  </button>
                )
              })}
            </nav>

            {/* Quiet Utility Controls */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                className="btn-ghost hidden items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] sm:flex"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <Command className="h-3 w-3 opacity-65" />
                <span>{t(lang, 'commandHint')}</span>
                <kbd
                  className="rounded px-1 py-0.2 font-mono-num text-[10px]"
                  style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                >
                  ⌘K
                </kbd>
              </button>

              <button
                type="button"
                onClick={() => setLang((l) => (l === 'zh' ? 'en' : 'zh'))}
                title="Switch Language"
                className="btn-ghost flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium"
              >
                <Languages className="h-3.5 w-3.5" />
                <span>{lang === 'zh' ? '中' : 'EN'}</span>
              </button>

              <button
                type="button"
                onClick={() => setDark((d) => !d)}
                title="Toggle Theme"
                className="btn-ghost rounded-lg p-1.5"
              >
                {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              </button>

              <div className="mx-1 h-4 w-px" style={{ backgroundColor: 'var(--border-subtle)' }} />

              <button
                type="button"
                onClick={() => setCopilotOpen((v) => !v)}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition ${
                  copilotOpen
                    ? 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-300'
                    : 'btn-ghost'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                Copilot
              </button>
            </div>
          </header>

          {/* Active Workspace Canvas */}
          <div className="flex-1 overflow-hidden">
            {!activeBucket ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
                <div
                  className="flex h-12 w-12 items-center justify-center rounded-2xl border"
                  style={{
                    backgroundColor: 'var(--bg-panel)',
                    borderColor: 'var(--border-subtle)',
                    boxShadow: 'var(--shadow-card)',
                  }}
                >
                  <FolderOpen className="h-5 w-5 opacity-45" />
                </div>
                <div className="text-sm font-medium">Select a bucket on the left to begin</div>
                <button
                  type="button"
                  onClick={() => setConnectModal({ open: true, tab: 'new' })}
                  className="btn-primary rounded-lg px-4 py-1.5 text-xs font-medium"
                >
                  + Connect Cloud Storage
                </button>
              </div>
            ) : activeTab === 'objects' ? (
              <ObjectExplorer
                lang={lang}
                conn={activeConn}
                bucket={activeBucket}
                prefix={prefix}
                selectedKeys={selectedKeys}
                onPrefixChange={setPrefix}
                onSelectedKeysChange={setSelectedKeys}
                onOpenCopySync={(keys) => setCopyModal({ open: true, keys })}
                onAskCopilot={(p) => {
                  setCopilotOpen(true)
                  setQueuedPrompt(p)
                }}
                onNotify={notify}
              />
            ) : activeTab === 'analytics' ? (
              <SpaceAnalyticsView
                lang={lang}
                conn={activeConn}
                bucket={activeBucket}
                prefix={prefix}
                onDrillPrefix={(p) => setPrefix(p)}
                onJumpToObject={(key) => {
                  const slash = key.lastIndexOf('/')
                  setPrefix(slash >= 0 ? key.slice(0, slash + 1) : '')
                  setActiveTab('objects')
                }}
              />
            ) : activeTab === 'lakehouse' ? (
              <LakehouseView
                lang={lang}
                conn={activeConn}
                bucket={activeBucket}
                prefix={prefix}
                onNotify={(m) => notify(m)}
              />
            ) : (
              <GovernanceOpsView
                lang={lang}
                conn={activeConn}
                bucket={activeBucket}
                prefix={prefix}
                onOpenFixModal={(snap, onApplied) => setFixModal({ snap, onApplied })}
                onNotify={notify}
              />
            )}
          </div>
        </main>

        <CopilotSidebar
          lang={lang}
          open={copilotOpen}
          configured={Boolean(state?.configured)}
          model={state?.model || null}
          conn={activeConn}
          bucket={activeBucket}
          prefix={prefix}
          selectedKeys={selectedKeys}
          activeTab={activeTab}
          queuedPrompt={queuedPrompt}
          onConsumeQueuedPrompt={() => setQueuedPrompt(null)}
          onOpenModelSetup={() => setModelModalOpen(true)}
          onJumpUri={(uri) => {
            const clean = uri.replace(/^(s3|oss|cos):\/\//i, '')
            const slash = clean.indexOf('/')
            const b = slash >= 0 ? clean.slice(0, slash) : clean
            const rest = slash >= 0 ? clean.slice(slash + 1) : ''
            const lastSlash = rest.lastIndexOf('/')
            if (b) {
              setActiveBucket(b)
              setPrefix(lastSlash >= 0 ? rest.slice(0, lastSlash + 1) : '')
              setActiveTab('objects')
            }
          }}
          onClose={() => setCopilotOpen(false)}
        />
      </div>

      {/* Minimalist Precision Status Bar */}
      <footer
        className="flex h-7 shrink-0 items-center justify-between border-t px-3.5 font-mono-num text-[11px] select-none"
        style={{
          borderColor: 'var(--border-subtle)',
          backgroundColor: 'var(--bg-sidebar)',
          color: 'var(--text-muted)',
        }}
      >
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => setTransfersOpen((v) => !v)}
            className="flex items-center gap-1.5 transition hover:text-indigo-500 dark:hover:text-indigo-400"
          >
            <ArrowDownUp
              className={`h-3 w-3 ${activeJobs.length > 0 ? 'animate-pulse text-indigo-400' : ''}`}
            />
            <span>
              {t(lang, 'transfers')}:{' '}
              {activeJobs.length > 0
                ? `${activeJobs.length} active (${formatBytes(totalSpeed)}/s)`
                : transfers.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSnapshotsOpen(true)}
            className="flex items-center gap-1.5 transition hover:text-indigo-500 dark:hover:text-indigo-400"
          >
            <History className="h-3 w-3" />
            <span>
              {t(lang, 'snapshots')} ({state?.snapshotsCount ?? 0})
            </span>
          </button>
        </div>

        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => setModelModalOpen(true)}
            className="flex items-center gap-1.5 transition hover:text-indigo-500 dark:hover:text-indigo-400"
          >
            <Cpu className="h-3 w-3 text-indigo-500 dark:text-indigo-400" />
            <span>{state?.model || 'AI: Optional'}</span>
          </button>
          <span className="opacity-60">v{state?.version || '55.2.0'}</span>
        </div>
      </footer>

      {/* Modals & Drawers */}
      <ConnectCloudModal
        open={connectModal.open}
        initialTab={connectModal.tab}
        catalog={state?.providerCatalog || []}
        onClose={() => setConnectModal((m) => ({ ...m, open: false }))}
        onSaved={() => void refreshState(false)}
        onNotify={notify}
      />

      <ModelSetupModal
        open={modelModalOpen}
        presets={state?.modelPresets || []}
        onClose={() => setModelModalOpen(false)}
        onSaved={() => void refreshState(false)}
        onNotify={notify}
      />

      <CopySyncModal
        open={copyModal.open}
        sourceConn={activeConn}
        sourceBucket={activeBucket}
        sourcePrefix={prefix}
        sourceKeys={copyModal.keys}
        connections={state?.connections || []}
        bucketsByConn={bucketsByConn}
        onClose={() => setCopyModal({ open: false, keys: [] })}
        onStarted={() => {
          setTransfersOpen(true)
          notify('Streaming transfer started')
        }}
      />

      <SafeFixDiffModal
        snapshot={fixModal.snap}
        conn={activeConn}
        onClose={() => setFixModal({ snap: null, onApplied: () => {} })}
        onApplied={() => {
          fixModal.onApplied()
          void refreshState(false)
        }}
        onNotify={notify}
      />

      <SnapshotsModal
        open={snapshotsOpen}
        onClose={() => setSnapshotsOpen(false)}
        onRolledBack={() => void refreshState(false)}
        onNotify={notify}
      />

      <CommandPaletteModal
        open={paletteOpen}
        connections={state?.connections || []}
        bucketsByConn={bucketsByConn}
        onClose={() => setPaletteOpen(false)}
        onSelectBucket={(c, b) => {
          setActiveConn(c)
          setActiveBucket(b)
          setPrefix('')
        }}
        onSelectTab={setActiveTab}
        onOpenConnect={() => setConnectModal({ open: true, tab: 'new' })}
        onOpenModel={() => setModelModalOpen(true)}
        onToggleTheme={() => setDark((d) => !d)}
        onToggleCopilot={() => setCopilotOpen((v) => !v)}
      />

      <TransfersDrawer
        open={transfersOpen}
        jobs={transfers}
        onClose={() => setTransfersOpen(false)}
      />

      {/* Frosted Glass Floating Toasts */}
      <div className="pointer-events-none fixed right-5 bottom-11 z-50 flex flex-col gap-2">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="surface-glass animate-modal flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium"
          >
            {toast.tone === 'err' ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-500" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
            )}
            <span>{toast.msg}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
