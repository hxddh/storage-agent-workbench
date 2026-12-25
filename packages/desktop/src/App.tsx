/**
 * Storage Agent v2 — Ultra-Thin Native Shell (`longbridge/nsh`) Desktop App.
 *
 * Renders natively via AppKit (macOS), Win32/Direct2D (Windows), GTK 4 (Linux),
 * GPUI, Terminal (ratatui cell grid), or Web — with ZERO Electron / Chromium bloat.
 * Talks exclusively to the local `sagent serve` headless daemon over 127.0.0.1
 * Bearer-authenticated HTTP + SSE RPC.
 */
// biome-ignore lint/style/useNodejsImportProtocol: NSH QuickJS runtime resolves bare builtin specifier "fs/promises"
import fs from 'fs/promises'
import {
  cleanup,
  colorScheme,
  computed,
  effect,
  mount,
  platform,
  Scroll,
  signal,
  Text,
  View,
} from 'nsh'
import { Button, Input } from 'nsh/base'
import {
  Application,
  currentWindow,
  Menu,
  type MenuItem,
  Tray,
  titleBar,
  Window,
} from 'nsh/desktop'
// biome-ignore lint/style/useNodejsImportProtocol: NSH QuickJS runtime resolves bare builtin specifier "process"
import process from 'process'
import trayIcon from '../tray.svg'
import {
  type DesktopAccount,
  type DesktopAlert,
  type DesktopAuditState,
  type DesktopBrowseObject,
  type DesktopChannel,
  type DesktopConnection,
  type DesktopFleetAudit,
  type DesktopJob,
  type DesktopLlmSettings,
  type DesktopMemoryItem,
  type DesktopMessage,
  type DesktopObjectDetail,
  type DesktopPlan,
  DesktopRpcClient,
  type DesktopSession,
  type DesktopWatch,
} from './rpc.js'

type DesktopTab =
  'agent' | 'browser' | 'accounts' | 'sql' | 'fleet' | 'governance' | 'watches' | 'settings'

const mac = platform.os === 'macos'

interface SpawnedChildHandle {
  kill(): void
}

function generateEphemeralToken(): string {
  const parts: string[] = []
  for (let i = 0; i < 4; i++) {
    parts.push(
      Math.floor(Math.random() * 0xffffffff)
        .toString(16)
        .padStart(8, '0'),
    )
  }
  return `sa_${Date.now().toString(16)}_${parts.join('')}`
}

