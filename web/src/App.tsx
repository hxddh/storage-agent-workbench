import { AlertCircle, CheckCircle2, FolderOpen, PanelLeft, RefreshCw } from 'lucide-react'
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
import {
  ConnectCloudModal,
  CopySyncModal,
  ModelSetupModal,
  TransfersDrawer,
} from './components/Modals'
import { ObjectExplorer } from './components/ObjectExplorer'
import { Sidebar } from './components/Sidebar'
import { SpaceAnalyticsView } from './components/SpaceAnalyticsView'
import { guard, setDiscardPrompt } from './dirty'
import { type Lang, t } from './i18n'
import { IS_MAC, isTyping, mod, revealLabel } from './platform'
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

const SIDEBAR = { min: 200, usual: 248, max: 480 }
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
      <div className="mx-auto h-full w-0.5 rounded-full transition-colors group-hover:bg-indigo-500/60 group-focus-visible:bg-indigo-500/60" />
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
  /** Goes up when a name can now mean another account, so nothing a view keeps may stay. */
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
    tool: 'undelete' | 'cors' | 'xray'
    xrayUrl?: string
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
  const [connectModal, setConnectModal] = useState<{ open: boolean; tab: 'new' | 'discover' }>({
    open: false,
    tab: 'new',
  })
  const [modelModalOpen, setModelModalOpen] = useState(false)
  const [copyModal, setCopyModal] = useState<{ open: boolean; keys: string[]; prefix: string }>({
    open: false,
    keys: [],
    prefix: '',
  })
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
    connectOpen: connectModal.open,
    modelOpen: modelModalOpen,
    copyOpen: copyModal.open,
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
          if (forward) window.history.forward()
          else if ((stepNow()?.step ?? 0) > 0) window.history.back()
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
        guard(() => {
          setViewRefreshNonce((n) => n + 1)
          setGovRefreshNonce((n) => n + 1)
        })
      } else if (action === 'sidebar') {
        if (!isBlockingModalOpen()) setSidebarOpen((v) => !v)
      } else if (action === 'agent' || action === 'copilot') {
        if (!isBlockingModalOpen()) setCopilotOpen((v) => !v)
      } else if (
        action === 'tab:objects' ||
        action === 'tab:home' ||
        action === 'tab:insights' ||
        action === 'tab:governance'
      ) {
        if (!isBlockingModalOpen() && !isTyping(document.activeElement)) {
          const tab = action.slice(4) as ActiveTab
          setActiveTab(tab)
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
  const stepRef = useRef(stepNow()?.step ?? 0)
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
    /** Many changes can end at once, so read the new state once. */
    const refreshSoon = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        setViewRefreshNonce((n) => n + 1)
        setGovRefreshNonce((n) => n + 1)
      }, 150)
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
      void apiJson<WorkbenchState>('/api/state').then(setState, () => {})
      if (status === 'pending' || status === 'rejected' || status === 'applying') return
      const { conn, bucket } = scopeRef.current
      if (kind !== 'share') {
        for (const p of places ?? []) changedPlacesRef.current.add(placeKey(p.conn, p.bucket))
        changedPlacesRef.current.delete(placeKey(conn, bucket))
      }
      const here = !places || places.some((p) => p.conn === conn && p.bucket === bucket)
      if (here && kind !== 'share') refreshSoon()
      // The audit leaves out what a goal judges, whichever bucket the goal is about.
      else if (kind === 'goal') setGovRefreshNonce((n) => n + 1)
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

  const activeJobs = transfers.filter((j) => j.status === 'running')
  const totalSpeed = activeJobs.reduce((s, j) => s + j.speedBytesPerSec, 0)
  const anyModalOpen =
    connectModal.open ||
    modelModalOpen ||
    copyModal.open ||
    changesOpen ||
    changes.dialogOpen ||
    Boolean(discard) ||
    Boolean(checkupConn) ||
    paletteOpen

  const headerLeading = (
    <button
      type="button"
      onClick={() => setSidebarOpen((v) => !v)}
      title={`${t(lang, 'toggleSidebar')} (${mod('B')})`}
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
        title={`Agent (${mod('L')})`}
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
          <div
            className="fixed inset-y-0 left-0 z-40 h-full shrink-0 bg-[var(--bg-sidebar)] shadow-2xl md:relative md:inset-auto md:z-auto md:bg-transparent md:shadow-none"
            style={{ width: sidebarWidth }}
          >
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
              activeBucket={activeTab === 'home' ? '' : activeBucket}
              activeTransferCount={activeJobs.length}
              totalTransferSpeed={totalSpeed}
              totalTransfers={transfers.length}
              connErrors={connErrors}
              legacyHome={state.legacyHome}
              pendingChanges={state.pendingChanges}
              version={state.version}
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
              onToggleTheme={toggleTheme}
              onToggleTransfers={() => {
                closeSidebarOnMobile()
                setTransfersOpen((v) => !v)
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
                    notify(messageOf(err), 'err')
                  }
                }
                if (connId === activeConn) guard(() => void remove())
                else void remove()
              }}
              onOpenConnect={(tab = 'new') => {
                closeSidebarOnMobile()
                setConnectModal({ open: true, tab })
              }}
            />
            <SidebarHandle lang={lang} width={sidebarWidth} onWidth={setSidebarWidth} />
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
            <Kept active={activeTab === 'home'} className="h-full">
              <HomeView
                lang={lang}
                connections={state.connections}
                canAsk={Boolean(state.configured)}
                headerLeading={headerLeading}
                headerTrailing={copilotTrigger}
                onOpenBucket={(conn, name) => guard(() => openListed(conn, name))}
                onOpenSize={(conn, name) =>
                  guard(() => {
                    openListed(conn, name)
                    setActiveTab('insights')
                    setInsightsMode({ mode: 'space', nonce: Date.now() })
                  })
                }
                onAskCopilot={(p) => {
                  setCopilotOpen(true)
                  setQueuedPrompt(p)
                }}
                onConnect={() => setConnectModal({ open: true, tab: 'new' })}
                onNotify={notify}
              />
            </Kept>
            {activeTab !== 'home' && !activeBucket && (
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
                    onOpenInsights={(at) =>
                      guard(() => {
                        handlePrefixChange(at)
                        setActiveTab('insights')
                        setInsightsMode({ mode: 'space', nonce: Date.now() })
                      })
                    }
                    onOpenCopySync={(keys, from) =>
                      setCopyModal({ open: true, keys, prefix: from ?? prefix })
                    }
                    onAskCopilot={(p) => {
                      setCopilotOpen(true)
                      setQueuedPrompt(p)
                    }}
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
                    headerLeading={headerLeading}
                    headerTrailing={copilotTrigger}
                    onDrillPrefix={(p) => guard(() => handlePrefixChange(p))}
                    onJumpToObject={(key) =>
                      guard(() => {
                        const slash = key.lastIndexOf('/')
                        handlePrefixChange(slash >= 0 ? key.slice(0, slash + 1) : '')
                        setActiveTab('objects')
                        setExternalInspect({ key, tab: 'preview', nonce: Date.now() })
                      })
                    }
                    onAskCopilot={(p) => {
                      setCopilotOpen(true)
                      setQueuedPrompt(p)
                    }}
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
                    headerLeading={headerLeading}
                    headerTrailing={copilotTrigger}
                    onAskCopilot={(p) => {
                      setCopilotOpen(true)
                      setQueuedPrompt(p)
                    }}
                    onNotify={notify}
                  />
                </Kept>
              </Fragment>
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
            onFix={handleFixCard}
            onOpenSqlStudio={handleOpenSqlStudioCard}
            onOpenInsight={handleOpenInsightCard}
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
          onSaved={(name) => {
            setExpandedConns((m) => ({ ...m, [name]: true }))
            // Nothing of the old account may stay, also not in a view that is hidden now.
            setSavedTimes((m) => ({ ...m, [name]: (m[name] ?? 0) + 1 }))
            // Whoever adds the first storage of their own is done with the demo.
            const first = activeConn === 'sandbox' && state.connections.every((c) => c.builtIn)
            const show = name === activeConn || first
            if (show) {
              navigateLocation(name, '', '')
              userNavigatedRef.current = false
            }
            void refreshState(false).then(() => loadBuckets(name, show))
          }}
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
          sourcePrefix={copyModal.prefix}
          sourceKeys={copyModal.keys}
          connections={state.connections}
          bucketsByConn={bucketsByConn}
          onEnsureBuckets={(connId) => {
            if (!bucketsByConn[connId]) void loadBuckets(connId, false)
          }}
          onClose={() => setCopyModal((m) => ({ ...m, open: false, keys: [] }))}
          onStarted={() => setTransfersOpen(true)}
          onNotify={notify}
        />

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
            setActiveTab('governance')
            setGovFocusTool({ tool, xrayUrl, nonce: Date.now() })
          }}
          onOpenChanges={() => setChangesOpen(true)}
          onJumpUri={(u) => void jumpToUri(u)}
          onAskCopilot={(prompt) => {
            setCopilotOpen(true)
            setQueuedPrompt(prompt)
          }}
          onOpenConnect={() => setConnectModal({ open: true, tab: 'new' })}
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
                  className="btn-primary rounded-lg px-3.5 py-1.5 text-xs font-medium"
                >
                  {lang === 'zh' ? '继续编辑' : 'Keep editing'}
                </button>
                <button
                  type="button"
                  data-testid="discard-confirm"
                  onClick={() => discard(true)}
                  className="rounded-lg border border-rose-500/30 px-3.5 py-1.5 text-xs font-medium text-rose-600 dark:text-rose-400"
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

        {/* Frosted Glass Floating Toasts */}
        <div className="pointer-events-none fixed right-4 bottom-4 z-[60] flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2 sm:right-5 sm:bottom-5 sm:max-w-md">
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
    </ChangesProvider>
  )
}
