import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react'
import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { apiJson, checkForUpdate, messageOf, qs, serverText, setServerTextLang } from './api'
import {
  CHANGE_EVENT,
  type ChangeEventDetail,
  ChangesModal,
  ChangesProvider,
  useChangeFlow,
} from './changes'
import { BrandMark } from './components/BrandMark'
import { CheckupDialog } from './components/CheckupDialog'
import { CommandPaletteModal } from './components/CommandPalette'
import { CopilotSidebar } from './components/CopilotSidebar'
import { Dialog } from './components/Dialog'
import { GovernanceOpsView } from './components/GovernanceOpsView'
import { HomeView } from './components/HomeView'
import { Kept } from './components/Kept'
import { LinkCheckDialog } from './components/LinkCheckDialog'
import { ConnectCloudModal, ModelSetupModal, TransfersDrawer } from './components/Modals'
import { type FileCommands, ObjectExplorer } from './components/ObjectExplorer'
import { ShellProvider, type ShellState, StatusBar, Toolbar } from './components/Shell'
import { Sidebar } from './components/Sidebar'
import { SpaceAnalyticsView } from './components/SpaceAnalyticsView'
import { TransferDialog, type TransferRequest } from './components/TransferDialog'
import {
  type MenuAction,
  onMenu,
  progressOf,
  setBadge,
  setLanguage,
  setMenuState,
  setProgress,
} from './desktop'
import { guard, heldBy, onHeld, setDiscardPrompt } from './dirty'
import { type Lang, t } from './i18n'
import { forgetLists } from './lists'
import { IS_MAC, isTyping, revealLabel } from './platform'
import type {
  ActiveTab,
  BucketInfo,
  FixCard,
  InsightCard,
  SqlCard,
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

function writePref(key: string, value: string | null) {
  try {
    if (value === null) return window.localStorage.removeItem(key)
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
      className="flex h-screen w-screen flex-col items-center justify-center gap-4 select-none"
    >
      <BrandMark className={`h-7 w-7 ${effectiveError ? '' : 'animate-pulse'}`} />
      <div className="text-center">
        <div className="text-base font-semibold ">Storage Agent</div>
        <div className="mt-1 max-w-sm px-4 text-xs" style={{ color: 'var(--text-muted)' }}>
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
              void invokeTauri<boolean>('retry_sidecar').then((res) => {
                if (res === null) props.onRetry()
              })
            } else {
              props.onRetry()
            }
          }}
          className="btn-primary"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t(props.lang, 'bootRetry')}
        </button>
      )}
    </div>
  )
}

const DARK_QUERY = '(prefers-color-scheme: dark)'
const useSystemDark = () =>
  useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(DARK_QUERY)
      query.addEventListener('change', changed)
      return () => query.removeEventListener('change', changed)
    },
    () => window.matchMedia(DARK_QUERY).matches,
  )

const SIDEBAR = { min: 180, usual: 220, max: 480 }
const clampSidebar = (width: number) =>
  Math.round(Math.max(SIDEBAR.min, Math.min(SIDEBAR.max, width)))

const PLACE_KEY = 'sagent.place'
/** The desktop app has one window and comes back to it after a restart. A browser has many tabs. */
const placeStorage = () => (IS_TAURI_RUNTIME ? localStorage : sessionStorage)
interface Place {
  conn: string
  bucket: string
  prefix: string
  tab: ActiveTab
}
/** What the browser's back key returns to. `step` counts up, so that a step can be taken back. */
interface Step {
  place: Place
  step: number
}
const placeKey = (conn: string, bucket: string) => JSON.stringify([conn, bucket])
const stepNow = () => window.history.state as Step | null
const go = (by: -1 | 1) => {
  if (by > 0) window.history.forward()
  else if ((stepNow()?.step ?? 0) > 0) window.history.back()
}
const samePlace = (a: Place | undefined, b: Place) =>
  a?.conn === b.conn && a.bucket === b.bucket && a.prefix === b.prefix && a.tab === b.tab

/** In the order of the shortcuts. */
const TABS: ActiveTab[] = ['home', 'objects', 'insights', 'governance']
function lastPlace(): Place | null {
  try {
    const p = JSON.parse(placeStorage().getItem(PLACE_KEY) || 'null')
    const ok = [p?.conn, p?.bucket, p?.prefix].every((v) => typeof v === 'string') && p.bucket
    return ok && TABS.includes(p.tab) ? p : null
  } catch {
    return null
  }
}

/** Drag it, or use the arrow keys. A double click brings the usual width back. */
function SidebarHandle(props: { lang: Lang; width: number; onWidth: (width: number) => void }) {
  const set = (width: number) => props.onWidth(clampSidebar(width))
  return (
    // biome-ignore lint/a11y/useSemanticElements: a separator that can be moved is not an <hr>.
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={props.lang === 'zh' ? '侧边栏宽度' : 'Sidebar width'}
      aria-valuemin={SIDEBAR.min}
      aria-valuemax={SIDEBAR.max}
      aria-valuenow={props.width}
      onPointerDown={(e) => {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) set(e.clientX)
      }}
      onDoubleClick={() => set(SIDEBAR.usual)}
      onKeyDown={(e) => {
        const by = { ArrowLeft: -16, ArrowRight: 16 }[e.key]
        if (!by) return
        e.preventDefault()
        set(props.width + by)
      }}
      className="group absolute inset-y-0 right-0 z-10 hidden w-1.5 cursor-col-resize outline-none md:block"
    >
      <div className="mx-auto h-full w-0.5 rounded-full transition-colors group-hover:bg-[var(--accent-soft)] group-focus-visible:bg-[var(--accent-soft)]" />
    </div>
  )
}

