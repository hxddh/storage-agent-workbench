import { AlertCircle, CheckCircle2, FolderOpen, PanelLeft, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, checkForUpdate, fetchOpsSnapshot, qs } from './api'
import { BrandMark } from './components/BrandMark'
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
import type {
  ActiveTab,
  AgentUiEffect,
  BucketInfo,
  InsightSummaryActionCard,
  OpsSnapshot,
  SafeFixActionCard,
  SqlResultActionCard,
  TransferJob,
  WorkbenchState,
} from './types'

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
const IS_TAURI_RUNTIME = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const IS_TAURI_BOOT_ORIGIN =
  typeof window !== 'undefined' &&
  (window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost')

async function invokeTauri<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  try {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: (c: string, a?: Record<string, unknown>) => Promise<T> }
      }
    ).__TAURI_INTERNALS__
    if (typeof internals?.invoke === 'function') {
      return await internals.invoke(cmd, args)
    }
  } catch {
    // Not in Tauri IPC context or command unavailable
  }
  return null
}

function DesktopBootScreen(props: { lang: Lang; error: string; onRetry: () => void }) {
  const [timedOut, setTimedOut] = useState(false)
  const [nativeErr, setNativeErr] = useState('')

  useEffect(() => {
    const readNative = () => {
      const msg = (window as unknown as { __SAGENT_BOOT_ERROR__?: string }).__SAGENT_BOOT_ERROR__
      if (msg) setNativeErr(msg)
    }
    readNative()
    if (IS_TAURI_BOOT_ORIGIN) {
      void invokeTauri<string | null>('get_boot_error').then((msg) => {
        if (msg) setNativeErr(msg)
      })
    }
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
    const timer = window.setTimeout(() => setTimedOut(true), 12_000)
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
      data-tauri-drag-region="deep"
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
        <BrandMark className={`h-7 w-7 ${effectiveError ? '' : 'animate-pulse'}`} />
      </div>
      <div className="text-center">
        <div className="text-[14px] font-semibold tracking-[-0.02em]">Storage Agent</div>
        <div className="mt-1 max-w-sm px-4 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          {effectiveError || t(props.lang, 'bootingEngine')}
        </div>
      </div>
      {effectiveError && (
        <button
          type="button"
          onClick={() => {
            setTimedOut(false)
            setNativeErr('')
            if (IS_TAURI_RUNTIME) {
              void invokeTauri('retry_sidecar').then((res) => {
                if (res === null) props.onRetry()
              })
            } else {
              props.onRetry()
            }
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
  const [isFullscreen, setIsFullscreen] = useState(false)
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
  const [viewRefreshNonce, setViewRefreshNonce] = useState(0)
  const userNavigatedRef = useRef(false)
  const bucketsSeqRef = useRef<Record<string, number>>({})

  const [bucketsByConn, setBucketsByConn] = useState<Record<string, BucketInfo[]>>({})
  const [loadingConn, setLoadingConn] = useState<Record<string, boolean>>({})
  const [expandedConns, setExpandedConns] = useState<Record<string, boolean>>({})

  const [copilotOpen, setCopilotOpen] = useState(false)
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null)
  const [externalInspect, setExternalInspect] = useState<{
    key: string
    tab?: 'preview' | 'sql' | 'meta' | 'versions'
    sql?: string
    nonce: number
  } | null>(null)
  const [insightsInventory, setInsightsInventory] = useState<{
    bucket: string
    manifestKey: string | null
    nonce: number
  } | null>(null)
  const [connectModal, setConnectModal] = useState<{ open: boolean; tab: 'new' | 'discover' }>({
    open: false,
    tab: 'new',
  })
  const [modelModalOpen, setModelModalOpen] = useState(false)
  const [copyModal, setCopyModal] = useState<{ open: boolean; keys: string[] }>({
    open: false,
    keys: [],
  })
  const [fixModal, setFixModal] = useState<{
    snap: OpsSnapshot | null
    mode?: 'apply' | 'rollback'
    onApplied: () => void
  }>({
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
  const [toasts, setToasts] = useState<
    Array<{
      id: string
      msg: string
      tone: 'ok' | 'err'
      actionLabel?: string
      onAction?: () => void
    }>
  >([])

  const notify = useCallback(
    (msg: string, tone: 'ok' | 'err' = 'ok', action?: { label: string; onClick: () => void }) => {
      const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      setToasts((prev) => [
        ...prev.slice(-3),
        { id, msg, tone, actionLabel: action?.label, onAction: action?.onClick },
      ])
      setTimeout(
        () => {
          setToasts((prev) => prev.filter((x) => x.id !== id))
        },
        action ? 5200 : 3400,
      )
    },
    [],
  )

  const navigateLocation = useCallback((connId: string, bucketName: string, nextPrefix = '') => {
    userNavigatedRef.current = true
    setActiveConn(connId)
    setActiveBucket(bucketName)
    setPrefix(nextPrefix)
    setInspectedKey(null)
    setExternalInspect(null)
    setInsightsInventory(null)
    setSelectedKeys([])
  }, [])

  const handlePrefixChange = useCallback((nextPrefix: string) => {
    userNavigatedRef.current = true
    setPrefix(nextPrefix)
    setSelectedKeys([])
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    writePref('sagent.dark', dark ? '1' : '0')
    if (IS_TAURI_RUNTIME) {
      void invokeTauri('set_window_theme', { dark })
    }
  }, [dark])

  useEffect(() => {
    writePref('sagent.lang', lang)
  }, [lang])

  useEffect(() => {
    document.title = activeBucket ? `${activeBucket} — Storage Agent` : 'Storage Agent'
  }, [activeBucket])

  useEffect(() => {
    if (typeof window === 'undefined' || window.innerWidth >= 768) {
      writePref('sagent.sidebar', sidebarOpen ? '1' : '0')
    }
  }, [sidebarOpen])

  useEffect(() => {
    if (IS_TAURI_RUNTIME) {
      void invokeTauri<boolean>('is_window_fullscreen').then((val) => {
        if (typeof val === 'boolean') setIsFullscreen(val)
      })
    }
    const onFullscreen = (ev: Event) => {
      setIsFullscreen(Boolean((ev as CustomEvent<boolean>).detail))
    }
    window.addEventListener('sagent:fullscreen', onFullscreen)
    return () => window.removeEventListener('sagent:fullscreen', onFullscreen)
  }, [])

  const bootedRef = useRef(false)
  bootedRef.current = Boolean(state)

  const overlayStateRef = useRef({
    paletteOpen: false,
    connectOpen: false,
    modelOpen: false,
    copyOpen: false,
    fixOpen: false,
    snapshotsOpen: false,
    transfersOpen: false,
    copilotOpen: false,
    sidebarOpen: false,
  })
  overlayStateRef.current = {
    paletteOpen,
    connectOpen: connectModal.open,
    modelOpen: modelModalOpen,
    copyOpen: copyModal.open,
    fixOpen: Boolean(fixModal.snap),
    snapshotsOpen,
    transfersOpen,
    copilotOpen,
    sidebarOpen,
  }

  useEffect(() => {
    const isTypingTarget = (target: HTMLElement | null) =>
      Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      )

    const isBlockingModalOpen = () => {
      const ov = overlayStateRef.current
      return (
        ov.paletteOpen ||
        ov.connectOpen ||
        ov.modelOpen ||
        ov.copyOpen ||
        ov.fixOpen ||
        ov.snapshotsOpen ||
        ov.transfersOpen ||
        Boolean(document.querySelector('[role="dialog"]'))
      )
    }

    const onKey = (e: KeyboardEvent) => {
      if (!bootedRef.current) return
      const mod = e.metaKey || e.ctrlKey
      const keyLower = e.key.toLowerCase()
      const plainMod = mod && !e.shiftKey && !e.altKey
      const ov = overlayStateRef.current

      // Browser-friendly Copilot alias (Cmd/Ctrl+Shift+L doesn't collide with browser address bar)
      if (mod && e.shiftKey && !e.altKey && keyLower === 'l') {
        if (isBlockingModalOpen()) return
        e.preventDefault()
        setCopilotOpen((v) => !v)
        return
      }

      // In desktop Tauri runtime, native NSMenu/Menu accelerators own these shortcuts via `sagent:menu`
      if (plainMod && !IS_TAURI_RUNTIME) {
        if (keyLower === 'k') {
          if (ov.paletteOpen) {
            e.preventDefault()
            setPaletteOpen(false)
          } else if (!isBlockingModalOpen()) {
            e.preventDefault()
            setPaletteOpen(true)
          }
          return
        }
        if (keyLower === 'l') {
          if (isBlockingModalOpen()) return
          e.preventDefault()
          setCopilotOpen((v) => !v)
          return
        }
        if (keyLower === 'b') {
          if (isBlockingModalOpen()) return
          e.preventDefault()
          setSidebarOpen((v) => !v)
          return
        }
        if (keyLower === 'n') {
          if (isBlockingModalOpen()) return
          e.preventDefault()
          setConnectModal({ open: true, tab: 'new' })
          return
        }
        if (e.key === ',') {
          if (isBlockingModalOpen() && !ov.modelOpen) return
          e.preventDefault()
          setModelModalOpen(true)
          return
        }
        if (['1', '2', '3'].includes(e.key)) {
          if (!isBlockingModalOpen() && !isTypingTarget(e.target as HTMLElement | null)) {
            e.preventDefault()
            setActiveTab(e.key === '1' ? 'objects' : e.key === '2' ? 'insights' : 'governance')
          }
          return
        }
      }

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return
        if (ov.paletteOpen) {
          e.preventDefault()
          setPaletteOpen(false)
          return
        }
        if (ov.fixOpen) {
          e.preventDefault()
          setFixModal({ snap: null, onApplied: () => {} })
          return
        }
        if (ov.copyOpen) {
          e.preventDefault()
          setCopyModal({ open: false, keys: [] })
          return
        }
        if (ov.modelOpen) {
          e.preventDefault()
          setModelModalOpen(false)
          return
        }
        if (ov.connectOpen) {
          e.preventDefault()
          setConnectModal((m) => ({ ...m, open: false }))
          return
        }
        if (ov.snapshotsOpen) {
          e.preventDefault()
          setSnapshotsOpen(false)
          return
        }
        if (ov.transfersOpen) {
          e.preventDefault()
          setTransfersOpen(false)
          return
        }
        if (isTypingTarget(e.target as HTMLElement | null)) return
        if (ov.copilotOpen && window.innerWidth < 1280) {
          e.preventDefault()
          setCopilotOpen(false)
          return
        }
        if (ov.sidebarOpen && window.innerWidth < 768) {
          e.preventDefault()
          setSidebarOpen(false)
        }
      }
    }

    const onMenu = (ev: Event) => {
      if (!bootedRef.current) return
      const action = (ev as CustomEvent<string>).detail
      const ov = overlayStateRef.current
      if (action === 'connect') {
        if (!isBlockingModalOpen()) setConnectModal({ open: true, tab: 'new' })
      } else if (action === 'palette') {
        if (ov.paletteOpen) setPaletteOpen(false)
        else if (!isBlockingModalOpen()) setPaletteOpen(true)
      } else if (action === 'settings') {
        if (!isBlockingModalOpen() || ov.modelOpen) setModelModalOpen(true)
      } else if (action === 'refresh') {
        setViewRefreshNonce((n) => n + 1)
        setGovRefreshNonce((n) => n + 1)
      } else if (action === 'sidebar') {
        if (!isBlockingModalOpen()) setSidebarOpen((v) => !v)
      } else if (action === 'agent' || action === 'copilot') {
        if (!isBlockingModalOpen()) setCopilotOpen((v) => !v)
      } else if (
        action === 'tab:objects' ||
        action === 'tab:insights' ||
        action === 'tab:governance'
      ) {
        if (
          !isBlockingModalOpen() &&
          !isTypingTarget(document.activeElement as HTMLElement | null)
        ) {
          setActiveTab(
            action === 'tab:objects'
              ? 'objects'
              : action === 'tab:insights'
                ? 'insights'
                : 'governance',
          )
        }
      }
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
      const seq = (bucketsSeqRef.current[connId] || 0) + 1
      bucketsSeqRef.current[connId] = seq
      setLoadingConn((m) => ({ ...m, [connId]: true }))
      try {
        const res = await apiJson<{ ok: boolean; bucketDetails?: BucketInfo[]; error?: string }>(
          `/api/buckets${qs({ conn: connId })}`,
        )
        if (bucketsSeqRef.current[connId] !== seq) return []
        const list = res.bucketDetails || []
        setBucketsByConn((m) => ({ ...m, [connId]: list }))
        if (!res.ok && res.error) notify(res.error, 'err')
        if (autoSelectFirst && list.length > 0 && !userNavigatedRef.current) {
          setActiveConn(connId)
          setActiveBucket((cur) => cur || list[0]!.name)
          setPrefix('')
        }
        return list
      } catch (err) {
        if (bucketsSeqRef.current[connId] === seq) {
          notify(err instanceof Error ? err.message : String(err), 'err')
        }
        return []
      } finally {
        if (bucketsSeqRef.current[connId] === seq) {
          setLoadingConn((m) => ({ ...m, [connId]: false }))
        }
      }
    },
    [notify],
  )

  const refreshState = useCallback(
    async (init = false): Promise<WorkbenchState | null> => {
      if (IS_TAURI_BOOT_ORIGIN) return null
      try {
        setBootError('')
        const s = await apiJson<WorkbenchState>('/api/state')
        setState(s)
        if (init) {
          setTransfers(s.transfers || [])
        }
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
    if (!IS_TAURI_BOOT_ORIGIN) {
      void refreshState(true)
    }
  }, [refreshState])

  const hasBooted = Boolean(state)
  useEffect(() => {
    if (!hasBooted) return
    const settledIds = new Set<string>()
    const es = new EventSource('/api/transfers/stream')
    es.addEventListener('init', (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { jobs: TransferJob[] }
        const jobs = d.jobs || []
        for (const j of jobs) {
          if (j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled') {
            settledIds.add(j.id)
          }
        }
        setTransfers(jobs)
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
        const isTerminal =
          job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'
        if (isTerminal && !settledIds.has(job.id)) {
          settledIds.add(job.id)
          if (job.status === 'completed' || job.itemsDone > 0) {
            setViewRefreshNonce((n) => n + 1)
          }
        }
      } catch {
        // ignore
      }
    })
    return () => es.close()
  }, [hasBooted])

  useEffect(() => {
    const onDownloadDone = (ev: Event) => {
      const detail = (ev as CustomEvent<{ ok?: boolean; fileName?: string; savedPath?: string }>)
        .detail
      const fileName = detail?.fileName || 'file'
      if (detail?.ok) {
        notify(
          lang === 'zh' ? `已保存到下载：${fileName}` : `Saved to Downloads: ${fileName}`,
          'ok',
          IS_TAURI_RUNTIME && detail.savedPath
            ? {
                label: lang === 'zh' ? '在访达中显示' : 'Show in Finder',
                onClick: () => {
                  void invokeTauri('reveal_in_finder', { path: detail.savedPath })
                },
              }
            : undefined,
        )
      } else {
        notify(lang === 'zh' ? `下载失败：${fileName}` : `Download failed: ${fileName}`, 'err')
      }
    }
    window.addEventListener('sagent:download-done', onDownloadDone)
    return () => window.removeEventListener('sagent:download-done', onDownloadDone)
  }, [lang, notify])

  const autoUpdateEnabled = Boolean(state?.autoUpdateCheck && !state?.updateCheckDisabledByEnv)
  useEffect(() => {
    if (!hasBooted || !autoUpdateEnabled) {
      if (!autoUpdateEnabled) setAvailableUpdate(null)
      return
    }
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
  }, [hasBooted, autoUpdateEnabled])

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
    navigateLocation(nextConn, targetBucket, targetPrefix)
    setActiveTab('objects')
    if (rest && !rest.endsWith('/')) {
      setExternalInspect({ key: rest, tab: 'preview', nonce: Date.now() })
    }
    if (!matchedConn) {
      notify(
        lang === 'zh'
          ? `未在已配置连接中发现桶「${targetBucket}」，已尝试在当前连接打开`
          : `Bucket "${targetBucket}" not found in connected accounts; opening in active connection`,
        'err',
      )
    }
  }

  const handleAgentUiEffect = (effect: AgentUiEffect) => {
    if (effect.kind === 'refresh_views') {
      setViewRefreshNonce((n) => n + 1)
      setGovRefreshNonce((n) => n + 1)
      void refreshState(false)
    }
  }

  const handlePreviewSafeFixCard = async (card: SafeFixActionCard) => {
    try {
      let snap: OpsSnapshot | null = null
      if (card.snapshotId) {
        const res = await fetchOpsSnapshot(card.snapshotId)
        snap = res.snapshot
      } else if (card.actionId) {
        snap = await apiJson<OpsSnapshot>('/api/ops/fix/preview', {
          method: 'POST',
          body: JSON.stringify({
            conn: card.connectionId,
            bucket: card.bucket,
            actionId: card.actionId,
          }),
        })
      }
      if (snap) {
        const modalSnap = card.rollback
          ? {
              ...snap,
              title: card.title || snap.title,
              diff: card.diff ?? snap.diff,
              terraformHcl: card.terraformHcl ?? snap.terraformHcl,
            }
          : snap
        setFixModal({
          snap: modalSnap,
          mode: card.rollback ? 'rollback' : 'apply',
          onApplied: () => {
            setGovRefreshNonce((n) => n + 1)
            setViewRefreshNonce((n) => n + 1)
          },
        })
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  const handleOpenSqlStudioCard = (card: SqlResultActionCard) => {
    if (!card.bucket || !card.key) return
    const connId = card.connectionId || activeConn
    if (!state.connections.some((c) => c.id === connId)) {
      notify(
        lang === 'zh'
          ? `连接「${connId}」已不存在，请先重新连接后再打开`
          : `Connection "${connId}" no longer exists; reconnect before opening`,
        'err',
      )
      return
    }
    const slash = card.key.lastIndexOf('/')
    const parentPrefix = slash >= 0 ? card.key.slice(0, slash + 1) : ''
    setExpandedConns((m) => ({ ...m, [connId]: true }))
    if (!bucketsByConn[connId]) void loadBuckets(connId, false)
    navigateLocation(connId, card.bucket, parentPrefix)
    setActiveTab('objects')
    setExternalInspect({ key: card.key, tab: 'sql', sql: card.sql, nonce: Date.now() })
  }

  const handleOpenInsightCard = (card: InsightSummaryActionCard, useInventory = false) => {
    if (!card.bucket) return
    const connId = card.connectionId || activeConn
    if (!state.connections.some((c) => c.id === connId)) {
      notify(
        lang === 'zh'
          ? `连接「${connId}」已不存在，请先重新连接后再打开`
          : `Connection "${connId}" no longer exists; reconnect before opening`,
        'err',
      )
      return
    }
    setExpandedConns((m) => ({ ...m, [connId]: true }))
    if (!bucketsByConn[connId]) void loadBuckets(connId, false)
    navigateLocation(connId, card.bucket, card.prefix || '')
    setActiveTab('insights')
    if (card.subtype === 'lakehouse') {
      setInsightsMode({ mode: 'lakehouse', nonce: Date.now() })
    } else {
      setInsightsMode({ mode: 'space', nonce: Date.now() })
      if ((useInventory || card.subtype === 'inventory') && card.inventoryManifestKey) {
        setInsightsInventory({
          bucket: card.inventoryBucket || card.bucket,
          manifestKey: card.inventoryManifestKey,
          nonce: Date.now(),
        })
      } else {
        setInsightsInventory({
          bucket: card.bucket,
          manifestKey: null,
          nonce: Date.now(),
        })
      }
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
    paletteOpen ||
    transfersOpen

  const headerLeading = (
    <button
      type="button"
      onClick={() => setSidebarOpen((v) => !v)}
      title={`${t(lang, 'toggleSidebar')} (⌘B)`}
      className={`btn-ghost mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-[margin] duration-150 ${
        sidebarOpen ? 'md:hidden' : ''
      } ${!sidebarOpen && IS_TAURI_MAC && !isFullscreen ? 'ml-[66px]' : ''}`}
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
        title="Agent (⌘L)"
        className={`relative flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium transition ${
          copilotOpen ? 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-300' : 'btn-ghost'
        }`}
      >
        <BrandMark className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">{t(lang, 'agent')}</span>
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
  const fixConnInfo = fixModal.snap?.connectionId
    ? state.connections.find((c) => c.id === fixModal.snap!.connectionId)
    : activeConnInfo

  const closeSidebarOnMobile = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) setSidebarOpen(false)
  }

  const handleToggleAutoUpdate = async (enabled: boolean) => {
    try {
      const res = await apiJson<{
        autoUpdateCheck: boolean
        updateCheckDisabledByEnv: boolean
      }>('/api/config', {
        method: 'POST',
        body: JSON.stringify({ autoUpdateCheck: enabled }),
      })
      setState((prev) =>
        prev
          ? {
              ...prev,
              autoUpdateCheck: res.autoUpdateCheck,
              updateCheckDisabledByEnv: res.updateCheckDisabledByEnv,
            }
          : prev,
      )
      if (!res.autoUpdateCheck) {
        setAvailableUpdate(null)
      }
      notify(
        lang === 'zh'
          ? res.autoUpdateCheck
            ? '已开启自动检查更新'
            : '已关闭自动检查更新'
          : res.autoUpdateCheck
            ? 'Automatic update checks enabled'
            : 'Automatic update checks disabled',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  const handleManualUpdateCheck = async () => {
    const res = await checkForUpdate({ manual: true, force: true })
    if (res.updateAvailable && res.latestVersion && res.releaseUrl) {
      setAvailableUpdate({ version: res.latestVersion, url: res.releaseUrl })
    } else if (res.checked) {
      setAvailableUpdate(null)
    }
    return res
  }

  return (
    <div className="ambient-mesh animate-app-reveal relative flex h-screen w-screen overflow-hidden">
      {/* Mobile Drawer Backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/45 backdrop-blur-xs md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Recessed macOS Left Rail (Overlay drawer on <768px so narrow screens never clip) */}
      {sidebarOpen && (
        <div className="fixed inset-y-0 left-0 z-40 h-full bg-[var(--bg-sidebar)] shadow-2xl md:static md:z-auto md:bg-transparent md:shadow-none">
          <Sidebar
            lang={lang}
            dark={dark}
            isTauriMac={IS_TAURI_MAC}
            isFullscreen={isFullscreen}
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
            version={state.version || '60.0.0'}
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
            onToggleTransfers={() => {
              closeSidebarOnMobile()
              setTransfersOpen((v) => !v)
            }}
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
                navigateLocation(connId, res.bucket, '')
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
              navigateLocation(connId, bucket, '')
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
                    userNavigatedRef.current = false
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
        data-tauri-drag-region
        className={`flex min-w-0 flex-1 gap-2 overflow-hidden py-2 pr-2 ${
          sidebarOpen ? 'pl-2 md:pl-0' : 'pl-2'
        }`}
      >
        <main className="workspace-sheet flex min-w-0 flex-1 flex-col overflow-hidden">
          {!activeBucket ? (
            <div className="flex h-full flex-col">
              <div
                data-tauri-drag-region="deep"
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
              provider={activeConnInfo?.provider}
              bucket={activeBucket}
              prefix={prefix}
              refreshNonce={viewRefreshNonce}
              selectedKeys={selectedKeys}
              transfers={transfers}
              modalOpen={anyModalOpen}
              maxUploadBytes={
                activeConn === 'sandbox' ? state.sandboxMaxUploadBytes : state.maxUploadBytes
              }
              externalInspect={externalInspect}
              onConsumeExternalInspect={() => setExternalInspect(null)}
              headerLeading={headerLeading}
              headerTrailing={copilotTrigger}
              onPrefixChange={handlePrefixChange}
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
              provider={activeConnInfo?.provider}
              bucket={activeBucket}
              prefix={prefix}
              refreshNonce={viewRefreshNonce}
              initialMode={insightsMode}
              initialInventory={insightsInventory}
              onConsumeInitialInventory={() => setInsightsInventory(null)}
              headerLeading={headerLeading}
              headerTrailing={copilotTrigger}
              onDrillPrefix={handlePrefixChange}
              onJumpToObject={(key) => {
                const slash = key.lastIndexOf('/')
                handlePrefixChange(slash >= 0 ? key.slice(0, slash + 1) : '')
                setActiveTab('objects')
                setExternalInspect({ key, tab: 'preview', nonce: Date.now() })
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
          onUiEffect={handleAgentUiEffect}
          onPreviewSafeFix={(card) => void handlePreviewSafeFixCard(card)}
          onOpenSnapshots={() => setSnapshotsOpen(true)}
          onOpenSqlStudio={handleOpenSqlStudioCard}
          onOpenInsight={handleOpenInsightCard}
          onOpenTransfers={() => setTransfersOpen(true)}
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
        autoUpdateCheck={Boolean(state.autoUpdateCheck)}
        updateCheckDisabledByEnv={Boolean(state.updateCheckDisabledByEnv)}
        availableUpdate={availableUpdate}
        onToggleAutoUpdate={handleToggleAutoUpdate}
        onManualUpdateCheck={handleManualUpdateCheck}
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
        onEnsureBuckets={(connId) => {
          if (!bucketsByConn[connId]) void loadBuckets(connId, false)
        }}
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
        conn={fixModal.snap?.connectionId || activeConn}
        provider={fixConnInfo?.provider}
        mode={fixModal.mode}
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
        onSelectBucket={(c, b) => navigateLocation(c, b, '')}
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
        onNotify={notify}
        onClose={() => setTransfersOpen(false)}
      />

      {/* Frosted Glass Floating Toasts */}
      <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2 sm:right-5 sm:bottom-5 sm:max-w-md">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="surface-glass animate-modal pointer-events-auto flex max-w-full items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium"
          >
            {toast.tone === 'err' ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-500" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
            )}
            <span className="break-words">{toast.msg}</span>
            {toast.actionLabel && toast.onAction && (
              <button
                type="button"
                onClick={toast.onAction}
                className="ml-1 shrink-0 rounded-lg bg-indigo-500/12 px-2 py-0.5 text-[11px] font-medium text-indigo-600 transition hover:bg-indigo-500/20 dark:text-indigo-300"
              >
                {toast.actionLabel}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
