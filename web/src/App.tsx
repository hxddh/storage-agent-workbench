import { AlertCircle, CheckCircle2, FolderOpen, PanelLeft, RefreshCw, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiJson, checkForUpdate, qs } from './api'
import { CommandPaletteModal } from './components/CommandPalette'
import { CopilotSidebar } from './components/CopilotSidebar'
import { GovernanceOpsView } from './components/GovernanceOpsView'
import {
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
import { type Lang, t } from './i18n'
import type { ActiveTab, BucketInfo, OpsSnapshot, TransferJob, WorkbenchState } from './types'

function readPref(key: string, fallback: string): string {
  try {
    return window.localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

function writePref(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // ignore
  }
}

function detectDesktopMac(): boolean {
  if (typeof window === 'undefined') return false
  const uaMac = /Mac/i.test(navigator.platform || navigator.userAgent)
  if ('__TAURI_INTERNALS__' in window && uaMac) return true
  if (/(?:^|;\s*)sagent_desktop=macos(?:;|$)/.test(document.cookie)) return true
  try {
    const q = new URLSearchParams(window.location.search).get('desktop')
    if (q === 'macos') return true
  } catch {
    // ignore
  }
  return false
}

const IS_TAURI_MAC = detectDesktopMac()

function DesktopBootScreen(props: { lang: Lang; error: string; onRetry: () => void }) {
  const [timedOut, setTimedOut] = useState(false)
  const [nativeErr, setNativeErr] = useState('')

  useEffect(() => {
    const readNative = () => {
      const msg = (window as unknown as { __SAGENT_BOOT_ERROR__?: string }).__SAGENT_BOOT_ERROR__
      if (msg) setNativeErr(msg)
    }
    readNative()
    const onNativeErr = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail
      if (detail) setNativeErr(detail)
    }
    window.addEventListener('sagent:boot-error', onNativeErr)
    return () => window.removeEventListener('sagent:boot-error', onNativeErr)
  }, [])

  useEffect(() => {
    if (props.error || nativeErr) {
      setTimedOut(false)
      return
    }
    const timer = window.setTimeout(() => setTimedOut(true), 8000)
    return () => window.clearTimeout(timer)
  }, [props.error, nativeErr])

  const effectiveError =
    props.error ||
    nativeErr ||
    (timedOut
      ? props.lang === 'zh'
        ? '本地引擎响应超时，请点击下方重试'
        : 'Local engine startup timed out. Please retry.'
      : '')

  return (
    <div
      data-tauri-drag-region
      className="ambient-mesh flex h-screen w-screen flex-col items-center justify-center gap-4 select-none"
    >
      <div
        className="flex h-14 w-14 items-center justify-center rounded-2xl border"
        style={{
          backgroundColor: 'var(--bg-panel)',
          borderColor: 'var(--border-subtle)',
          boxShadow: 'var(--shadow-sheet)',
        }}
      >
        <svg
          viewBox="0 0 24 24"
          className={`h-7 w-7 ${effectiveError ? '' : 'animate-pulse'}`}
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="saBootGrad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#6366f1" />
              <stop offset="100%" stopColor="#38bdf8" />
            </linearGradient>
          </defs>
          <path
            d="M4.5 8.2L12 3.8l7.5 4.4v7.6L12 20.2l-7.5-4.4V8.2z"
            fill="url(#saBootGrad)"
            fillOpacity="0.16"
            stroke="url(#saBootGrad)"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path
            d="M4.5 8.2L12 12.5l7.5-4.3M12 12.5v7.7"
            fill="none"
            stroke="url(#saBootGrad)"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        </svg>
      </div>
      <div className="text-center">
        <div className="text-[14px] font-semibold tracking-[-0.02em]">Storage Agent</div>
        <div className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          {effectiveError || t(props.lang, 'bootingEngine')}
        </div>
      </div>
      {effectiveError && (
        <button
          type="button"
          onClick={() => {
            setTimedOut(false)
            setNativeErr('')
            props.onRetry()
          }}
          className="btn-primary mt-1 flex items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-medium"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t(props.lang, 'bootRetry')}
        </button>
      )}
    </div>
  )
}