async function discoverSidecarConnection(): Promise<DesktopConnection | null> {
  const envUrl = process.env.SAGENT_RPC_URL?.trim()
  const envTok = process.env.SAGENT_RPC_TOKEN?.trim()
  if (envUrl && envTok) {
    return { baseUrl: envUrl, token: envTok }
  }
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const dataDir = process.env.SAGENT_DATA_DIR || (home ? `${home}/.sagent` : '')
  if (!dataDir) return null
  try {
    const raw = await fs.readFile(`${dataDir}/desktop-session.json`, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DesktopConnection>
    if (parsed.baseUrl && parsed.token) {
      const res = await fetch(`${parsed.baseUrl}/v1/health`).catch(() => null)
      if (res?.ok) {
        return { baseUrl: parsed.baseUrl, token: parsed.token }
      }
    }
  } catch {
    // No active sidecar session file yet
  }
  return null
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

async function pickFreePort(): Promise<number> {
  for (let p = 7420; p <= 7435; p++) {
    const probe = await fetch(`http://127.0.0.1:${p}/v1/health`).catch(() => null)
    if (!probe) return p
  }
  return 7420
}

/**
 * Zero-Dependency Self-Contained Local Daemon Launcher (Option 2.B).
 *
 * Resolution order:
 * 1. Bundled portable Node 22 + sagent + DuckDB inside the Desktop package (`runtime/`)
 *    — requires ZERO pre-installed Node.js or global `sagent` on the user's machine!
 * 2. `~/.sagent/bin/sagent` (installed via one-line installer)
 * 3. `sagent` on PATH
 * 4. `npx --no-install sagent`
 */
async function autoLaunchLocalDaemon(): Promise<{
  conn: DesktopConnection
  child: SpawnedChildHandle
} | null> {
  const proc = process as unknown as {
    spawn?: (cmd: string, args: string[]) => SpawnedChildHandle
    cwd?: () => string
    execPath?: string
  }
  if (typeof proc.spawn !== 'function') return null

  const token = generateEphemeralToken()
  const port = await pickFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const isWin = platform.os === 'windows'
  const home = process.env.HOME || process.env.USERPROFILE || ''

  const runtimeRoots: string[] = []
  if (process.env.SAGENT_BUNDLED_RUNTIME_DIR) {
    runtimeRoots.push(process.env.SAGENT_BUNDLED_RUNTIME_DIR)
  }
  const sep = isWin ? '\\' : '/'
  const cwd = typeof proc.cwd === 'function' ? proc.cwd() : ''
  if (cwd) {
    runtimeRoots.push(
      `${cwd}${sep}runtime`,
      `${cwd}${sep}..${sep}Resources${sep}runtime`,
      `${cwd}${sep}Contents${sep}Resources${sep}runtime`,
    )
  }
  if (typeof proc.execPath === 'string' && proc.execPath) {
    const sepIdx = Math.max(proc.execPath.lastIndexOf('/'), proc.execPath.lastIndexOf('\\'))
    const exeDir = sepIdx > 0 ? proc.execPath.slice(0, sepIdx) : ''
    if (exeDir) {
      runtimeRoots.push(`${exeDir}${sep}runtime`, `${exeDir}${sep}..${sep}Resources${sep}runtime`)
    }
  }

  const candidates: Array<[string, string[]]> = []
  for (const root of runtimeRoots) {
    const nodeBin = isWin ? `${root}\\node.exe` : `${root}/bin/node`
    const entryJs = isWin ? `${root}\\sagent\\dist\\index.js` : `${root}/sagent/dist/index.js`
    const webDir = isWin ? `${root}\\web` : `${root}/web`
    if ((await pathExists(nodeBin)) && (await pathExists(entryJs))) {
      const args = [entryJs, 'serve', '--port', String(port), '--token', token]
      if (await pathExists(webDir)) args.push('--web-dir', webDir)
      candidates.push([nodeBin, args])
    }
  }

  if (home) {
    const localSagent = isWin
      ? `${home}\\.sagent\\cli\\node_modules\\.bin\\sagent.cmd`
      : `${home}/.sagent/bin/sagent`
    if (await pathExists(localSagent)) {
      candidates.push([localSagent, ['serve', '--port', String(port), '--token', token]])
    }
  }

  candidates.push(
    ['sagent', ['serve', '--port', String(port), '--token', token]],
    ['npx', ['--no-install', 'sagent', 'serve', '--port', String(port), '--token', token]],
  )

  for (const [cmd, args] of candidates) {
    let child: SpawnedChildHandle | null = null
    try {
      child = proc.spawn(cmd, args)
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        const res = await fetch(`${baseUrl}/v1/health`).catch(() => null)
        if (res?.ok) {
          return { conn: { baseUrl, token }, child }
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      child.kill()
    } catch {
      try {
        child?.kill()
      } catch {
        // ignore cleanup error
      }
    }
  }
  return null
}

export function StorageAgentDesktopApp() {
  const win = currentWindow()
  win.set({ title: 'Storage Agent' })
  // Closing the window hides it to the native system tray so WatchDaemon stays guarded.
  win.on('closePress', () => win.hide())

  const dark = () => colorScheme() === 'dark'
  const palette = () =>
    dark()
      ? {
          bg: '#0f1117',
          surface: '#171a23',
          bar: '#1b1f2a',
          border: '#282d3b',
          fg: '#e8ebf2',
          muted: '#949cb0',
          accent: '#4f6ef7',
          ok: '#22c55e',
          warn: '#f59e0b',
          danger: '#ef4444',
        }
      : {
          bg: '#f5f7fb',
          surface: '#ffffff',
          bar: '#e9edf5',
          border: '#d6dce8',
          fg: '#181c25',
          muted: '#5c667a',
          accent: '#3b5bdb',
          ok: '#16a34a',
          warn: '#d97706',
          danger: '#dc2626',
        }

  const conn = signal<DesktopConnection | null>(null)
  const urlDraft = signal('http://127.0.0.1:7420')
  const tokenDraft = signal('')
  const tab = signal<DesktopTab>('agent')
  const error = signal<string | null>(null)
  const statusBanner = signal('Connecting to local sagent daemon…')
  const launchAtLogin = signal(false)

  // Shared daemon state
  const accounts = signal<DesktopAccount[]>([])
  const sessions = signal<DesktopSession[]>([])
  const plans = signal<DesktopPlan[]>([])
  const jobs = signal<DesktopJob[]>([])
  const watches = signal<DesktopWatch[]>([])
  const alerts = signal<DesktopAlert[]>([])
  const channels = signal<DesktopChannel[]>([])
  const auditState = signal<DesktopAuditState | null>(null)

  // Agent Console state
  const activeSessionId = signal<string | null>(null)
  const transcript = signal<DesktopMessage[]>([])
  const promptDraft = signal('')
  const runningTurn = signal(false)
  const liveTrace = signal<string[]>([])
  const latestAnswer = signal('')

  // DuckDB SQL Lab state
  const sqlBucket = signal('')
  const sqlQuery = signal(
    'SELECT prefix1, COUNT(*) AS files, SUM(size) AS total_bytes FROM objects GROUP BY 1 ORDER BY 3 DESC',
  )
  const sqlOutput = signal('')

  // Fleet Posture state
  const fleetReport = signal<DesktopFleetAudit | null>(null)
  const fleetRunning = signal(false)

  // Add Account form state
  const newAccName = signal('')
  const newAccEndpoint = signal('')
  const newAccKey = signal('')
  const newAccSecret = signal('')

  // L2 Governance IaC export & Dual-Approval state
  const reviewerDraft = signal('operator-1')
  const exportedIac = signal('')
  let lastCriticalAlerts = 0
  let ownedSidecar: SpawnedChildHandle | null = null

  // Visual Bucket / Object / Parquet Browser state
  const browseAccountId = signal('')
  const browseBuckets = signal<Array<{ Name?: string }>>([])
  const browseBucket = signal('')
  const browsePrefix = signal('')
  const browseFolders = signal<string[]>([])
  const browseObjects = signal<DesktopBrowseObject[]>([])
  const browseDetail = signal<DesktopObjectDetail | null>(null)
  const browseLoading = signal(false)

  // LLM Config Center state
  const llmSummary = signal<DesktopLlmSettings | null>(null)
  const llmProvider = signal<'anthropic' | 'openai' | 'gemini' | 'compatible'>('anthropic')
  const llmModelId = signal('claude-sonnet-4-5')
  const llmFastModelId = signal('')
  const llmBaseUrl = signal('')
  const llmApiKey = signal('')
  const llmTestResult = signal('')

  // Topology & Exemption Memory state
  const memoryItems = signal<DesktopMemoryItem[]>([])
  const memBucket = signal('')
  const memKey = signal('public_exposure')
  const memReason = signal('')

  const rpc = computed(() => {
    const c = conn()
    return c ? new DesktopRpcClient(c) : null
  })

  const pendingApprovals = computed(
    () =>
      plans().filter(
        (p) => p.status === 'pending_approval' || p.status === 'awaiting_second_approval',
      ).length + jobs().filter((j) => j.status === 'pending_approval').length,
  )
  const unreadAlerts = computed(() => alerts().filter((a) => !a.acknowledged).length)

  const refreshAll = async () => {
    const client = rpc()
    if (!client) return
    error.set(null)
    try {
      const [h, a, s, p, j, w, al, ch, au, llm, mem] = await Promise.all([
        client.health(),
        client.listAccounts(),
        client.listSessions(),
        client.listPlans(),
        client.listJobs(),
        client.listWatches(),
        client.listAlerts(),
        client.listChannels(),
        client.verifyAudit(),
        client.getLlmSettings().catch(() => ({ settings: null })),
        client.listMemory().catch(() => ({ items: [] })),
      ])
      const criticalNow = al.alerts.filter(
        (x) => !x.acknowledged && x.severity === 'critical',
      ).length
      if (criticalNow > lastCriticalAlerts) {
        // Bring window forward on newly detected Critical drift alert
        win.focus()
      }
      lastCriticalAlerts = criticalNow
      accounts.set(a.accounts)
      sessions.set(s.sessions)
      plans.set(p.plans)
      jobs.set(j.jobs)
      watches.set(w.watches)
      alerts.set(al.alerts)
      channels.set(ch.channels)
      auditState.set(au)
      if (llm.settings) {
        llmSummary.set(llm.settings)
        if (llm.settings.provider) llmProvider.set(llm.settings.provider)
        if (llm.settings.modelId) llmModelId.set(llm.settings.modelId)
        if (llm.settings.fastModelId) llmFastModelId.set(llm.settings.fastModelId)
        if (llm.settings.baseUrl) llmBaseUrl.set(llm.settings.baseUrl)
      }
      memoryItems.set(mem.items)
      statusBanner.set(
        `Daemon v${h.version} · ${h.hasModel ? 'LLM ready' : 'Configure LLM in Settings'} · Audit ${au.valid ? 'INTACT' : 'TAMPER'} (${au.count})`,
      )
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    }
  }

  const loadBrowseBuckets = async (acctId?: string) => {
    const client = rpc()
    if (!client) return
    browseLoading.set(true)
    error.set(null)
    try {
      if (acctId !== undefined) browseAccountId.set(acctId)
      const res = await client.browseBuckets(browseAccountId() || undefined)
      browseBuckets.set(res.buckets)
      browseBucket.set('')
      browsePrefix.set('')
      browseFolders.set([])
      browseObjects.set([])
      browseDetail.set(null)
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    } finally {
      browseLoading.set(false)
    }
  }

  const openBrowseFolder = async (bucket: string, prefix = '') => {
    const client = rpc()
    if (!client) return
    browseLoading.set(true)
    error.set(null)
    try {
      browseBucket.set(bucket)
      browsePrefix.set(prefix)
      browseDetail.set(null)
      const res = await client.browseObjects(bucket, prefix, browseAccountId() || undefined)
      browseFolders.set(res.folders)
      browseObjects.set(res.objects)
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    } finally {
      browseLoading.set(false)
    }
  }

  const inspectBrowseObject = async (key: string) => {
    const client = rpc()
    if (!client || !browseBucket()) return
    browseLoading.set(true)
    error.set(null)
    try {
      const detail = await client.inspectObject(browseBucket(), key, browseAccountId() || undefined)
      browseDetail.set(detail)
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    } finally {
      browseLoading.set(false)
    }
  }

  const saveLlm = async () => {
    const client = rpc()
    if (!client || !llmModelId().trim()) return
    error.set(null)
    llmTestResult.set('')
    try {
      const res = await client.saveLlmSettings({
        provider: llmProvider(),
        modelId: llmModelId().trim(),
        ...(llmApiKey().trim() ? { apiKey: llmApiKey().trim() } : {}),
        ...(llmBaseUrl().trim() ? { baseUrl: llmBaseUrl().trim() } : {}),
        ...(llmFastModelId().trim() ? { fastModelId: llmFastModelId().trim() } : {}),
      })
      llmSummary.set(res.settings)
      llmApiKey.set('')
      llmTestResult.set('Saved to AES-256-GCM Vault.')
      await refreshAll()
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    }
  }

  const testLlm = async () => {
    const client = rpc()
    if (!client) return
    llmTestResult.set('Testing connectivity…')
    try {
      const res = await client.testLlmConnection({
        provider: llmProvider(),
        modelId: llmModelId().trim(),
        ...(llmApiKey().trim() ? { apiKey: llmApiKey().trim() } : {}),
        ...(llmBaseUrl().trim() ? { baseUrl: llmBaseUrl().trim() } : {}),
      })
      llmTestResult.set(
        res.ok
          ? `OK (${res.latencyMs}ms) · ${res.provider}/${res.modelId}: ${res.reply ?? 'connected'}`
          : `Failed (${res.latencyMs}ms): ${res.error ?? 'unknown error'}`,
      )
    } catch (err) {
      llmTestResult.set(err instanceof Error ? err.message : String(err))
    }
  }

  const addExemption = async () => {
    const client = rpc()
    if (!client || !memBucket().trim() || !memKey().trim()) return
    try {
      await client.upsertMemory({
        bucket: memBucket().trim(),
        category: 'exemption',
        key: memKey().trim(),
        value: 'exempt',
        reason: memReason().trim() || 'Operator approved exemption',
      })
      memBucket.set('')
      memReason.set('')
      await refreshAll()
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    }
  }

  const selectSession = async (sid: string) => {
    const client = rpc()
    if (!client) return
    activeSessionId.set(sid)
    liveTrace.set([])
    latestAnswer.set('')
    try {
      const res = await client.getMessages(sid)
      transcript.set(
        res.messages.filter(
          (m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim(),
        ),
      )
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    }
  }

  const sendPrompt = async () => {
    const client = rpc()
    const text = promptDraft().trim()
    if (!client || !text || runningTurn()) return
    runningTurn.set(true)
    error.set(null)
    liveTrace.set([])
    latestAnswer.set('')
    try {
      let sid = activeSessionId()
      if (!sid) {
        const created = await client.createSession(text.slice(0, 60))
        sid = created.session.id
        activeSessionId.set(sid)
      }
      await client.runTurnSse(sid, text, (ev) => {
        if (ev.type === 'plan_progress' && Array.isArray(ev.steps)) {
          const steps = ev.steps as Array<{ title?: string; status?: string }>
          liveTrace.update((list) => [
            ...list,
            `[PLAN] ${steps.map((s) => `${s.status}:${s.title}`).join(' | ')}`,
          ])
        } else if (ev.type === 'subagent_start') {
          liveTrace.update((list) => [
            ...list,
            `⇢ [swarm:${String(ev.role)}] ${String(ev.title ?? '')}`,
          ])
        } else if (ev.type === 'subagent_end') {
          liveTrace.update((list) => [
            ...list,
            `⇠ [swarm:${String(ev.role)}] ${String(ev.status)} (${String(ev.toolCalls ?? 0)} calls)`,
          ])
        } else if (ev.type === 'cost_update') {
          const usd = Number(ev.estimatedCostUsd ?? 0).toFixed(4)
          const cache = String(ev.cacheHitRatioPct ?? 0)
          statusBanner.set(`Model ${String(ev.modelId ?? '')} · ~$${usd} · cache ${cache}%`)
        } else if (ev.type === 'tool_start') {
          liveTrace.update((list) => [...list, `▸ ${String(ev.tool)} ${String(ev.target ?? '')}`])
        } else if (ev.type === 'tool_end') {
          liveTrace.update((list) => [
            ...list,
            `✓ ${String(ev.tool)} [${String(ev.status)}] ${String(ev.summary ?? '')}`,
          ])
        } else if (ev.type === 'plan_proposed') {
          liveTrace.update((list) => [
            ...list,
            `[L2 PLAN PROPOSED] ${String(ev.title)} — review in Governance tab`,
          ])
        } else if (ev.type === 'job_proposed') {
          liveTrace.update((list) => [
            ...list,
            `[L3 DRY-RUN PROPOSED] ${String(ev.title)} — review in Governance tab`,
          ])
        } else if (ev.type === 'ask') {
          liveTrace.update((list) => [
            ...list,
            `[?] ${String(ev.question ?? '')} ${Array.isArray(ev.options) ? ev.options.join(' / ') : ''}`,
          ])
        } else if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
          const delta = ev.delta
          latestAnswer.update((prev) => prev + delta)
        } else if (typeof ev.answer === 'string' && ev.answer) {
          latestAnswer.set(ev.answer)
        } else if (typeof ev.error === 'string') {
          error.set(ev.error)
        }
      })
      promptDraft.set('')
      await Promise.all([refreshAll(), selectSession(sid)])
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    } finally {
      runningTurn.set(false)
    }
  }

  const runFleetAudit = async () => {
    const client = rpc()
    if (!client || fleetRunning()) return
    fleetRunning.set(true)
    error.set(null)
    try {
      const res = await client.runFleetAudit(true)
      fleetReport.set(res)
      tab.set('fleet')
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    } finally {
      fleetRunning.set(false)
    }
  }

  const runSql = async () => {
    const client = rpc()
    if (!client) return
    error.set(null)
    try {
      const b = sqlBucket().trim()
      const res = await client.runSql({
        sql: sqlQuery(),
        mode: b ? 'bucket_listing' : 'sql',
        bucket: b || undefined,
      })
      sqlOutput.set(
        `Returned ${res.rows.length} row(s) in ${res.elapsedMs}ms\n\n${JSON.stringify(res.rows.slice(0, 50), null, 2)}`,
      )
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err))
    }
  }

  // Bootstrap sidecar connection (discover existing -> else auto-launch local sagent daemon)
  const bootstrapConnection = async () => {
    statusBanner.set('Discovering local sagent daemon…')
    const found = await discoverSidecarConnection()
    if (found) {
      conn.set(found)
      void refreshAll()
      return
    }
    statusBanner.set('Auto-launching local sagent daemon…')
    const spawned = await autoLaunchLocalDaemon()
    if (spawned) {
      ownedSidecar = spawned.child
      conn.set(spawned.conn)
      void refreshAll()
    } else {
      statusBanner.set('Standalone mode — click Launch Local Daemon or enter sagent serve URL.')
    }
  }
  void bootstrapConnection()

  void Application.launchAtLogin()
    .then((yes) => launchAtLogin.set(yes))
    .catch(() => undefined)

  const pollTimer = setInterval(() => {
    if (rpc()) void refreshAll()
  }, 30_000)
  cleanup(() => {
    clearInterval(pollTimer)
    try {
      ownedSidecar?.kill()
    } catch {
      // ignore cleanup error
    }
  })

  // Custom native title bar (40pt height)
  effect(() => {
    win.set({ titleBar: { style: 'hidden', height: 40 } })
  })

  // Native Application Menu (macOS menu bar / Win+Linux shortcuts & dropdowns)
  const menus = (): Array<{ label: string; submenu: MenuItem[] }> => [
    {
      label: 'Storage',
      submenu: [
        {
          label: 'New Agent Session',
          shortcut: 'mod+n',
          onSelect: () => {
            activeSessionId.set(null)
            transcript.set([])
            liveTrace.set([])
            latestAnswer.set('')
            tab.set('agent')
          },
        },
        {
          label: 'Run Fleet Posture Audit',
          shortcut: 'mod+shift+f',
          onSelect: () => void runFleetAudit(),
        },
        { label: 'Refresh State', shortcut: 'mod+r', onSelect: () => void refreshAll() },
        { type: 'separator' },
        ...(mac ? [] : [{ role: 'quit' as const, label: 'Quit Storage Agent' }]),
      ],
    },
    {
      label: 'Navigate',
      submenu: [
        { label: 'Agent Console', shortcut: 'mod+1', onSelect: () => tab.set('agent') },
        { label: 'Object Browser', shortcut: 'mod+2', onSelect: () => tab.set('browser') },
        { label: 'Accounts', shortcut: 'mod+3', onSelect: () => tab.set('accounts') },
        { label: 'DuckDB SQL Lab', shortcut: 'mod+4', onSelect: () => tab.set('sql') },
        { label: 'Fleet Posture', shortcut: 'mod+5', onSelect: () => tab.set('fleet') },
        { label: 'Plans & Jobs', shortcut: 'mod+6', onSelect: () => tab.set('governance') },
        { label: 'Watch & Alerts', shortcut: 'mod+7', onSelect: () => tab.set('watches') },
        { label: 'LLM & Memory', shortcut: 'mod+8', onSelect: () => tab.set('settings') },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'close' }],
    },
  ]

  effect(() => {
    Menu.setApplicationMenu([
      mac && {
        label: 'Storage Agent',
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'showAll' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      ...menus(),
    ])
  })

  // Native System Tray icon with live unread alerts & pending approval badge
  const shown = computed(() => win.state()?.visible ?? true)
  const trayTooltip = computed(() => {
    const parts = ['Storage Agent']
    if (unreadAlerts() > 0) parts.push(`${unreadAlerts()} alert(s)`)
    if (pendingApprovals() > 0) parts.push(`${pendingApprovals()} pending approval(s)`)
    return parts.join(' · ')
  })

  effect(() => {
    Tray.set({
      icon: trayIcon,
      tooltip: trayTooltip(),
      onClick: () => win.focus(),
      menu: [
        {
          label: shown() ? 'Hide Storage Agent' : 'Show Storage Agent',
          onSelect: () => (shown() ? win.hide() : win.focus()),
        },
        {
          label: `Pending Approvals (${pendingApprovals()})`,
          onSelect: () => {
            tab.set('governance')
            win.focus()
          },
        },
        {
          label: `Unread Drift Alerts (${unreadAlerts()})`,
          onSelect: () => {
            tab.set('watches')
            win.focus()
          },
        },
        { type: 'separator' },
        { label: 'Run Fleet Posture Audit', onSelect: () => void runFleetAudit() },
        {
          label: 'Open at Login',
          checked: launchAtLogin(),
          onSelect: () =>
            void Application.setLaunchAtLogin(!launchAtLogin())
              .then(() => Application.launchAtLogin().then((y) => launchAtLogin.set(y)))
              .catch(() => undefined),
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    })
  })
  cleanup(() => Tray.set(null))

  const menuButtons: Record<string, { x: number; width: number }> = {}
  const barHeight = () => titleBar().height || 40

  const navItems: Array<{ id: DesktopTab; label: string }> = [
    { id: 'agent', label: 'Agent Console' },
    { id: 'browser', label: 'Object Browser' },
    { id: 'accounts', label: 'Accounts' },
    { id: 'sql', label: 'DuckDB SQL' },
    { id: 'fleet', label: 'Fleet Posture' },
    { id: 'governance', label: 'Plans & Jobs' },
    { id: 'watches', label: 'Watch & Alerts' },
    { id: 'settings', label: 'LLM & Memory' },
  ]

  return (
    <View style={{ flex: 1, backgroundColor: palette().bg }}>
      {/* Custom Native Title Bar */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: barHeight(),
          paddingLeft: titleBar().left + 12,
          paddingRight: titleBar().right + 12,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          backgroundColor: palette().bar,
        }}
      >
        <Text style={{ fontSize: 13, fontWeight: '700', color: palette().fg }}>
          Storage Agent v2
        </Text>
        <If when={!mac}>
          <Each of={menus()}>
            {(m) => (
              <View
                onLayout={(e) => {
                  menuButtons[m().label] = { x: e.bounds.origin.x, width: e.bounds.size.width }
                }}
                onPress={() => {
                  const box = menuButtons[m().label]
                  Menu.popup(m().submenu, box ? { x: box.x, y: barHeight() } : undefined)
                }}
                style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 4 }}
              >
                <Text style={{ fontSize: 12, color: palette().muted }}>{m().label}</Text>
              </View>
            )}
          </Each>
        </If>
        <View style={{ flex: 1 }} />
        <Text style={{ fontSize: 11, color: palette().muted }}>{statusBanner()}</Text>
      </View>

      <View style={{ height: 1, backgroundColor: palette().border }} />

      {/* Connect Gate when launched standalone without sidecar */}
      <If when={!conn()}>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <View
            style={{
              width: 440,
              padding: 20,
              gap: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette().border,
              backgroundColor: palette().surface,
            }}
          >
            <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
              Connect to Local sagent Daemon
            </Text>
            <Text style={{ fontSize: 12, color: palette().muted }}>
              Start via `pnpm desktop` for automatic sidecar launch, or paste your `sagent serve`
              URL and Bearer token below.
            </Text>
            <Input
              value={urlDraft()}
              onChange={({ value }) => urlDraft.set(value)}
              placeholder="http://127.0.0.1:7420"
              style={{
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: palette().border,
                color: palette().fg,
                backgroundColor: palette().bg,
              }}
            />
            <Input
              value={tokenDraft()}
              secure
              onChange={({ value }) => tokenDraft.set(value)}
              placeholder="Bearer token"
              style={{
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: palette().border,
                color: palette().fg,
                backgroundColor: palette().bg,
              }}
            />
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Button
                onPress={() => void bootstrapConnection()}
                style={{
                  flex: 1,
                  padding: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: palette().border,
                  alignItems: 'center',
                }}
              >
                <Text style={{ color: palette().fg, fontWeight: '600' }}>Launch Local Daemon</Text>
              </Button>
              <Button
                onPress={() => {
                  if (!tokenDraft().trim()) return
                  conn.set({ baseUrl: urlDraft().trim(), token: tokenDraft().trim() })
                  void refreshAll()
                }}
                style={{
                  flex: 1,
                  padding: 10,
                  borderRadius: 6,
                  backgroundColor: palette().accent,
                  alignItems: 'center',
                }}
              >
                <Text style={{ color: '#ffffff', fontWeight: '600' }}>Connect</Text>
              </Button>
            </View>
          </View>
        </View>
      </If>

      {/* Main Workspace Shell */}
      <If when={Boolean(conn())}>
        <View style={{ flex: 1, flexDirection: 'row' }}>
          {/* Native Left Navigation Rail */}
          <View
            style={{
              width: 210,
              padding: 12,
              gap: 6,
              backgroundColor: palette().surface,
              borderColor: palette().border,
              borderWidth: 1,
            }}
          >
            <Each of={navItems}>
              {(item) => (
                <Button
                  onPress={() => tab.set(item().id)}
                  style={{
                    flexDirection: 'row',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 6,
                    backgroundColor: tab() === item().id ? palette().accent : 'transparent',
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: tab() === item().id ? '600' : '400',
                      color: tab() === item().id ? '#ffffff' : palette().fg,
                    }}
                  >
                    {item().label}
                  </Text>
                  <If when={item().id === 'governance' && pendingApprovals() > 0}>
                    <Text style={{ fontSize: 11, fontWeight: '700', color: palette().warn }}>
                      {pendingApprovals()}
                    </Text>
                  </If>
                  <If when={item().id === 'watches' && unreadAlerts() > 0}>
                    <Text style={{ fontSize: 11, fontWeight: '700', color: palette().danger }}>
                      {unreadAlerts()}
                    </Text>
                  </If>
                </Button>
              )}
            </Each>
            <View style={{ flex: 1 }} />
            <If when={Boolean(auditState())}>
              <Text
                style={{
                  fontSize: 11,
                  color: auditState()?.valid ? palette().ok : palette().danger,
                }}
              >
                Audit Chain: {auditState()?.valid ? 'SHA-256 OK' : 'TAMPER'} ({auditState()?.count})
              </Text>
            </If>
            <Button
              onPress={() => void refreshAll()}
              style={{
                paddingVertical: 7,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: palette().border,
                alignItems: 'center',
              }}
            >
              <Text style={{ fontSize: 12, color: palette().fg }}>Refresh State</Text>
            </Button>
          </View>

          {/* Main Native Content Canvas */}
          <Scroll style={{ flex: 1, padding: 18 }}>
            <View style={{ gap: 14 }}>
              <If when={Boolean(error())}>
                <View
                  style={{
                    padding: 10,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: palette().danger,
                    backgroundColor: palette().surface,
                  }}
                >
                  <Text style={{ color: palette().danger, fontSize: 12 }}>{error()}</Text>
                </View>
              </If>

              {/* 1. Agent Console */}
              <If when={tab() === 'agent'}>
                <View style={{ gap: 12 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                      Agent Console
                    </Text>
                    <Button
                      onPress={() => {
                        activeSessionId.set(null)
                        transcript.set([])
                        liveTrace.set([])
                        latestAnswer.set('')
                      }}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                      }}
                    >
                      <Text style={{ fontSize: 12, color: palette().fg }}>
                        New Session ({sessions().length})
                      </Text>
                    </Button>
                  </View>

                  <View
                    style={{
                      padding: 12,
                      gap: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: palette().border,
                      backgroundColor: palette().surface,
                    }}
                  >
                    <Input
                      value={promptDraft()}
                      multiline
                      onChange={({ value }) => promptDraft.set(value)}
                      onSubmit={() => void sendPrompt()}
                      placeholder="Ask about 403 root causes, Lifecycle 128 KiB cost traps, Iceberg/Delta health, or cross-cloud audits…"
                      style={{
                        minHeight: 72,
                        padding: 10,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Button
                        disabled={runningTurn()}
                        onPress={() => void sendPrompt()}
                        style={{
                          flex: 1,
                          paddingHorizontal: 14,
                          paddingVertical: 8,
                          borderRadius: 6,
                          backgroundColor: palette().accent,
                          alignItems: 'center',
                        }}
                      >
                        <Text style={{ color: '#ffffff', fontWeight: '600' }}>
                          {runningTurn() ? 'Investigating…' : 'Run Agent Turn'}
                        </Text>
                      </Button>
                      <If when={runningTurn() && Boolean(activeSessionId())}>
                        <Button
                          onPress={() => {
                            const sid = activeSessionId()
                            if (sid) void rpc()?.cancelTurn(sid)
                          }}
                          style={{
                            paddingHorizontal: 12,
                            paddingVertical: 8,
                            borderRadius: 6,
                            backgroundColor: palette().danger,
                            alignItems: 'center',
                          }}
                        >
                          <Text style={{ color: '#ffffff', fontWeight: '600' }}>Stop</Text>
                        </Button>
                      </If>
                      <If when={!runningTurn() && Boolean(activeSessionId())}>
                        <Button
                          onPress={() => {
                            const sid = activeSessionId()
                            const client = rpc()
                            if (sid && client) {
                              void client
                                .forkSession(sid)
                                .then(async (res) => {
                                  await refreshAll()
                                  await selectSession(res.session.id)
                                })
                                .catch((e) => error.set(String(e)))
                            }
                          }}
                          style={{
                            paddingHorizontal: 12,
                            paddingVertical: 8,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: palette().border,
                            alignItems: 'center',
                          }}
                        >
                          <Text style={{ color: palette().fg }}>Fork</Text>
                        </Button>
                      </If>
                    </View>
                  </View>

                  <If when={sessions().length > 0}>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <Each of={sessions().slice(0, 5)}>
                        {(s) => (
                          <Button
                            onPress={() => void selectSession(s().id)}
                            style={{
                              paddingHorizontal: 8,
                              paddingVertical: 4,
                              borderRadius: 4,
                              borderWidth: 1,
                              borderColor:
                                activeSessionId() === s().id ? palette().accent : palette().border,
                              backgroundColor: palette().surface,
                            }}
                          >
                            <Text style={{ fontSize: 11, color: palette().fg }}>
                              {s().title.slice(0, 22)}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>

                  <If when={liveTrace().length > 0}>
                    <View
                      style={{
                        padding: 12,
                        gap: 4,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette().border,
                        backgroundColor: palette().surface,
                      }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '600', color: palette().fg }}>
                        Live SSE Tool Trace
                      </Text>
                      <Each of={liveTrace()}>
                        {(line) => (
                          <Text style={{ fontSize: 12, color: palette().muted }}>{line()}</Text>
                        )}
                      </Each>
                    </View>
                  </If>

                  <If when={Boolean(latestAnswer())}>
                    <View
                      style={{
                        padding: 12,
                        gap: 6,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette().border,
                        backgroundColor: palette().surface,
                      }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '600', color: palette().fg }}>
                        Answer
                      </Text>
                      <Text style={{ fontSize: 13, color: palette().fg }}>{latestAnswer()}</Text>
                    </View>
                  </If>

                  <If when={transcript().length > 0}>
                    <View
                      style={{
                        padding: 12,
                        gap: 8,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette().border,
                        backgroundColor: palette().surface,
                      }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '600', color: palette().fg }}>
                        Session History
                      </Text>
                      <Each of={transcript()}>
                        {(m) => (
                          <View style={{ gap: 2 }}>
                            <Text
                              style={{ fontSize: 11, fontWeight: '700', color: palette().muted }}
                            >
                              {m().role.toUpperCase()}
                            </Text>
                            <Text style={{ fontSize: 12, color: palette().fg }}>{m().content}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>

              {/* 2. Multi-Cloud Accounts */}
              <If when={tab() === 'accounts'}>
                <View style={{ gap: 10 }}>
                  <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                    Multi-Cloud Storage Accounts ({accounts().length})
                  </Text>
                  <View
                    style={{
                      padding: 12,
                      gap: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: palette().border,
                      backgroundColor: palette().surface,
                    }}
                  >
                    <Text style={{ fontSize: 13, fontWeight: '600', color: palette().fg }}>
                      Add Account (Sealed in AES-256-GCM Vault)
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Input
                        value={newAccName()}
                        onChange={({ value }) => newAccName.set(value)}
                        placeholder="Account name (e.g. prod-minio)"
                        style={{
                          flex: 1,
                          padding: 8,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: palette().border,
                          color: palette().fg,
                          backgroundColor: palette().bg,
                        }}
                      />
                      <Input
                        value={newAccEndpoint()}
                        onChange={({ value }) => newAccEndpoint.set(value)}
                        placeholder="Endpoint URL (blank for AWS S3)"
                        style={{
                          flex: 1,
                          padding: 8,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: palette().border,
                          color: palette().fg,
                          backgroundColor: palette().bg,
                        }}
                      />
                    </View>
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Input
                        value={newAccKey()}
                        onChange={({ value }) => newAccKey.set(value)}
                        placeholder="Access Key ID"
                        style={{
                          flex: 1,
                          padding: 8,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: palette().border,
                          color: palette().fg,
                          backgroundColor: palette().bg,
                        }}
                      />
                      <Input
                        value={newAccSecret()}
                        secure
                        onChange={({ value }) => newAccSecret.set(value)}
                        placeholder="Secret Access Key"
                        style={{
                          flex: 1,
                          padding: 8,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: palette().border,
                          color: palette().fg,
                          backgroundColor: palette().bg,
                        }}
                      />
                      <Button
                        onPress={() => {
                          if (!newAccName().trim() || !newAccKey().trim()) return
                          void rpc()
                            ?.saveAccount({
                              name: newAccName().trim(),
                              endpoint: newAccEndpoint().trim(),
                              env: 'readonly',
                              auth: 'keys',
                              accessKeyId: newAccKey().trim(),
                              secretAccessKey: newAccSecret().trim(),
                            })
                            .then(() => {
                              newAccName.set('')
                              newAccEndpoint.set('')
                              newAccKey.set('')
                              newAccSecret.set('')
                              return refreshAll()
                            })
                            .catch((e) => error.set(String(e)))
                        }}
                        style={{
                          paddingHorizontal: 14,
                          paddingVertical: 8,
                          borderRadius: 6,
                          backgroundColor: palette().accent,
                        }}
                      >
                        <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '600' }}>
                          Save
                        </Text>
                      </Button>
                    </View>
                  </View>
                  <Each of={accounts()}>
                    {(a) => (
                      <View
                        style={{
                          padding: 12,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: palette().border,
                          backgroundColor: palette().surface,
                          flexDirection: 'row',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <View style={{ gap: 2 }}>
                          <Text style={{ fontSize: 14, fontWeight: '600', color: palette().fg }}>
                            {a().name} ({a().kind} · {a().env})
                          </Text>
                          <Text style={{ fontSize: 12, color: palette().muted }}>
                            Region: {a().region} · Scope:{' '}
                            {a().scope.buckets.length
                              ? a().scope.buckets.join(', ')
                              : 'all buckets'}
                          </Text>
                        </View>
                        <Button
                          onPress={() =>
                            void rpc()
                              ?.probeAccount(a().id)
                              .then(() => refreshAll())
                              .catch((e) => error.set(String(e)))
                          }
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: palette().border,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: palette().fg }}>Probe Caps</Text>
                        </Button>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              {/* 3. DuckDB SQL Lab */}
              <If when={tab() === 'sql'}>
                <View style={{ gap: 10 }}>
                  <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                    Embedded DuckDB SQL Lab
                  </Text>
                  <Input
                    value={sqlBucket()}
                    onChange={({ value }) => sqlBucket.set(value)}
                    placeholder="Optional bucket for live parallel listing (blank = raw s3:// SQL)"
                    style={{
                      padding: 10,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: palette().border,
                      color: palette().fg,
                      backgroundColor: palette().surface,
                    }}
                  />
                  <Input
                    value={sqlQuery()}
                    multiline
                    onChange={({ value }) => sqlQuery.set(value)}
                    style={{
                      minHeight: 80,
                      padding: 10,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: palette().border,
                      color: palette().fg,
                      backgroundColor: palette().surface,
                    }}
                  />
                  <Button
                    onPress={() => void runSql()}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      borderRadius: 6,
                      backgroundColor: palette().accent,
                      alignItems: 'center',
                    }}
                  >
                    <Text style={{ color: '#ffffff', fontWeight: '600' }}>Run DuckDB Query</Text>
                  </Button>
                  <If when={Boolean(sqlOutput())}>
                    <View
                      style={{
                        padding: 12,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette().border,
                        backgroundColor: palette().surface,
                      }}
                    >
                      <Text style={{ fontSize: 12, color: palette().fg }}>{sqlOutput()}</Text>
                    </View>
                  </If>
                </View>
              </If>

              {/* 4. Multi-Account Cross-Cloud Fleet Posture */}
              <If when={tab() === 'fleet'}>
                <View style={{ gap: 12 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                      Cross-Cloud Fleet Posture
                    </Text>
                    <Button
                      disabled={fleetRunning()}
                      onPress={() => void runFleetAudit()}
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 8,
                        borderRadius: 6,
                        backgroundColor: palette().accent,
                      }}
                    >
                      <Text style={{ color: '#ffffff', fontWeight: '600' }}>
                        {fleetRunning() ? 'Auditing…' : 'Run Fleet Posture Audit'}
                      </Text>
                    </Button>
                  </View>
                  <If when={Boolean(fleetReport())}>
                    <View
                      style={{
                        padding: 14,
                        gap: 6,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette().border,
                        backgroundColor: palette().surface,
                      }}
                    >
                      <Text style={{ fontSize: 16, fontWeight: '700', color: palette().fg }}>
                        Score: {fleetReport()?.report.postureScore}/100 (Grade{' '}
                        {fleetReport()?.report.grade})
                      </Text>
                      <Text style={{ fontSize: 12, color: palette().muted }}>
                        Audited {fleetReport()?.report.summary.accountsAudited} account(s),{' '}
                        {fleetReport()?.report.summary.bucketsAudited} bucket(s) · Critical:{' '}
                        {fleetReport()?.report.summary.criticalCount} · High:{' '}
                        {fleetReport()?.report.summary.highCount} · Medium:{' '}
                        {fleetReport()?.report.summary.mediumCount}
                      </Text>
                      <If when={Boolean(fleetReport()?.savedPath)}>
                        <Text style={{ fontSize: 11, color: palette().ok }}>
                          Exported Markdown report: {fleetReport()?.savedPath}
                        </Text>
                      </If>
                    </View>
                    <Each of={fleetReport()?.report.findings ?? []}>
                      {(f) => (
                        <View
                          style={{
                            padding: 12,
                            gap: 4,
                            borderRadius: 8,
                            borderWidth: 1,
                            borderColor: palette().border,
                            backgroundColor: palette().surface,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: '700',
                              color:
                                f().severity === 'critical' || f().severity === 'high'
                                  ? palette().danger
                                  : palette().warn,
                            }}
                          >
                            [{f().severity.toUpperCase()}] {f().title}
                          </Text>
                          <Text style={{ fontSize: 12, color: palette().muted }}>
                            {f().accountName} ({f().provider}) / {f().bucket}
                          </Text>
                          <Text style={{ fontSize: 12, color: palette().fg }}>
                            Fix: {f().recommendation}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </If>
                </View>
              </If>

              {/* 5. Out-of-Band Governance Center (L2 Plans & L3 Batch Jobs) */}
              <If when={tab() === 'governance'}>
                <View style={{ gap: 12 }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                      Out-of-Band Governance (L2 Plans & L3 Batch Jobs)
                    </Text>
                    <Input
                      value={reviewerDraft()}
                      onChange={({ value }) => reviewerDraft.set(value)}
                      placeholder="Reviewer ID"
                      style={{
                        width: 160,
                        padding: 6,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().surface,
                      }}
                    />
                  </View>
                  <Each of={plans()}>
                    {(p) => (
                      <View
                        style={{
                          padding: 12,
                          gap: 8,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: palette().border,
                          backgroundColor: palette().surface,
                        }}
                      >
                        <Text style={{ fontSize: 14, fontWeight: '700', color: palette().fg }}>
                          [L2] {p().title} ({p().accountName}) — {p().status}
                        </Text>
                        <Text style={{ fontSize: 12, color: palette().muted }}>{p().summary}</Text>
                        <Each of={p().steps}>
                          {(s) => (
                            <View style={{ gap: 2 }}>
                              <Text style={{ fontSize: 12, color: palette().fg }}>
                                • Step {s().index + 1}: {s().service}:{s().operation} — {s().reason}{' '}
                                [{s().status}]
                              </Text>
                              <Text style={{ fontSize: 11, color: palette().danger }}>
                                - Before:{' '}
                                {s().snapshot === null
                                  ? '(absent)'
                                  : JSON.stringify(s().snapshot).slice(0, 140)}
                              </Text>
                              <Text style={{ fontSize: 11, color: palette().ok }}>
                                + After: {JSON.stringify(s().input).slice(0, 140)}
                              </Text>
                            </View>
                          )}
                        </Each>
                        <View style={{ flexDirection: 'row', gap: 8 }}>
                          <Button
                            onPress={() =>
                              void rpc()
                                ?.simulatePlan(p().id)
                                .then((res) => {
                                  const s = res.simulation
                                  const msg = `[SIM ${s.overallRisk.toUpperCase()}] ${s.steps.map((x) => x.summary).join(' | ')}${s.warnings.length ? ` | WARN: ${s.warnings.join('; ')}` : ''}`
                                  exportedIac.set(msg)
                                })
                                .catch((e) => error.set(String(e)))
                            }
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 6,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                            }}
                          >
                            <Text style={{ color: palette().fg, fontSize: 12, fontWeight: '600' }}>
                              Simulate Impact
                            </Text>
                          </Button>
                          <If
                            when={
                              p().status === 'pending_approval' ||
                              p().status === 'awaiting_second_approval'
                            }
                          >
                            <Button
                              onPress={() =>
                                void rpc()
                                  ?.approvePlan(p().id, reviewerDraft())
                                  .then(() => refreshAll())
                                  .catch((e) => error.set(String(e)))
                              }
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 6,
                                backgroundColor: palette().ok,
                              }}
                            >
                              <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '600' }}>
                                {p().status === 'awaiting_second_approval'
                                  ? '2nd Reviewer Approve'
                                  : 'Approve & Apply'}
                              </Text>
                            </Button>
                            <Button
                              onPress={() =>
                                void rpc()
                                  ?.rejectPlan(p().id)
                                  .then(() => refreshAll())
                              }
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 6,
                                backgroundColor: palette().danger,
                              }}
                            >
                              <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '600' }}>
                                Reject
                              </Text>
                            </Button>
                          </If>
                          <Button
                            onPress={() =>
                              void rpc()
                                ?.exportPlanIac(p().id, 'terraform')
                                .then((r) => exportedIac.set(r.content))
                                .catch((e) => error.set(String(e)))
                            }
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 6,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                            }}
                          >
                            <Text style={{ color: palette().fg, fontSize: 12 }}>Terraform HCL</Text>
                          </Button>
                          <Button
                            onPress={() =>
                              void rpc()
                                ?.exportPlanIac(p().id, 'cloudformation')
                                .then((r) => exportedIac.set(r.content))
                                .catch((e) => error.set(String(e)))
                            }
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 6,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                            }}
                          >
                            <Text style={{ color: palette().fg, fontSize: 12 }}>CFN YAML</Text>
                          </Button>
                          <If when={p().status === 'applied'}>
                            <Button
                              onPress={() =>
                                void rpc()
                                  ?.rollbackPlan(p().id)
                                  .then(() => refreshAll())
                              }
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 6,
                                backgroundColor: palette().danger,
                              }}
                            >
                              <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '600' }}>
                                Roll Back
                              </Text>
                            </Button>
                          </If>
                        </View>
                      </View>
                    )}
                  </Each>

                  <If when={Boolean(exportedIac())}>
                    <View
                      style={{
                        padding: 12,
                        gap: 6,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette().accent,
                        backgroundColor: palette().surface,
                      }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '700', color: palette().fg }}>
                        Exported IaC Patch
                      </Text>
                      <Text style={{ fontSize: 11, color: palette().fg }}>{exportedIac()}</Text>
                    </View>
                  </If>

                  <Each of={jobs()}>
                    {(j) => (
                      <View
                        style={{
                          padding: 12,
                          gap: 6,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: palette().border,
                          backgroundColor: palette().surface,
                        }}
                      >
                        <Text style={{ fontSize: 14, fontWeight: '700', color: palette().fg }}>
                          [L3 {j().kind}] {j().title} — {j().status}
                        </Text>
                        <Text style={{ fontSize: 12, color: palette().muted }}>
                          Objects: {j().manifest.objectCount} · Bytes: {j().manifest.totalBytes} ·
                          Est Cost: ${j().manifest.estimatedApiCostUsd} · Done: {j().succeeded}/
                          {j().manifest.objectCount}
                        </Text>
                        <If when={j().status === 'pending_approval'}>
                          <View style={{ flexDirection: 'row', gap: 8 }}>
                            <Button
                              onPress={() =>
                                void rpc()
                                  ?.approveJob(j().id)
                                  .then(() => refreshAll())
                              }
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 6,
                                backgroundColor: palette().ok,
                              }}
                            >
                              <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '600' }}>
                                Approve & Run (Canary)
                              </Text>
                            </Button>
                            <Button
                              onPress={() =>
                                void rpc()
                                  ?.cancelJob(j().id)
                                  .then(() => refreshAll())
                              }
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 6,
                                backgroundColor: palette().danger,
                              }}
                            >
                              <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '600' }}>
                                Cancel
                              </Text>
                            </Button>
                          </View>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              {/* 6. Watch Daemon, Alert Inbox & Signed Webhook Channels */}
              <If when={tab() === 'watches'}>
                <View style={{ gap: 12 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                      Watch Daemon & Alert Inbox
                    </Text>
                    <If when={unreadAlerts() > 0}>
                      <Button
                        onPress={() =>
                          void rpc()
                            ?.ackAllAlerts()
                            .then(() => refreshAll())
                        }
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: palette().border,
                        }}
                      >
                        <Text style={{ fontSize: 12, color: palette().fg }}>
                          Acknowledge All ({unreadAlerts()})
                        </Text>
                      </Button>
                    </If>
                  </View>

                  <Each of={watches()}>
                    {(w) => (
                      <View
                        style={{
                          padding: 12,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: palette().border,
                          backgroundColor: palette().surface,
                          flexDirection: 'row',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <View style={{ gap: 2 }}>
                          <Text style={{ fontSize: 13, fontWeight: '700', color: palette().fg }}>
                            {w().name} ({w().kind} · every {w().intervalMinutes}m) —{' '}
                            {w().lastStatus}
                          </Text>
                          <Text style={{ fontSize: 12, color: palette().muted }}>
                            {w().lastSummary ?? 'Not yet run'}
                          </Text>
                        </View>
                        <Button
                          onPress={() =>
                            void rpc()
                              ?.runWatch(w().id)
                              .then(() => refreshAll())
                          }
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: palette().border,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: palette().fg }}>Run Now</Text>
                        </Button>
                      </View>
                    )}
                  </Each>

                  <Each of={alerts()}>
                    {(al) => (
                      <View
                        style={{
                          padding: 12,
                          gap: 4,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: palette().border,
                          backgroundColor: palette().surface,
                          opacity: al().acknowledged ? 0.55 : 1,
                        }}
                      >
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: '700',
                              color:
                                al().severity === 'critical' || al().severity === 'high'
                                  ? palette().danger
                                  : palette().warn,
                            }}
                          >
                            [{al().severity.toUpperCase()}] {al().title}
                          </Text>
                          <If when={!al().acknowledged}>
                            <Button
                              onPress={() =>
                                void rpc()
                                  ?.ackAlert(al().id)
                                  .then(() => refreshAll())
                              }
                              style={{
                                paddingHorizontal: 8,
                                paddingVertical: 3,
                                borderRadius: 4,
                                borderWidth: 1,
                                borderColor: palette().border,
                              }}
                            >
                              <Text style={{ fontSize: 11, color: palette().fg }}>Ack</Text>
                            </Button>
                          </If>
                        </View>
                        <Text style={{ fontSize: 12, color: palette().muted }}>{al().body}</Text>
                      </View>
                    )}
                  </Each>

                  <If when={channels().length > 0}>
                    <Text style={{ fontSize: 14, fontWeight: '700', color: palette().fg }}>
                      Signed Notification Channels ({channels().length})
                    </Text>
                    <Each of={channels()}>
                      {(ch) => (
                        <View
                          style={{
                            padding: 10,
                            borderRadius: 8,
                            borderWidth: 1,
                            borderColor: palette().border,
                            backgroundColor: palette().surface,
                            flexDirection: 'row',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                          }}
                        >
                          <Text style={{ fontSize: 12, color: palette().fg }}>
                            {ch().name} [{ch().kind}] ·{' '}
                            {ch().hasSigningSecret ? 'HMAC-SHA256' : 'unsigned'} ·{' '}
                            {ch().lastDeliveryStatus}
                          </Text>
                          <Button
                            onPress={() =>
                              void rpc()
                                ?.testChannel(ch().id)
                                .then(() => refreshAll())
                            }
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 5,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                            }}
                          >
                            <Text style={{ fontSize: 11, color: palette().fg }}>Test</Text>
                          </Button>
                        </View>
                      )}
                    </Each>
                  </If>
                </View>
              </If>

              {/* Tab: Visual Bucket / Object / Parquet Browser */}
              <If when={tab() === 'browser'}>
                <View style={{ gap: 12 }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                      Object & Parquet Browser
                    </Text>
                    <Button
                      onPress={() => void loadBrowseBuckets()}
                      style={{
                        paddingHorizontal: 12,
                        paddingVertical: 7,
                        borderRadius: 6,
                        backgroundColor: palette().accent,
                      }}
                    >
                      <Text style={{ color: '#ffffff', fontWeight: '600', fontSize: 12 }}>
                        {browseLoading() ? 'Loading…' : 'Load Buckets'}
                      </Text>
                    </Button>
                  </View>

                  <If when={accounts().length > 0}>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <Each of={accounts()}>
                        {(acct) => (
                          <Button
                            onPress={() => void loadBrowseBuckets(acct().id)}
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 5,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                              backgroundColor:
                                browseAccountId() === acct().id
                                  ? palette().accent
                                  : palette().surface,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 12,
                                color: browseAccountId() === acct().id ? '#ffffff' : palette().fg,
                              }}
                            >
                              {acct().name}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>

                  <If when={!browseBucket() && browseBuckets().length > 0}>
                    <View style={{ gap: 6 }}>
                      <Each of={browseBuckets()}>
                        {(b) => (
                          <Button
                            onPress={() => void openBrowseFolder(b().Name ?? '', '')}
                            style={{
                              padding: 10,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: palette().border,
                              backgroundColor: palette().surface,
                              flexDirection: 'row',
                              justifyContent: 'space-between',
                            }}
                          >
                            <Text style={{ fontSize: 13, fontWeight: '600', color: palette().fg }}>
                              s3://{b().Name}
                            </Text>
                            <Text style={{ fontSize: 11, color: palette().muted }}>Open →</Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>

                  <If when={Boolean(browseBucket())}>
                    <View style={{ gap: 8 }}>
                      <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                        <Button
                          onPress={() => {
                            const p = browsePrefix().replace(/\/+$/, '')
                            const idx = p.lastIndexOf('/')
                            if (p) {
                              void openBrowseFolder(
                                browseBucket(),
                                idx >= 0 ? `${p.slice(0, idx)}/` : '',
                              )
                            } else {
                              browseBucket.set('')
                            }
                          }}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 5,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: palette().border,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: palette().fg }}>← Up</Text>
                        </Button>
                        <Text style={{ fontSize: 13, fontWeight: '600', color: palette().fg }}>
                          s3://{browseBucket()}/{browsePrefix()}
                        </Text>
                      </View>

                      <Each of={browseFolders()}>
                        {(f) => (
                          <Button
                            onPress={() => void openBrowseFolder(browseBucket(), f())}
                            style={{
                              padding: 8,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                              backgroundColor: palette().surface,
                            }}
                          >
                            <Text style={{ fontSize: 12, color: palette().accent }}>📁 {f()}</Text>
                          </Button>
                        )}
                      </Each>

                      <Each of={browseObjects()}>
                        {(obj) => (
                          <Button
                            onPress={() => void inspectBrowseObject(obj().key)}
                            style={{
                              padding: 8,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                              backgroundColor: palette().surface,
                              flexDirection: 'row',
                              justifyContent: 'space-between',
                            }}
                          >
                            <Text style={{ fontSize: 12, color: palette().fg }}>{obj().key}</Text>
                            <Text style={{ fontSize: 11, color: palette().muted }}>
                              {obj().size} B · {obj().storageClass}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>

                  <If when={Boolean(browseDetail())}>
                    <View
                      style={{
                        padding: 12,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette().accent,
                        backgroundColor: palette().surface,
                        gap: 8,
                      }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '700', color: palette().fg }}>
                        Inspector: s3://{browseDetail()?.bucket}/{browseDetail()?.key}
                      </Text>
                      <Text style={{ fontSize: 11, color: palette().muted }}>
                        Metadata:{' '}
                        {JSON.stringify(browseDetail()?.head ?? {}, null, 2).slice(0, 800)}
                      </Text>
                      <If when={Boolean(browseDetail()?.parquetPreview)}>
                        <View style={{ gap: 4 }}>
                          <Text style={{ fontSize: 12, fontWeight: '700', color: palette().ok }}>
                            DuckDB Parquet Preview ({browseDetail()?.parquetPreview?.rowCount} rows)
                          </Text>
                          <Text style={{ fontSize: 11, color: palette().fg }}>
                            {JSON.stringify(
                              browseDetail()?.parquetPreview?.rows.slice(0, 10) ?? [],
                              null,
                              2,
                            )}
                          </Text>
                        </View>
                      </If>
                      <If when={Boolean(browseDetail()?.textPreview)}>
                        <View style={{ gap: 4 }}>
                          <Text
                            style={{ fontSize: 12, fontWeight: '700', color: palette().accent }}
                          >
                            Text / JSON Preview
                          </Text>
                          <Text style={{ fontSize: 11, color: palette().fg }}>
                            {browseDetail()?.textPreview}
                          </Text>
                        </View>
                      </If>
                    </View>
                  </If>
                </View>
              </If>

              {/* Tab: LLM Config Center & Persistent Topology Memory */}
              <If when={tab() === 'settings'}>
                <View style={{ gap: 14 }}>
                  <Text style={{ fontSize: 18, fontWeight: '700', color: palette().fg }}>
                    LLM Config Center (AES-256-GCM Vault)
                  </Text>
                  <View
                    style={{
                      padding: 14,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: palette().border,
                      backgroundColor: palette().surface,
                      gap: 10,
                    }}
                  >
                    <Text style={{ fontSize: 12, color: palette().muted }}>
                      Active source: {llmSummary()?.source ?? 'none'} ·{' '}
                      {llmSummary()?.hasApiKey
                        ? `Key ${llmSummary()?.apiKeyMasked ?? 'sealed'}`
                        : 'No key saved'}
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <Each of={['anthropic', 'openai', 'gemini', 'compatible'] as const}>
                        {(prov) => (
                          <Button
                            onPress={() => llmProvider.set(prov())}
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 6,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: palette().border,
                              backgroundColor:
                                llmProvider() === prov() ? palette().accent : palette().bg,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 12,
                                color: llmProvider() === prov() ? '#ffffff' : palette().fg,
                              }}
                            >
                              {prov()}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                    <Input
                      value={llmModelId()}
                      onChange={({ value }) => llmModelId.set(value)}
                      placeholder="Primary Model (e.g. claude-sonnet-4-5, gpt-4.1, gemini-2.5-pro)"
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <Input
                      value={llmFastModelId()}
                      onChange={({ value }) => llmFastModelId.set(value)}
                      placeholder="Optional Fast Model for dual-model routing (e.g. claude-haiku-4-5)"
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <Input
                      value={llmBaseUrl()}
                      onChange={({ value }) => llmBaseUrl.set(value)}
                      placeholder="Optional Base URL (e.g. http://127.0.0.1:11434/v1 for Ollama)"
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <Input
                      value={llmApiKey()}
                      secure
                      onChange={({ value }) => llmApiKey.set(value)}
                      placeholder="API Key (sealed in Vault; leave blank to keep existing)"
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Button
                        onPress={() => void saveLlm()}
                        style={{
                          paddingHorizontal: 14,
                          paddingVertical: 8,
                          borderRadius: 6,
                          backgroundColor: palette().accent,
                        }}
                      >
                        <Text style={{ color: '#ffffff', fontWeight: '600', fontSize: 12 }}>
                          Save to Vault
                        </Text>
                      </Button>
                      <Button
                        onPress={() => void testLlm()}
                        style={{
                          paddingHorizontal: 14,
                          paddingVertical: 8,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: palette().border,
                        }}
                      >
                        <Text style={{ color: palette().fg, fontWeight: '600', fontSize: 12 }}>
                          Test Connectivity
                        </Text>
                      </Button>
                    </View>
                    <If when={Boolean(llmTestResult())}>
                      <Text style={{ fontSize: 12, color: palette().ok }}>{llmTestResult()}</Text>
                    </If>
                  </View>

                  <Text style={{ fontSize: 16, fontWeight: '700', color: palette().fg }}>
                    Persistent Topology & Compliance Exemptions ({memoryItems().length})
                  </Text>
                  <View
                    style={{
                      padding: 12,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: palette().border,
                      backgroundColor: palette().surface,
                      gap: 8,
                    }}
                  >
                    <Input
                      value={memBucket()}
                      onChange={({ value }) => memBucket.set(value)}
                      placeholder="Bucket name to exempt (e.g. public-cdn-assets)"
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <Input
                      value={memKey()}
                      onChange={({ value }) => memKey.set(value)}
                      placeholder="Rule key (public_exposure or compliance_drift)"
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <Input
                      value={memReason()}
                      onChange={({ value }) => memReason.set(value)}
                      placeholder="Justification (e.g. Intentional public static site)"
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette().border,
                        color: palette().fg,
                        backgroundColor: palette().bg,
                      }}
                    />
                    <Button
                      onPress={() => void addExemption()}
                      style={{
                        paddingHorizontal: 12,
                        paddingVertical: 7,
                        borderRadius: 6,
                        backgroundColor: palette().accent,
                        alignItems: 'center',
                      }}
                    >
                      <Text style={{ color: '#ffffff', fontWeight: '600', fontSize: 12 }}>
                        Add Compliance Exemption
                      </Text>
                    </Button>
                  </View>
                  <Each of={memoryItems()}>
                    {(m) => (
                      <View
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: palette().border,
                          backgroundColor: palette().surface,
                          flexDirection: 'row',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <Text style={{ fontSize: 12, color: palette().fg }}>
                          [{m().category}] {m().bucket ? `s3://${m().bucket} · ` : ''}
                          {m().key}={m().value}
                          {m().reason ? ` (${m().reason})` : ''}
                        </Text>
                        <Button
                          onPress={() =>
                            void rpc()
                              ?.deleteMemory(m().id)
                              .then(() => refreshAll())
                          }
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: palette().danger,
                          }}
                        >
                          <Text style={{ fontSize: 11, color: palette().danger }}>Remove</Text>
                        </Button>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </Scroll>
        </View>
      </If>
    </View>
  )
}

export function mountDesktopApp(): void {
  mount(() => <Window id="main">{StorageAgentDesktopApp}</Window>)
}