export function App() {
  const [state, setState] = useState<WorkbenchState | null>(null)
  const [bootError, setBootError] = useState('')
  const [lang, setLang] = useState<Lang>(() =>
    readPref('sagent.lang', 'zh') === 'en' ? 'en' : 'zh',
  )
  setServerTextLang(lang)
  /** What the person chose. Without a choice the system decides. */
  const [theme, setTheme] = useState<'dark' | 'light' | null>(() => {
    const own = readPref('sagent.theme', '')
    return own === 'dark' || own === 'light' ? own : null
  })
  const systemDark = useSystemDark()
  const dark = theme ? theme === 'dark' : systemDark
  const toggleTheme = () => setTheme(dark ? 'light' : 'dark')
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) return false
    return readPref('sagent.sidebar', '1') !== '0'
  })

  const [activeConn, setActiveConn] = useState('sandbox')
  const [activeBucket, setActiveBucket] = useState('')
  const [prefix, setPrefix] = useState('')
  /** How often each connection was saved. The same name can be another account afterwards. */
  const [savedTimes, setSavedTimes] = useState<Record<string, number>>({})
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    clampSidebar(Number(readPref('sagent.sidebarWidth', '')) || SIDEBAR.usual),
  )
  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [checkupConn, setCheckupConn] = useState('')
  const [activeTab, setActiveTab] = useState<ActiveTab>('home')
  const [insightsMode, setInsightsMode] = useState<{
    mode: 'space' | 'lakehouse'
    nonce: number
  } | null>(null)
  const [govFocusTool, setGovFocusTool] = useState<{
    tool: 'undelete' | 'cors'
    nonce: number
  } | null>(null)
  const [govRefreshNonce, setGovRefreshNonce] = useState(0)
  const [viewRefreshNonce, setViewRefreshNonce] = useState(0)
  const userNavigatedRef = useRef(false)
  const bucketsSeqRef = useRef<Record<string, number>>({})

  const [bucketsByConn, setBucketsByConn] = useState<Record<string, BucketInfo[]>>({})
  const [connErrors, setConnErrors] = useState<Record<string, string>>({})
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
  const [connectModal, setConnectModal] = useState(false)
  const fileCommands = useRef<FileCommands>({})
  const [fileMenu, setFileMenu] = useState({ can: '', inspector: false })
  const onFileCommands = useCallback(
    (can: string, inspector: boolean) => setFileMenu({ can, inspector }),
    [],
  )
  const undoLast = useRef<() => boolean>(() => false)
  const [modelModalOpen, setModelModalOpen] = useState(false)
  const [linkCheck, setLinkCheck] = useState<{ url?: string } | null>(null)
  const [transfer, setTransfer] = useState<TransferRequest | null>(null)
  const [changesOpen, setChangesOpen] = useState(false)
  const [discard, setDiscard] = useState<((ok: boolean) => void) | null>(null)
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
        tone === 'err' ? 8000 : action ? 5200 : 3400,
      )
    },
    [],
  )

  const changes = useChangeFlow(lang, notify)
  const stepRef = useRef(stepNow()?.step ?? 0)
  /** How far the person can go back and forward. */
  const [trail, setTrail] = useState({ step: stepRef.current, last: stepRef.current })
  undoLast.current = changes.api.undoLast
  useEffect(() => setLanguage(lang), [lang])
  const transfersRef = useRef(transfers)
  transfersRef.current = transfers
  useEffect(() => setProgress(progressOf(transfers), heldBy()), [transfers])
  useEffect(() => onHeld(() => setProgress(progressOf(transfersRef.current), heldBy())), [])
  useEffect(() => setBadge(state?.pendingChanges ?? null), [state?.pendingChanges])
  useEffect(() => {
    if (!state) return
    const enabled = [
      'settings',
      'check-updates',
      'connect',
      'sidebar',
      'agent',
      'refresh',
      'palette',
      'tab:home',
    ] as MenuAction[]
    if (activeBucket) enabled.push('tab:objects', 'tab:insights', 'tab:governance')
    if (trail.step > 0) enabled.push('back')
    if (trail.step < trail.last) enabled.push('forward')
    enabled.push(...(fileMenu.can.split(',').filter(Boolean) as MenuAction[]))
    setMenuState({
      enabled,
      open: [
        ...(sidebarOpen ? (['sidebar'] as const) : []),
        ...(copilotOpen ? (['agent'] as const) : []),
        ...(fileMenu.inspector ? (['inspector'] as const) : []),
      ],
    })
  }, [state, activeBucket, trail, fileMenu, sidebarOpen, copilotOpen])

  useEffect(() => {
    setDiscardPrompt(
      () =>
        new Promise<boolean>((resolve) => {
          setDiscard(() => (ok: boolean) => {
            setDiscard(null)
            resolve(ok)
          })
        }),
    )
  }, [])

  const changedPlacesRef = useRef(new Set<string>())
  const navigateLocation = useCallback((connId: string, bucketName: string, nextPrefix = '') => {
    userNavigatedRef.current = true
    // A view that still shows this bucket from before has missed what was changed meanwhile.
    if (changedPlacesRef.current.delete(placeKey(connId, bucketName))) {
      setViewRefreshNonce((n) => n + 1)
      setGovRefreshNonce((n) => n + 1)
    }
    setActiveConn(connId)
    setActiveBucket(bucketName)
    // The other pages show the new bucket. The first page is about all of them.
    if (bucketName) setActiveTab((tab) => (tab === 'home' ? 'objects' : tab))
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
    writePref('sagent.theme', theme)
    if (IS_TAURI_RUNTIME) {
      void invokeTauri('set_window_theme', { dark, follow: theme === null })
    }
  }, [dark, theme])

  useEffect(() => {
    writePref('sagent.sidebarWidth', String(sidebarWidth))
  }, [sidebarWidth])

  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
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
    transfersOpen: false,
    copilotOpen: false,
    sidebarOpen: false,
  })
  overlayStateRef.current = {
    paletteOpen,
    connectOpen: connectModal,
    modelOpen: modelModalOpen,
    copyOpen: Boolean(transfer),
    transfersOpen,
    copilotOpen,
    sidebarOpen,
  }

  useEffect(() => {
    const isBlockingModalOpen = () => {
      const ov = overlayStateRef.current
      return (
        ov.paletteOpen ||
        ov.connectOpen ||
        ov.modelOpen ||
        ov.copyOpen ||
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

      if (plainMod && keyLower === 'z' && !isTyping(e.target) && !isBlockingModalOpen()) {
        if (undoLast.current()) e.preventDefault()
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
          setConnectModal(true)
          return
        }
        if (e.key === ',') {
          if (isBlockingModalOpen() && !ov.modelOpen) return
          e.preventDefault()
          setModelModalOpen(true)
          return
        }
        if (['1', '2', '3', '4'].includes(e.key)) {
          if (!isBlockingModalOpen() && !isTyping(e.target)) {
            e.preventDefault()
            setActiveTab(TABS[Number(e.key) - 1]!)
          }
          return
        }
      }

      // A browser has these keys itself. In the desktop app the page before the first one is the start
      // screen, which nobody wants to go back to.
      if (IS_TAURI_RUNTIME && !isTyping(e.target)) {
        const back = IS_MAC ? plainMod && e.key === '[' : e.altKey && e.key === 'ArrowLeft'
        const forward = IS_MAC ? plainMod && e.key === ']' : e.altKey && e.key === 'ArrowRight'
        if (back || forward) {
          e.preventDefault()
          if (isBlockingModalOpen()) return
          go(forward ? 1 : -1)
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
        if (ov.transfersOpen) {
          e.preventDefault()
          setTransfersOpen(false)
          return
        }
        if (isTyping(e.target)) return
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

    const stopMenu = onMenu((action) => {
      if (!bootedRef.current) return
      const ov = overlayStateRef.current
      if (action === 'connect') {
        if (!isBlockingModalOpen()) setConnectModal(true)
      } else if (action === 'palette') {
        if (ov.paletteOpen) setPaletteOpen(false)
        else if (!isBlockingModalOpen()) setPaletteOpen(true)
      } else if (action === 'settings' || action === 'check-updates') {
        if (!isBlockingModalOpen() || ov.modelOpen) setModelModalOpen(true)
      } else if (action === 'refresh') {
        guard(() => {
          setViewRefreshNonce((n) => n + 1)
          setGovRefreshNonce((n) => n + 1)
        })
      } else if (action === 'sidebar') {
        if (!isBlockingModalOpen()) setSidebarOpen((v) => !v)
      } else if (action === 'agent') {
        if (!isBlockingModalOpen()) setCopilotOpen((v) => !v)
      } else if (
        action === 'tab:objects' ||
        action === 'tab:home' ||
        action === 'tab:insights' ||
        action === 'tab:governance'
      ) {
        if (!isBlockingModalOpen()) {
          const tab = action.slice(4) as ActiveTab
          setActiveTab(tab)
        }
      } else if (isBlockingModalOpen()) {
        return
      } else if (action === 'back' || action === 'forward') {
        go(action === 'back' ? -1 : 1)
      } else {
        fileCommands.current[action]?.()
      }
    })
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      stopMenu()
    }
  }, [])

  const loadBuckets = useCallback(async (connId: string, autoSelectFirst = false) => {
    const seq = (bucketsSeqRef.current[connId] || 0) + 1
    bucketsSeqRef.current[connId] = seq
    setLoadingConn((m) => ({ ...m, [connId]: true }))
    try {
      const res = await apiJson<{ buckets: BucketInfo[] }>(`/api/buckets${qs({ conn: connId })}`)
      if (bucketsSeqRef.current[connId] !== seq) return []
      const list = res.buckets
      setConnErrors(({ [connId]: _, ...rest }) => rest)
      setBucketsByConn((m) => ({ ...m, [connId]: list }))
      if (autoSelectFirst && list.length > 0 && !userNavigatedRef.current) {
        setActiveConn(connId)
        setActiveBucket((cur) => cur || list[0]!.name)
        setPrefix('')
      }
      return list
    } catch (err) {
      if (bucketsSeqRef.current[connId] === seq) {
        // Not cached as "no buckets": the next look tries again.
        setBucketsByConn(({ [connId]: _, ...rest }) => rest)
        setConnErrors((m) => ({ ...m, [connId]: messageOf(err) }))
      }
      return []
    } finally {
      if (bucketsSeqRef.current[connId] === seq) {
        setLoadingConn((m) => ({ ...m, [connId]: false }))
      }
    }
  }, [])

  // Reloading the page, e.g. after an update, comes back to the same place. Per window.
  useEffect(() => {
    if (!activeBucket) return
    const here: Place = { conn: activeConn, bucket: activeBucket, prefix, tab: activeTab }
    try {
      placeStorage().setItem(PLACE_KEY, JSON.stringify(here))
    } catch {
      // Without storage the page starts at the first bucket.
    }
  }, [activeConn, activeBucket, prefix, activeTab])

  const placeRef = useRef<Place>({ conn: '', bucket: '', prefix: '', tab: 'home' })
  const booted = Boolean(state)
  useEffect(() => {
    if (!booted) return
    const place: Place = { conn: activeConn, bucket: activeBucket, prefix, tab: activeTab }
    const before = placeRef.current
    placeRef.current = place
    const now = stepNow()
    if (samePlace(now?.place, place)) return
    // The first bucket of a connection is chosen by the app. That is not a step of the person.
    const chosen = before.bucket || !place.bucket || before.tab !== place.tab
    stepRef.current = now?.place && chosen ? now.step + 1 : (now?.step ?? 0)
    const next: Step = { place, step: stepRef.current }
    if (now?.place && chosen) window.history.pushState(next, '')
    else window.history.replaceState(next, '')
    setTrail((t) => ({
      step: next.step,
      last: now?.place && chosen ? next.step : Math.max(t.last, next.step),
    }))
  }, [booted, activeConn, activeBucket, prefix, activeTab])

  const bucketsRef = useRef(bucketsByConn)
  bucketsRef.current = bucketsByConn
  const knownConnsRef = useRef(new Set<string>())
  knownConnsRef.current = new Set(state?.connections.map((c) => c.id))
  useEffect(() => {
    let undoing = false
    /** Where the question that is open now would lead. */
    let asked: number | null = null
    const returnTo = (step: number) => {
      const by = step - (stepNow()?.step ?? step)
      if (by === 0) return
      undoing = true
      window.history.go(by)
    }
    const onPop = (ev: PopStateEvent) => {
      const target = ev.state as Step | null
      if (undoing || !target?.place) {
        undoing = false
        return
      }
      const { place, step } = target
      const from = placeRef.current
      // The page must not change under a question that waits for an answer.
      if (document.querySelector('[role="dialog"]')) return returnTo(asked ?? stepRef.current)
      const go = (moved: boolean) => {
        asked = null
        stepRef.current = step
        setTrail((t) => ({ step, last: Math.max(t.last, step) }))
        if (moved && knownConnsRef.current.has(place.conn)) {
          navigateLocation(place.conn, place.bucket, place.prefix)
          setExpandedConns((m) => ({ ...m, [place.conn]: true }))
          if (!bucketsRef.current[place.conn]) void loadBuckets(place.conn)
        }
        setActiveTab(place.tab)
      }
      if (
        place.conn === from.conn &&
        place.bucket === from.bucket &&
        place.prefix === from.prefix
      ) {
        go(false)
      } else {
        asked = step
        guard(
          () => go(true),
          () => {
            asked = null
            returnTo(stepRef.current)
          },
        )
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [navigateLocation, loadBuckets])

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
          const last = lastPlace()
          if (last && s.connections.some((c) => c.id === last.conn)) {
            setExpandedConns({ [last.conn]: true })
            setActiveConn(last.conn)
            setActiveBucket(last.bucket)
            setPrefix(last.prefix)
            setActiveTab(last.tab)
            void loadBuckets(last.conn).then((list) => {
              // It may be gone by now.
              if (list.length > 0 && !list.some((b) => b.name === last.bucket)) {
                setActiveBucket(list[0]!.name)
                setPrefix('')
              }
            })
            return s
          }
          const def = s.connections.find((c) => c.isDefault) || s.connections[0]!
          setExpandedConns({ [def.id]: true })
          setActiveConn(def.id)
          void loadBuckets(def.id, true)
        }
        return s
      } catch (err) {
        const msg = messageOf(err)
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

  const scopeRef = useRef({ conn: activeConn, bucket: activeBucket })
  scopeRef.current = { conn: activeConn, bucket: activeBucket }

  const hasBooted = Boolean(state)
  useEffect(() => {
    if (!hasBooted) return
    const es = new EventSource('/api/events')
    let opened = false
    let timer = 0
    let lastRead = 0
    const due = new Set<'state' | 'view' | 'audit'>()
    const read = () => {
      lastRead = Date.now()
      timer = 0
      if (due.has('state')) void apiJson<WorkbenchState>('/api/state').then(setState, () => {})
      if (due.has('view')) setViewRefreshNonce((n) => n + 1)
      if (due.has('view') || due.has('audit')) setGovRefreshNonce((n) => n + 1)
      due.clear()
    }
    /** Hundreds of changes can end one after the other. Everything is read once a second at most. */
    const readSoon = (...what: Array<'state' | 'view' | 'audit'>) => {
      for (const w of what) due.add(w)
      timer ||= window.setTimeout(read, Math.max(60, lastRead + 1000 - Date.now()))
    }
    es.addEventListener('transfers', (ev) => {
      setTransfers((JSON.parse((ev as MessageEvent).data) as { jobs: TransferJob[] }).jobs)
      // After a lost connection, anything may have changed meanwhile.
      if (opened) {
        window.dispatchEvent(new CustomEvent<ChangeEventDetail>(CHANGE_EVENT, { detail: {} }))
      }
      opened = true
    })
    es.addEventListener('transfer', (ev) => {
      const job = JSON.parse((ev as MessageEvent).data) as TransferJob
      setTransfers((prev) =>
        prev.some((x) => x.id === job.id)
          ? prev.map((x) => (x.id === job.id ? job : x))
          : [job, ...prev].slice(0, 50),
      )
    })
    es.addEventListener('change', (ev) => {
      const detail = JSON.parse((ev as MessageEvent).data) as ChangeEventDetail
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail }))
    })
    const onChange = (ev: Event) => {
      const { status, kind, places } = (ev as CustomEvent<ChangeEventDetail>).detail
      readSoon('state')
      if (status === 'pending' || status === 'rejected' || status === 'applying') return
      const { conn, bucket } = scopeRef.current
      if (kind !== 'share') {
        for (const p of places ?? []) changedPlacesRef.current.add(placeKey(p.conn, p.bucket))
        changedPlacesRef.current.delete(placeKey(conn, bucket))
      }
      const here = !places || places.some((p) => p.conn === conn && p.bucket === bucket)
      if (here && kind !== 'share') readSoon('view')
      // The audit leaves out what a goal judges, whichever bucket the goal is about.
      else if (kind === 'goal') readSoon('audit')
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => {
      es.close()
      window.clearTimeout(timer)
      window.removeEventListener(CHANGE_EVENT, onChange)
    }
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
                label: revealLabel(lang),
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
    const schemeMatch = /^(s3|oss|cos|bos):\/\//i.exec(uri.trim())
    const scheme = schemeMatch ? schemeMatch[1]!.toLowerCase() : 's3'
    const clean = uri.trim().replace(/^(s3|oss|cos|bos):\/\//i, '')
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
        if (scheme === 'bos' && c.provider === 'bos') return 0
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
    guard(() => openUri(nextConn, targetBucket, targetPrefix, rest, Boolean(matchedConn)))
  }

  const openUri = (
    nextConn: string,
    targetBucket: string,
    targetPrefix: string,
    rest: string,
    known: boolean,
  ) => {
    setExpandedConns((m) => ({ ...m, [nextConn]: true }))
    navigateLocation(nextConn, targetBucket, targetPrefix)
    setActiveTab('objects')
    if (rest && !rest.endsWith('/')) {
      setExternalInspect({ key: rest, tab: 'preview', nonce: Date.now() })
    }
    if (!known) {
      notify(
        lang === 'zh'
          ? `未在已配置连接中发现桶「${targetBucket}」，已尝试在当前连接打开`
          : `Bucket "${targetBucket}" not found in connected accounts; opening in active connection`,
        'err',
      )
    }
  }

  const openFromCard = (
    card: { connectionId: string; bucket: string },
    prefix: string,
    go: () => void,
  ) => {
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
    guard(() => {
      setExpandedConns((m) => ({ ...m, [connId]: true }))
      if (!bucketsByConn[connId]) void loadBuckets(connId, false)
      navigateLocation(connId, card.bucket, prefix)
      go()
    })
  }

  const handleFixCard = (card: FixCard) => {
    void changes.api.plan({
      goal: serverText(card.title),
      steps: [
        {
          conn: card.connectionId,
          bucket: card.bucket,
          intent: { type: 'fix', fix: card.fix },
          solves: [card.code],
        },
      ],
    })
  }

  const handleOpenSqlStudioCard = (card: SqlCard) => {
    openFromCard(card, card.key.slice(0, card.key.lastIndexOf('/') + 1), () => {
      setActiveTab('objects')
      setExternalInspect({ key: card.key, tab: 'sql', sql: card.sql, nonce: Date.now() })
    })
  }

  /** A bucket from the first page, whose connection may still be closed in the sidebar. */
  const openListed = (conn: string, name: string) => {
    navigateLocation(conn, name)
    setExpandedConns((m) => ({ ...m, [conn]: true }))
    if (!bucketsByConn[conn]) void loadBuckets(conn)
  }

  const handleOpenInsightCard = (card: InsightCard) => {
    openFromCard(card, card.prefix, () => {
      setActiveTab('insights')
      const nonce = Date.now()
      setInsightsMode({ mode: card.view === 'lakehouse' ? 'lakehouse' : 'space', nonce })
      if (card.view !== 'lakehouse') {
        setInsightsInventory({
          bucket: card.inventoryBucket || card.bucket,
          manifestKey: card.manifestKey || null,
          nonce,
        })
      }
    })
  }

  const anyModalOpen =
    connectModal ||
    modelModalOpen ||
    transfer !== null ||
    linkCheck !== null ||
    changesOpen ||
    changes.dialogOpen ||
    Boolean(discard) ||
    Boolean(checkupConn) ||
    paletteOpen

  const askAgent = (prompt: string) => {
    setCopilotOpen(true)
    setQueuedPrompt(prompt)
  }
  const shell: ShellState = {
    lang,
    sidebarOpen,
    besideWindowButtons: IS_TAURI_MAC && !isFullscreen,
    tab: activeTab,
    canBack: trail.step > 0,
    canForward: trail.step < trail.last,
    agentOpen: copilotOpen,
    canAsk: Boolean(state.configured),
    jobs: transfers,
    onTab: setActiveTab,
    onGo: go,
    onSidebar: () => setSidebarOpen((v) => !v),
    onAgent: () => setCopilotOpen((v) => !v),
    onTransfers: () => setTransfersOpen((v) => !v),
  }

  const connectionSaved = (name: string) => {
    setExpandedConns((m) => ({ ...m, [name]: true }))
    // Nothing of the old account may stay, also not in a view that is hidden now.
    forgetLists()
    // Whoever adds the first storage of their own is done with the demo.
    const first = activeConn === 'sandbox' && state.connections.every((c) => c.builtIn)
    const show = name === activeConn || first
    const go = (moved: boolean) => {
      setSavedTimes((m) => ({ ...m, [name]: (m[name] ?? 0) + 1 }))
      if (moved) {
        navigateLocation(name, '', '')
        userNavigatedRef.current = false
      }
      void refreshState(false).then(() => loadBuckets(name, moved))
    }
    // Unsaved edits are asked about, as everywhere. Who keeps them stays where they are.
    if (!show) go(false)
    else
      guard(
        () => go(true),
        () => void refreshState(false).then(() => loadBuckets(name)),
      )
  }

  const activeConnInfo = state.connections.find((c) => c.id === activeConn)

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
      notify(messageOf(err), 'err')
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
    <ChangesProvider value={changes.api}>
      <ShellProvider value={shell}>
        <div className="relative flex h-screen w-screen overflow-hidden">
          {sidebarOpen && (
            <div
              className="fixed inset-0 z-30 bg-black/40 md:hidden"
              onClick={() => setSidebarOpen(false)}
            />
          )}
          {/* A drawer over the page on a narrow screen. */}
          {sidebarOpen && (
            <div
              className="fixed inset-y-0 left-0 z-40 h-full shrink-0 border-r bg-[var(--bg-sidebar)] md:relative"
              style={{ width: sidebarWidth, borderColor: 'var(--border-subtle)' }}
            >
              <Sidebar
                lang={lang}
                underWindowButtons={shell.besideWindowButtons}
                activeTab={activeTab}
                connections={state.connections}
                bucketsByConn={bucketsByConn}
                loadingConn={loadingConn}
                expandedConns={expandedConns}
                activeConn={activeConn}
                activeBucket={activeTab === 'home' ? '' : activeBucket}
                connErrors={connErrors}
                legacyHome={state.legacyHome}
                pendingChanges={state.pendingChanges}
                version={state.version}
                availableUpdate={availableUpdate}
                onHome={() => {
                  setActiveTab('home')
                  closeSidebarOnMobile()
                }}
                onCollapse={() => setSidebarOpen(false)}
                onOpenPalette={() => {
                  closeSidebarOnMobile()
                  setPaletteOpen(true)
                }}
                onOpenChanges={() => {
                  closeSidebarOnMobile()
                  setChangesOpen(true)
                }}
                onToggleConn={(id) => {
                  const nextOpen = !expandedConns[id]
                  setExpandedConns((m) => ({ ...m, [id]: nextOpen }))
                  if (nextOpen && !bucketsByConn[id]) void loadBuckets(id)
                  // With no bucket open, the connection that was opened is the one the assistant is asked about.
                  if (nextOpen && !activeBucket) {
                    userNavigatedRef.current = true
                    setActiveConn(id)
                  }
                }}
                onRefreshConn={(id) => void loadBuckets(id)}
                onCheckConn={setCheckupConn}
                onCreateBucket={async (connId, name) => {
                  const done = await changes.api.run({
                    conn: connId,
                    bucket: name,
                    intent: { type: 'create_bucket' },
                  })
                  if (done?.status !== 'applied') return false
                  await loadBuckets(connId)
                  guard(() => navigateLocation(connId, name, ''))
                  return true
                }}
                onNotify={notify}
                onSelectBucket={(connId, bucket, tab) => {
                  guard(() => {
                    navigateLocation(connId, bucket, '')
                    if (tab) setActiveTab(tab)
                  })
                  closeSidebarOnMobile()
                }}
                onSetDefaultConn={(connId) => {
                  void apiJson(`/api/connections/${encodeURIComponent(connId)}/default`, {
                    method: 'POST',
                  })
                    .then(() => refreshState(false))
                    .then(() =>
                      notify(
                        lang === 'zh'
                          ? `${connId} 现在是默认连接`
                          : `${connId} is the default connection now`,
                      ),
                    )
                    .catch((err) => notify(messageOf(err), 'err'))
                }}
                onDeleteConn={(connId) => {
                  const remove = async () => {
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
                      notify(
                        lang === 'zh' ? `已移除连接 ${connId}` : `Removed connection ${connId}`,
                      )
                      const nextState = await refreshState(false)
                      if (connId === activeConn) {
                        setActiveBucket('')
                        setPrefix('')
                        setInspectedKey(null)
                        setSelectedKeys([])
                        const fallback =
                          nextState?.connections.find((c) => c.isDefault) ||
                          nextState?.connections[0]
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
                      notify(messageOf(err), 'err')
                    }
                  }
                  if (connId === activeConn) guard(() => void remove())
                  else void remove()
                }}
                onOpenConnect={() => {
                  closeSidebarOnMobile()
                  setConnectModal(true)
                }}
                onOpenSettings={() => {
                  closeSidebarOnMobile()
                  setModelModalOpen(true)
                }}
              />
              <SidebarHandle lang={lang} width={sidebarWidth} onWidth={setSidebarWidth} />
            </div>
          )}

          <div className="flex min-w-0 flex-1 overflow-hidden">
            <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <Kept active={activeTab === 'home'} className="h-full">
                <HomeView
                  lang={lang}
                  connections={state.connections}
                  onOpenBucket={(conn, name) => guard(() => openListed(conn, name))}
                  onOpenSize={(conn, name) =>
                    guard(() => {
                      openListed(conn, name)
                      setActiveTab('insights')
                      setInsightsMode({ mode: 'space', nonce: Date.now() })
                    })
                  }
                  onAskCopilot={askAgent}
                  onConnect={() => setConnectModal(true)}
                  ambient={state.ambient}
                  onImport={(suggestedName) =>
                    void apiJson('/api/connections/import', {
                      method: 'POST',
                      body: JSON.stringify({ suggestedName }),
                    }).then(
                      () => connectionSaved(suggestedName),
                      (err) => notify(messageOf(err), 'err'),
                    )
                  }
                  onNotify={notify}
                />
              </Kept>
              {activeTab !== 'home' && !activeBucket && (
                <div className="flex h-full flex-col">
                  <Toolbar title={null} />
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
                    {t(lang, 'selectBucketHint')}
                    <button type="button" onClick={() => setConnectModal(true)} className="btn">
                      {t(lang, 'addConnection')}…
                    </button>
                  </div>
                  <StatusBar />
                </div>
              )}
              {activeBucket && (
                <Fragment key={savedTimes[activeConn] ?? 0}>
                  <Kept active={activeTab === 'objects'} className="h-full">
                    <ObjectExplorer
                      lang={lang}
                      conn={activeConn}
                      provider={activeConnInfo?.provider}
                      bucket={activeBucket}
                      prefix={prefix}
                      refreshNonce={viewRefreshNonce}
                      selectedKeys={selectedKeys}
                      modalOpen={anyModalOpen}
                      commands={fileCommands}
                      onCommands={onFileCommands}
                      maxUploadBytes={
                        activeConn === 'sandbox'
                          ? state.sandboxMaxUploadBytes
                          : state.maxUploadBytes
                      }
                      externalInspect={externalInspect}
                      onConsumeExternalInspect={() => setExternalInspect(null)}
                      onPrefixChange={handlePrefixChange}
                      onSelectedKeysChange={setSelectedKeys}
                      onInspectedKeyChange={setInspectedKey}
                      onOpenLakehouse={() => {
                        setActiveTab('insights')
                        setInsightsMode({ mode: 'lakehouse', nonce: Date.now() })
                      }}
                      onOpenInsights={(at) =>
                        guard(() => {
                          handlePrefixChange(at)
                          setActiveTab('insights')
                          setInsightsMode({ mode: 'space', nonce: Date.now() })
                        })
                      }
                      onOpenTransfer={setTransfer}
                      onOpenDeleted={() => {
                        setActiveTab('governance')
                        setGovFocusTool({ tool: 'undelete', nonce: Date.now() })
                      }}
                      onAskCopilot={askAgent}
                      onNotify={notify}
                    />
                  </Kept>
                  <Kept active={activeTab === 'insights'} className="h-full">
                    <SpaceAnalyticsView
                      lang={lang}
                      conn={activeConn}
                      provider={activeConnInfo?.provider}
                      bucket={activeBucket}
                      prefix={prefix}
                      refreshNonce={viewRefreshNonce}
                      initialMode={insightsMode}
                      onConsumeInitialMode={() => setInsightsMode(null)}
                      initialInventory={insightsInventory}
                      onConsumeInitialInventory={() => setInsightsInventory(null)}
                      onDrillPrefix={(p) => guard(() => handlePrefixChange(p))}
                      onJumpToObject={(key) =>
                        guard(() => {
                          const slash = key.lastIndexOf('/')
                          handlePrefixChange(slash >= 0 ? key.slice(0, slash + 1) : '')
                          setActiveTab('objects')
                          setExternalInspect({ key, tab: 'preview', nonce: Date.now() })
                        })
                      }
                      onAskCopilot={askAgent}
                      onNotify={notify}
                    />
                  </Kept>
                  <Kept active={activeTab === 'governance'} className="h-full">
                    <GovernanceOpsView
                      lang={lang}
                      conn={activeConn}
                      bucket={activeBucket}
                      prefix={prefix}
                      refreshNonce={govRefreshNonce}
                      focusTool={govFocusTool}
                      onConsumeFocusTool={() => setGovFocusTool(null)}
                      onHome={() => setActiveTab('home')}
                      onAskCopilot={askAgent}
                      onNotify={notify}
                    />
                  </Kept>
                </Fragment>
              )}
            </main>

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
              onFix={handleFixCard}
              onOpenSqlStudio={handleOpenSqlStudioCard}
              onOpenInsight={handleOpenInsightCard}
              onOpenPlace={(conn, bucket, key) =>
                guard(() =>
                  openUri(conn, bucket, key.slice(0, key.lastIndexOf('/') + 1), key, true),
                )
              }
              onOpen={() => setCopilotOpen(true)}
              onClose={() => setCopilotOpen(false)}
            />
          </div>

          <ConnectCloudModal
            lang={lang}
            open={connectModal}
            catalog={state.providerCatalog || []}
            onClose={() => setConnectModal(false)}
            onSaved={connectionSaved}
            onNotify={notify}
          />

          {checkupConn && (
            <CheckupDialog
              lang={lang}
              conn={checkupConn}
              bucket={checkupConn === activeConn ? activeBucket || undefined : undefined}
              onClose={() => setCheckupConn('')}
            />
          )}

          <ModelSetupModal
            lang={lang}
            open={modelModalOpen}
            presets={state.modelPresets || []}
            current={state.modelSettings ?? null}
            savedKeys={state.savedKeys ?? []}
            autoUpdateCheck={Boolean(state.autoUpdateCheck)}
            updateCheckDisabledByEnv={Boolean(state.updateCheckDisabledByEnv)}
            availableUpdate={availableUpdate}
            theme={theme}
            version={state.version}
            onLang={setLang}
            onTheme={setTheme}
            onToggleAutoUpdate={handleToggleAutoUpdate}
            onManualUpdateCheck={handleManualUpdateCheck}
            onClose={() => setModelModalOpen(false)}
            onSaved={() => void refreshState(false)}
            onNotify={notify}
          />

          {linkCheck && (
            <LinkCheckDialog
              lang={lang}
              initial={linkCheck.url}
              onNotify={notify}
              onClose={() => setLinkCheck(null)}
            />
          )}
          {transfer && (
            <TransferDialog
              lang={lang}
              request={transfer}
              conn={activeConn}
              bucket={activeBucket}
              prefix={prefix}
              connections={state.connections}
              bucketsByConn={bucketsByConn}
              onEnsureBuckets={(id) => {
                if (!bucketsByConn[id]) void loadBuckets(id, false)
              }}
              onClose={() => setTransfer(null)}
            />
          )}

          <CommandPaletteModal
            lang={lang}
            open={paletteOpen}
            connections={state.connections}
            bucketsByConn={bucketsByConn}
            onClose={() => setPaletteOpen(false)}
            onSelectBucket={(c, b) => guard(() => navigateLocation(c, b, ''))}
            onSelectTab={setActiveTab}
            onOpenInsightsMode={(mode) => {
              setActiveTab('insights')
              setInsightsMode({ mode, nonce: Date.now() })
            }}
            onOpenGovTool={(tool, xrayUrl) => {
              if (tool === 'xray') return setLinkCheck({ url: xrayUrl })
              setActiveTab('governance')
              setGovFocusTool({ tool, nonce: Date.now() })
            }}
            onOpenChanges={() => setChangesOpen(true)}
            onJumpUri={(u) => void jumpToUri(u)}
            onAskCopilot={state.configured ? askAgent : undefined}
            onOpenConnect={() => setConnectModal(true)}
            onOpenModel={() => setModelModalOpen(true)}
            onToggleTheme={toggleTheme}
            onFollowSystem={() => setTheme(null)}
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

          {changesOpen && (
            <ChangesModal lang={lang} notify={notify} onClose={() => setChangesOpen(false)} />
          )}
          {changes.dialog}
          {discard && (
            <Dialog
              testId="discard-dialog"
              label={lang === 'zh' ? '放弃未保存的修改？' : 'Discard unsaved edits?'}
              title={lang === 'zh' ? '放弃未保存的修改？' : 'Discard unsaved edits?'}
              width="max-w-sm"
              onClose={() => discard(false)}
              footer={
                <>
                  <button
                    type="button"
                    data-autofocus
                    onClick={() => discard(false)}
                    className="btn-primary"
                  >
                    {lang === 'zh' ? '继续编辑' : 'Keep editing'}
                  </button>
                  <button
                    type="button"
                    data-testid="discard-confirm"
                    onClick={() => discard(true)}
                    className="btn"
                  >
                    {lang === 'zh' ? '放弃修改' : 'Discard'}
                  </button>
                </>
              }
            >
              <div className="p-5 text-xs">
                {lang === 'zh'
                  ? '离开后，还没保存的内容会丢失。'
                  : 'What you have not saved will be lost.'}
              </div>
            </Dialog>
          )}

          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed bottom-9 left-1/2 z-[60] flex w-max max-w-[min(calc(100vw-32px),520px)] -translate-x-1/2 flex-col items-center gap-2"
          >
            {toasts.map((toast) => (
              <div
                key={toast.id}
                className="surface-float animate-modal pointer-events-auto flex max-w-full items-center gap-2 rounded-lg px-3 py-2"
              >
                {toast.tone === 'err' ? (
                  <AlertCircle className="h-4 w-4 shrink-0 text-rose-500" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                )}
                <span className="break-words">{toast.msg}</span>
                {toast.actionLabel && toast.onAction && (
                  <button type="button" onClick={toast.onAction} className="link ml-1 shrink-0">
                    {toast.actionLabel}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </ShellProvider>
    </ChangesProvider>
  )
}