export function App() {
  const [state, setState] = useState<WorkbenchState | null>(null)
  const [bootError, setBootError] = useState('')
  const [lang, setLang] = useState<Lang>(() =>
    readPref('sagent.lang', 'zh') === 'en' ? 'en' : 'zh',
  )
  const [dark, setDark] = useState(() => readPref('sagent.dark', '1') !== '0')
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) return false
    return readPref('sagent.sidebar', '1') !== '0'
  })

  const [activeConn, setActiveConn] = useState('sandbox')
  const [activeBucket, setActiveBucket] = useState('')
  const [prefix, setPrefix] = useState('')
  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState<ActiveTab>('objects')
  const [insightsMode, setInsightsMode] = useState<{
    mode: 'space' | 'lakehouse'
    nonce: number
  } | null>(null)
  const [govFocusTool, setGovFocusTool] = useState<{
    tool: 'undelete' | 'cors' | 'xray'
    xrayUrl?: string
    nonce: number
  } | null>(null)
  const [govRefreshNonce, setGovRefreshNonce] = useState(0)

  const [bucketsByConn, setBucketsByConn] = useState<Record<string, BucketInfo[]>>({})
  const [loadingConn, setLoadingConn] = useState<Record<string, boolean>>({})
  const [expandedConns, setExpandedConns] = useState<Record<string, boolean>>({})

  const [copilotOpen, setCopilotOpen] = useState(false)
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
  const [availableUpdate, setAvailableUpdate] = useState<{ version: string; url: string } | null>(
    null,
  )
  const [toasts, setToasts] = useState<Array<{ id: string; msg: string; tone: 'ok' | 'err' }>>([])

  const notify = useCallback((msg: string, tone: 'ok' | 'err' = 'ok') => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    setToasts((prev) => [...prev.slice(-3), { id, msg, tone }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((x) => x.id !== id))
    }, 3400)
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    writePref('sagent.dark', dark ? '1' : '0')
  }, [dark])

  useEffect(() => {
    writePref('sagent.lang', lang)
  }, [lang])

  useEffect(() => {
    if (typeof window === 'undefined' || window.innerWidth >= 768) {
      writePref('sagent.sidebar', sidebarOpen ? '1' : '0')
    }
  }, [sidebarOpen])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        setCopilotOpen((v) => !v)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        setSidebarOpen((v) => !v)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        setConnectModal({ open: true, tab: 'new' })
      } else if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        ['1', '2', '3'].includes(e.key)
      ) {
        const target = e.target as HTMLElement | null
        const typing =
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        if (!typing) {
          e.preventDefault()
          setActiveTab(e.key === '1' ? 'objects' : e.key === '2' ? 'insights' : 'governance')
        }
      } else if (e.key === 'Escape') {
        setPaletteOpen(false)
        setConnectModal((m) => (m.open ? { ...m, open: false } : m))
        setModelModalOpen(false)
        setCopyModal((m) => (m.open ? { open: false, keys: [] } : m))
        setSnapshotsOpen(false)
        setFixModal((m) => (m.snap ? { snap: null, onApplied: () => {} } : m))
      }
    }
    const onMenu = (ev: Event) => {
      const action = (ev as CustomEvent<string>).detail
      if (action === 'connect') setConnectModal({ open: true, tab: 'new' })
      else if (action === 'palette') setPaletteOpen((v) => !v)
      else if (action === 'sidebar') setSidebarOpen((v) => !v)
      else if (action === 'copilot') setCopilotOpen((v) => !v)
      else if (action === 'tab:objects') setActiveTab('objects')
      else if (action === 'tab:insights') setActiveTab('insights')
      else if (action === 'tab:governance') setActiveTab('governance')
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('sagent:menu', onMenu)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('sagent:menu', onMenu)
    }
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
        return list
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'err')
        return []
      } finally {
        setLoadingConn((m) => ({ ...m, [connId]: false }))
      }
    },
    [notify],
  )

  const refreshState = useCallback(
    async (init = false): Promise<WorkbenchState | null> => {
      try {
        setBootError('')
        const s = await apiJson<WorkbenchState>('/api/state')
        setState(s)
        setTransfers(s.transfers || [])
        if (init && s.connections.length > 0) {
          const def = s.connections.find((c) => c.isDefault) || s.connections[0]!
          setExpandedConns({ [def.id]: true })
          void loadBuckets(def.id, true)
        }
        return s
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (init) setBootError(msg)
        else notify(msg, 'err')
        return null
      }
    },
    [loadBuckets, notify],
  )

  useEffect(() => {
    void refreshState(true)
  }, [refreshState])

  useEffect(() => {
    if (!state) return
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
  }, [state])

  useEffect(() => {
    const onDownloadDone = (ev: Event) => {
      const detail = (ev as CustomEvent<{ ok?: boolean; fileName?: string }>).detail
      const fileName = detail?.fileName || 'file'
      if (detail?.ok) {
        notify(
          lang === 'zh' ? `已保存到下载：${fileName}` : `Saved to Downloads: ${fileName}`,
          'ok',
        )
      } else {
        notify(lang === 'zh' ? `下载失败：${fileName}` : `Download failed: ${fileName}`, 'err')
      }
    }
    window.addEventListener('sagent:download-done', onDownloadDone)
    return () => window.removeEventListener('sagent:download-done', onDownloadDone)
  }, [lang, notify])

  const hasBooted = Boolean(state)
  useEffect(() => {
    if (!hasBooted) return
    let cancelled = false
    void checkForUpdate()
      .then((res) => {
        if (!cancelled && res.updateAvailable && res.latestVersion && res.releaseUrl) {
          setAvailableUpdate({ version: res.latestVersion, url: res.releaseUrl })
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [hasBooted])

  if (!state) {
    return (
      <DesktopBootScreen lang={lang} error={bootError} onRetry={() => void refreshState(true)} />
    )
  }

  const jumpToUri = async (uri: string) => {
    const schemeMatch = /^(s3|oss|cos):\/\//i.exec(uri.trim())
    const scheme = schemeMatch ? schemeMatch[1]!.toLowerCase() : 's3'
    const clean = uri.trim().replace(/^(s3|oss|cos):\/\//i, '')
    const slash = clean.indexOf('/')
    const targetBucket = slash >= 0 ? clean.slice(0, slash) : clean
    const rest = slash >= 0 ? clean.slice(slash + 1) : ''
    const lastSlash = rest.lastIndexOf('/')
    const targetPrefix = lastSlash >= 0 ? rest.slice(0, lastSlash + 1) : ''
    if (!targetBucket) return

    const preferredOrder = [...state.connections].sort((a, b) => {
      const score = (c: typeof a) => {
        if (scheme === 'oss' && c.provider === 'oss') return 0
        if (scheme === 'cos' && c.provider === 'cos') return 0
        if (c.id === activeConn) return 1
        return c.builtIn ? 3 : 2
      }
      return score(a) - score(b)
    })

    let matchedConn: string | null = null
    for (const c of preferredOrder) {
      const loaded = bucketsByConn[c.id]
      if (loaded?.some((b) => b.name === targetBucket) || c.defaultBucket === targetBucket) {
        matchedConn = c.id
        break
      }
    }

    if (!matchedConn) {
      for (const c of preferredOrder) {
        if (bucketsByConn[c.id]) continue
        const list = await loadBuckets(c.id, false)
        if (list.some((b) => b.name === targetBucket)) {
          matchedConn = c.id
          break
        }
      }
    }

    const nextConn = matchedConn || activeConn
    setExpandedConns((m) => ({ ...m, [nextConn]: true }))
    setActiveConn(nextConn)
    setActiveBucket(targetBucket)
    setPrefix(targetPrefix)
    setInspectedKey(null)
    setSelectedKeys([])
    setActiveTab('objects')
    if (!matchedConn) {
      notify(
        lang === 'zh'
          ? `未在已配置连接中发现桶「${targetBucket}」，已尝试在当前连接打开`
          : `Bucket "${targetBucket}" not found in connected accounts; opening in active connection`,
        'err',
      )
    }
  }

  const activeJobs = transfers.filter((j) => j.status === 'running' || j.status === 'queued')
  const totalSpeed = activeJobs.reduce((s, j) => s + j.speedBytesPerSec, 0)
  const anyModalOpen =
    connectModal.open ||
    modelModalOpen ||
    copyModal.open ||
    Boolean(fixModal.snap) ||
    snapshotsOpen ||
    paletteOpen

  const headerLeading = (
    <button
      type="button"
      onClick={() => setSidebarOpen((v) => !v)}
      title={`${t(lang, 'toggleSidebar')} (⌘B)`}
      className={`btn-ghost mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
        sidebarOpen ? 'md:hidden' : ''
      } ${!sidebarOpen && IS_TAURI_MAC ? 'ml-[66px]' : ''}`}
    >
      <PanelLeft className="h-4 w-4" />
    </button>
  )

  const copilotTrigger = (
    <>
      <div className="mx-1 h-4 w-px shrink-0" style={{ backgroundColor: 'var(--border-subtle)' }} />
      <button
        type="button"
        onClick={() => setCopilotOpen((v) => !v)}
        title="Copilot (⌘L)"
        className={`relative flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium transition ${
          copilotOpen ? 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-300' : 'btn-ghost'
        }`}
      >
        <Sparkles className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">{t(lang, 'copilot')}</span>
        {state.configured && (
          <span
            className="h-1.5 w-1.5 rounded-full bg-emerald-500"
            title={state.model || 'AI Ready'}
          />
        )}
      </button>
    </>
  )

  const activeConnInfo = state.connections.find((c) => c.id === activeConn)
  const providerMeta: Record<string, { label: string; cls: string }> = {
    aws: { label: 'AWS', cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
    oss: { label: 'OSS', cls: 'bg-orange-500/12 text-orange-700 dark:text-orange-300' },
    cos: { label: 'COS', cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300' },
    r2: { label: 'R2', cls: 'bg-yellow-500/12 text-yellow-700 dark:text-yellow-300' },
    minio: { label: 'MINIO', cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
    's3-compatible': { label: 'S3', cls: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300' },
    sandbox: { label: 'DEMO', cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  }
  const pInfo = activeConnInfo
    ? providerMeta[activeConnInfo.provider] || providerMeta['s3-compatible']
    : null
  const providerBadge = pInfo ? (
    <span
      className={`mr-0.5 shrink-0 rounded-md px-1.5 py-0.5 font-mono-num text-[10px] font-semibold ${pInfo.cls}`}
    >
      {pInfo.label}
    </span>
  ) : null

  const closeSidebarOnMobile = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) setSidebarOpen(false)
  }

  return (
    <div className="ambient-mesh relative flex h-screen w-screen overflow-hidden">
      {/* Mobile Drawer Backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/45 backdrop-blur-xs md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Recessed macOS Left Rail (Overlay drawer on <768px so narrow screens never clip) */}
      {sidebarOpen && (
        <div
          className="fixed inset-y-0 left-0 z-40 h-full shadow-2xl md:static md:z-auto md:shadow-none"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        >
          <Sidebar
            lang={lang}
            dark={dark}
            isTauriMac={IS_TAURI_MAC}
            activeTab={activeTab}
            connections={state.connections}
            bucketsByConn={bucketsByConn}
            loadingConn={loadingConn}
            expandedConns={expandedConns}
            activeConn={activeConn}
            activeBucket={activeBucket}
            activeTransferCount={activeJobs.length}
            totalTransferSpeed={totalSpeed}
            totalTransfers={transfers.length}
            snapshotsCount={state.snapshotsCount ?? 0}
            version={state.version || '58.1.0'}
            availableUpdate={availableUpdate}
            onSelectTab={(tab) => {
              setActiveTab(tab)
              closeSidebarOnMobile()
            }}
            onCollapse={() => setSidebarOpen(false)}
            onOpenPalette={() => {
              closeSidebarOnMobile()
              setPaletteOpen(true)
            }}
            onToggleLang={() => setLang((l) => (l === 'zh' ? 'en' : 'zh'))}
            onToggleTheme={() => setDark((d) => !d)}
            onToggleTransfers={() => setTransfersOpen((v) => !v)}
            onOpenSnapshots={() => {
              closeSidebarOnMobile()
              setSnapshotsOpen(true)
            }}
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
                setInspectedKey(null)
                notify(
                  lang === 'zh'
                    ? `已创建存储桶「${res.bucket}」`
                    : `Created bucket "${res.bucket}"`,
                )
                return true
              } catch (err) {
                notify(err instanceof Error ? err.message : String(err), 'err')
                return false
              }
            }}
            onSelectBucket={(connId, bucket) => {
              setActiveConn(connId)
              setActiveBucket(bucket)
              setPrefix('')
              setInspectedKey(null)
              setSelectedKeys([])
              closeSidebarOnMobile()
            }}
            onDeleteConn={async (connId) => {
              try {
                await apiJson(`/api/connections/${encodeURIComponent(connId)}`, {
                  method: 'DELETE',
                })
                setBucketsByConn((m) => {
                  const next = { ...m }
                  delete next[connId]
                  return next
                })
                setExpandedConns((m) => {
                  const next = { ...m }
                  delete next[connId]
                  return next
                })
                notify(lang === 'zh' ? `已移除连接 ${connId}` : `Removed connection ${connId}`)
                const nextState = await refreshState(false)
                if (connId === activeConn) {
                  setActiveBucket('')
                  setPrefix('')
                  setInspectedKey(null)
                  setSelectedKeys([])
                  const fallback =
                    nextState?.connections.find((c) => c.isDefault) || nextState?.connections[0]
                  if (fallback) {
                    setActiveConn(fallback.id)
                    setExpandedConns((m) => ({ ...m, [fallback.id]: true }))
                    void loadBuckets(fallback.id, true)
                  } else {
                    setActiveConn('')
                  }
                }
              } catch (err) {
                notify(err instanceof Error ? err.message : String(err), 'err')
              }
            }}
            onOpenConnect={(tab = 'new') => {
              closeSidebarOnMobile()
              setConnectModal({ open: true, tab })
            }}
          />
        </div>
      )}

      {/* Floating Workspace Sheet Container */}
      <div
        className={`flex min-w-0 flex-1 gap-2 overflow-hidden py-2 pr-2 ${
          sidebarOpen ? 'pl-2 md:pl-0' : 'pl-2'
        }`}
      >
        <main className="workspace-sheet flex min-w-0 flex-1 flex-col overflow-hidden">
          {!activeBucket ? (
            <div className="flex h-full flex-col">
              <div
                data-tauri-drag-region
                className="flex h-[52px] shrink-0 items-center justify-between border-b px-5"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex items-center">{headerLeading}</div>
                <div className="flex items-center">{copilotTrigger}</div>
              </div>
              <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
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
                <div className="text-sm font-medium">{t(lang, 'selectBucketHint')}</div>
                <button
                  type="button"
                  onClick={() => setConnectModal({ open: true, tab: 'new' })}
                  className="btn-primary rounded-xl px-4 py-1.5 text-xs font-medium"
                >
                  + {t(lang, 'addConnection')}
                </button>
              </div>
            </div>
          ) : activeTab === 'objects' ? (
            <ObjectExplorer
              lang={lang}
              conn={activeConn}
              bucket={activeBucket}
              prefix={prefix}
              selectedKeys={selectedKeys}
              transfers={transfers}
              modalOpen={anyModalOpen}
              providerBadge={providerBadge}
              headerLeading={headerLeading}
              headerTrailing={copilotTrigger}
              onPrefixChange={setPrefix}
              onSelectedKeysChange={setSelectedKeys}
              onInspectedKeyChange={setInspectedKey}
              onOpenLakehouse={() => {
                setActiveTab('insights')
                setInsightsMode({ mode: 'lakehouse', nonce: Date.now() })
              }}
              onOpenCopySync={(keys) => setCopyModal({ open: true, keys })}
              onAskCopilot={(p) => {
                setCopilotOpen(true)
                setQueuedPrompt(p)
              }}
              onNotify={notify}
            />
          ) : activeTab === 'insights' ? (
            <SpaceAnalyticsView
              lang={lang}
              conn={activeConn}
              bucket={activeBucket}
              prefix={prefix}
              initialMode={insightsMode}
              headerLeading={headerLeading}
              headerTrailing={copilotTrigger}
              onDrillPrefix={(p) => setPrefix(p)}
              onJumpToObject={(key) => {
                const slash = key.lastIndexOf('/')
                setPrefix(slash >= 0 ? key.slice(0, slash + 1) : '')
                setActiveTab('objects')
              }}
              onAskCopilot={(p) => {
                setCopilotOpen(true)
                setQueuedPrompt(p)
              }}
              onNotify={notify}
            />
          ) : (
            <GovernanceOpsView
              lang={lang}
              conn={activeConn}
              bucket={activeBucket}
              prefix={prefix}
              refreshNonce={govRefreshNonce}
              focusTool={govFocusTool}
              headerLeading={headerLeading}
              headerTrailing={copilotTrigger}
              onOpenFixModal={(snap, onApplied) => setFixModal({ snap, onApplied })}
              onAskCopilot={(p) => {
                setCopilotOpen(true)
                setQueuedPrompt(p)
              }}
              onNotify={notify}
            />
          )}
        </main>

        {/* Floating Copilot Sheet (glides in cleanly beside the main sheet) */}
        <CopilotSidebar
          lang={lang}
          open={copilotOpen}
          configured={Boolean(state.configured)}
          model={state.model || null}
          conn={activeConn}
          bucket={activeBucket}
          prefix={prefix}
          inspectedKey={inspectedKey}
          selectedKeys={selectedKeys}
          activeTab={activeTab}
          queuedPrompt={queuedPrompt}
          onConsumeQueuedPrompt={() => setQueuedPrompt(null)}
          onOpenModelSetup={() => setModelModalOpen(true)}
          onJumpUri={(u) => void jumpToUri(u)}
          onClose={() => setCopilotOpen(false)}
        />
      </div>

      {/* Modals & Floating Drawers */}
      <ConnectCloudModal
        lang={lang}
        open={connectModal.open}
        initialTab={connectModal.tab}
        catalog={state.providerCatalog || []}
        onClose={() => setConnectModal((m) => ({ ...m, open: false }))}
        onSaved={() => void refreshState(false)}
        onNotify={notify}
      />

      <ModelSetupModal
        lang={lang}
        open={modelModalOpen}
        presets={state.modelPresets || []}
        onClose={() => setModelModalOpen(false)}
        onSaved={() => void refreshState(false)}
        onNotify={notify}
      />

      <CopySyncModal
        lang={lang}
        open={copyModal.open}
        sourceConn={activeConn}
        sourceBucket={activeBucket}
        sourcePrefix={prefix}
        sourceKeys={copyModal.keys}
        connections={state.connections}
        bucketsByConn={bucketsByConn}
        onClose={() => setCopyModal({ open: false, keys: [] })}
        onStarted={() => {
          setTransfersOpen(true)
          notify(lang === 'zh' ? '已启动流式传输任务' : 'Streaming transfer started')
        }}
        onNotify={notify}
      />

      <SafeFixDiffModal
        lang={lang}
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
        lang={lang}
        open={snapshotsOpen}
        onClose={() => setSnapshotsOpen(false)}
        onRolledBack={() => {
          void refreshState(false)
          setGovRefreshNonce((n) => n + 1)
        }}
        onNotify={notify}
      />

      <CommandPaletteModal
        lang={lang}
        open={paletteOpen}
        connections={state.connections}
        bucketsByConn={bucketsByConn}
        onClose={() => setPaletteOpen(false)}
        onSelectBucket={(c, b) => {
          setActiveConn(c)
          setActiveBucket(b)
          setPrefix('')
          setInspectedKey(null)
        }}
        onSelectTab={setActiveTab}
        onOpenInsightsMode={(mode) => setInsightsMode({ mode, nonce: Date.now() })}
        onOpenGovTool={(tool, xrayUrl) => setGovFocusTool({ tool, xrayUrl, nonce: Date.now() })}
        onJumpUri={(u) => void jumpToUri(u)}
        onAskCopilot={(prompt) => {
          setCopilotOpen(true)
          setQueuedPrompt(prompt)
        }}
        onOpenConnect={() => setConnectModal({ open: true, tab: 'new' })}
        onOpenModel={() => setModelModalOpen(true)}
        onToggleTheme={() => setDark((d) => !d)}
        onToggleCopilot={() => setCopilotOpen((v) => !v)}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
      />

      <TransfersDrawer
        lang={lang}
        open={transfersOpen}
        jobs={transfers}
        onClose={() => setTransfersOpen(false)}
      />

      {/* Frosted Glass Floating Toasts */}
      <div className="pointer-events-none fixed right-5 bottom-5 z-50 flex flex-col gap-2">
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
