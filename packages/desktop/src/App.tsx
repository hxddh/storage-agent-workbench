/**
 * Storage Agent v50 — Ultra-Thin Native Shell (`longbridge/nsh`).
 *
 * ZERO Electron / Chromium bloat. ZERO duplicated 9-tab CRUD pages.
 * Does exactly three things natively and instantaneously:
 *   1. Zero-Dependency Embedded Runtime Supervisor (portable Node 22 + sagent + DuckDB)
 *   2. Native System Tray + Live `/v1/events` SSE Approval & Alert Badge
 *   3. Native Quick-Ask HUD + 1-Click L2/L3 Approval + "Open Full Canvas" in OS Browser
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
  type DesktopConnection,
  type DesktopJob,
  type DesktopPlan,
  DesktopRpcClient,
} from './rpc.js'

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
  if (envUrl && envTok) return { baseUrl: envUrl, token: envTok }
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const dataDir = process.env.SAGENT_DATA_DIR || (home ? `${home}/.sagent` : '')
  if (!dataDir) return null
  try {
    const raw = await fs.readFile(`${dataDir}/desktop-session.json`, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DesktopConnection>
    if (parsed.baseUrl && parsed.token) {
      const res = await fetch(`${parsed.baseUrl}/v1/health`).catch(() => null)
      if (res?.ok) return { baseUrl: parsed.baseUrl, token: parsed.token }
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

/** Open the full 3-Column Web Agent-Native Canvas in the user's native OS browser. */
function openFullCanvasInBrowser(conn: DesktopConnection): void {
  const proc = process as unknown as {
    spawn?: (cmd: string, args: string[]) => SpawnedChildHandle
  }
  if (typeof proc.spawn !== 'function') return
  const url = `${conn.baseUrl.replace(/\/$/, '')}/#token=${encodeURIComponent(conn.token)}`
  try {
    if (platform.os === 'macos') {
      proc.spawn('open', [url])
    } else if (platform.os === 'windows') {
      proc.spawn('cmd', ['/c', 'start', '', url])
    } else {
      proc.spawn('xdg-open', [url])
    }
  } catch {
    // Ignore browser launch errors in headless environments
  }
}

/**
 * Zero-Dependency Self-Contained Local Daemon Launcher.
 * Resolution: bundled `runtime/` (Node 22 + sagent + DuckDB + Web Canvas) -> ~/.sagent/bin/sagent -> PATH.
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
  const sep = isWin ? '\\' : '/'
  const home = process.env.HOME || process.env.USERPROFILE || ''

  const runtimeRoots: string[] = []
  if (process.env.SAGENT_BUNDLED_RUNTIME_DIR) {
    runtimeRoots.push(process.env.SAGENT_BUNDLED_RUNTIME_DIR)
  }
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
        if (res?.ok) return { conn: { baseUrl, token }, child }
        await new Promise((r) => setTimeout(r, 200))
      }
      child.kill()
    } catch {
      try {
        child?.kill()
      } catch {
        // ignore
      }
    }
  }
  return null
}

export function StorageAgentDesktopApp() {
  const win = currentWindow()
  win.set({ title: 'Storage Agent' })
  win.on('closePress', () => win.hide())

  const dark = () => colorScheme() === 'dark'
  const p = () =>
    dark()
      ? {
          bg: '#0b0e14',
          surface: '#121826',
          bar: '#171f30',
          border: '#253047',
          fg: '#e6edf7',
          muted: '#8b9bb4',
          accent: '#38bdf8',
          ok: '#34d399',
          warn: '#fbbf24',
          danger: '#f87171',
        }
      : {
          bg: '#f5f7fb',
          surface: '#ffffff',
          bar: '#e9edf5',
          border: '#d6dce8',
          fg: '#181c25',
          muted: '#5c667a',
          accent: '#0284c7',
          ok: '#16a34a',
          warn: '#d97706',
          danger: '#dc2626',
        }

  const conn = signal<DesktopConnection | null>(null)
  const urlDraft = signal('http://127.0.0.1:7420')
  const tokenDraft = signal('')
  const version = signal('50.0.0')
  const statusBanner = signal('Booting embedded Storage Agent runtime…')
  const error = signal<string | null>(null)
  const launchAtLogin = signal(false)

  // Live governance & inbox state
  const accounts = signal<DesktopAccount[]>([])
  const plans = signal<DesktopPlan[]>([])
  const jobs = signal<DesktopJob[]>([])
  const alerts = signal<DesktopAlert[]>([])
  const simMap = signal<Record<string, string>>({})

  // Native Quick-Ask HUD state
  const sessionId = signal<string | null>(null)
  const promptDraft = signal('')
  const running = signal(false)
  const traces = signal<string[]>([])
  const answer = signal('')

  let rpc: DesktopRpcClient | null = null
  let ownedSidecar: SpawnedChildHandle | null = null
  let unsubEvents: (() => void) | null = null

  const pendingPlans = computed(() =>
    plans().filter(
      (x) => x.status === 'pending_approval' || x.status === 'awaiting_second_approval',
    ),
  )
  const pendingJobs = computed(() =>
    jobs().filter(
      (x) => x.status === 'pending_approval' || x.status === 'dry_run' || x.status === 'running',
    ),
  )
  const unreadAlerts = computed(() => alerts().filter((a) => !a.acknowledged))
  const attentionCount = computed(
    () => pendingPlans().length + pendingJobs().length + unreadAlerts().length,
  )

  const refreshAll = async (): Promise<void> => {
    if (!rpc) return
    try {
      const [h, aRes, pRes, jRes, alRes] = await Promise.all([
        rpc.health(),
        rpc.listAccounts(),
        rpc.listPlans(),
        rpc.listJobs(),
        rpc.listAlerts(true),
      ])
      version.set(h.version || '50.0.0')
      accounts.set(aRes.accounts ?? [])
      plans.set(pRes.plans ?? [])
      jobs.set(jRes.jobs ?? [])
      alerts.set(alRes.alerts ?? [])
      error.set(null)
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e))
    }
  }

  const connectWith = async (target: DesktopConnection): Promise<void> => {
    unsubEvents?.()
    unsubEvents = null
    const nextRpc = new DesktopRpcClient(target)
    const h = await nextRpc.health()
    if (!h.ok) throw new Error('Storage Agent daemon health check failed')
    rpc = nextRpc
    conn.set(target)
    version.set(h.version || '50.0.0')
    statusBanner.set(`Live · ${target.baseUrl} · v${h.version}`)
    await refreshAll()
    unsubEvents = nextRpc.subscribeEvents(() => {
      void refreshAll()
    })
  }

  // Boot: attach existing sidecar or launch zero-dependency embedded runtime
  effect(() => {
    let active = true
    void (async () => {
      try {
        launchAtLogin.set(await Application.launchAtLogin())
      } catch {
        // Optional on Linux
      }
      const existing = await discoverSidecarConnection()
      if (existing && active) {
        await connectWith(existing).catch(() => null)
        if (conn()) return
      }
      const launched = await autoLaunchLocalDaemon()
      if (launched && active) {
        ownedSidecar = launched.child
        await connectWith(launched.conn).catch((e) =>
          error.set(e instanceof Error ? e.message : String(e)),
        )
        return
      }
      if (active) {
        statusBanner.set('Paste local RPC URL & token from `sagent serve` to connect.')
      }
    })()
    cleanup(() => {
      active = false
      unsubEvents?.()
      try {
        ownedSidecar?.kill()
      } catch {
        // ignore
      }
    })
  })

  // Native System Tray & OS Menu react to live attention count
  effect(() => {
    const count = attentionCount()
    const current = conn()
    const trayMenu: MenuItem[] = [
      { label: 'Show Quick-Ask HUD', onSelect: () => win.focus() },
      ...(current
        ? [
            {
              label: 'Open Full Agent Canvas (Browser)',
              onSelect: () => openFullCanvasInBrowser(current),
            },
          ]
        : []),
      { type: 'separator' },
      { label: `Pending Approvals & Alerts: ${count}`, disabled: true },
      {
        label: 'Launch at Login',
        checked: launchAtLogin(),
        onSelect: () => {
          const next = !launchAtLogin()
          void Application.setLaunchAtLogin(next).then(() => launchAtLogin.set(next))
        },
      },
      { type: 'separator' },
      { role: 'quit', label: 'Quit Storage Agent' },
    ]
    Tray.set({
      icon: trayIcon,
      tooltip: count > 0 ? `Storage Agent (${count} pending)` : 'Storage Agent — Healthy',
      onClick: () => win.focus(),
      menu: trayMenu,
    })
    Menu.setApplicationMenu([
      ...(mac
        ? [
            {
              label: 'Storage Agent',
              submenu: [{ role: 'about' as const }, { role: 'quit' as const }],
            },
          ]
        : []),
      {
        label: 'Agent',
        submenu: [
          {
            label: 'New Quick-Ask Thread',
            shortcut: 'CmdOrCtrl+N',
            onSelect: () => {
              sessionId.set(null)
              answer.set('')
              traces.set([])
            },
          },
          ...(current
            ? [
                {
                  label: 'Open Full Canvas',
                  shortcut: 'CmdOrCtrl+O',
                  onSelect: () => openFullCanvasInBrowser(current),
                },
              ]
            : []),
          { label: 'Refresh State', shortcut: 'CmdOrCtrl+R', onSelect: () => void refreshAll() },
        ],
      },
    ])
  })

  const sendQuickAsk = async (): Promise<void> => {
    const text = promptDraft().trim()
    if (!rpc || !text || running()) return
    promptDraft.set('')
    error.set(null)
    running.set(true)
    traces.set([])
    answer.set('')
    try {
      let sid = sessionId()
      if (!sid) {
        const created = await rpc.createSession(text.slice(0, 48))
        sid = created.session.id
        sessionId.set(sid)
      }
      if (text.startsWith('/learn')) {
        const res = await rpc.learnSession(sid, text.slice(6).trim() || undefined)
        answer.set(`Distilled Living Skill "${res.skill.name}" -> ${res.skill.path}`)
        running.set(false)
        return
      }
      let buf = ''
      await rpc.runTurnSse(sid, text, (ev) => {
        if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
          buf += ev.delta
          answer.set(buf)
        } else if (ev.type === 'tool_start') {
          traces.update((t) => [...t.slice(-6), `▸ ${String(ev.name ?? 'tool')}`])
        } else if (ev.type === 'tool_end') {
          traces.update((t) => [
            ...t.slice(-6),
            `${ev.ok === false ? '✗' : '✓'} ${String(ev.name ?? 'tool')}: ${String(ev.summary ?? '').slice(0, 72)}`,
          ])
        } else if (ev.type === 'done' && typeof ev.answer === 'string' && ev.answer) {
          buf = ev.answer
          answer.set(buf)
        } else if (ev.type === 'error') {
          error.set(String(ev.error ?? 'Turn failed'))
        }
      })
      await refreshAll()
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e))
    } finally {
      running.set(false)
    }
  }

  const tb = titleBar()

  return (
    <View style={{ flex: 1, flexDirection: 'column', backgroundColor: p().bg }}>
      {/* Ultra-Thin Native Top Bar */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingTop: Math.max(10, tb.height > 0 ? 10 : 10),
          paddingBottom: 10,
          paddingLeft: Math.max(14, tb.left + 10),
          paddingRight: 14,
          backgroundColor: p().bar,
          borderWidth: 1,
          borderColor: p().border,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text style={{ fontSize: 14, fontWeight: '700', color: p().fg }}>Storage Agent</Text>
          <Text style={{ fontSize: 11, color: p().accent }}>v{version()}</Text>
          <Text style={{ fontSize: 11, color: p().muted }}>{accounts().length} clouds</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <If when={Boolean(conn())}>
            <Button
              onPress={() => {
                const c = conn()
                if (c) openFullCanvasInBrowser(c)
              }}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: p().accent,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>
                Open Full Canvas
              </Text>
            </Button>
          </If>
          <Button
            onPress={() => void refreshAll()}
            style={{
              paddingHorizontal: 8,
              paddingVertical: 5,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: p().border,
            }}
          >
            <Text style={{ fontSize: 12, color: p().fg }}>Sync</Text>
          </Button>
        </View>
      </View>

      <Scroll style={{ flex: 1, padding: 14 }}>
        <View style={{ flexDirection: 'column', gap: 12 }}>
          <Text style={{ fontSize: 11, color: p().muted }}>{statusBanner()}</Text>

          <If when={Boolean(error())}>
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: p().danger,
                backgroundColor: p().surface,
              }}
            >
              <Text style={{ fontSize: 12, color: p().danger }}>{error() ?? ''}</Text>
            </View>
          </If>

          {/* Manual Connect Fallback if daemon wasn't auto-launched */}
          <If when={!conn()}>
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: p().border,
                backgroundColor: p().surface,
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().fg }}>
                Connect to Local Daemon
              </Text>
              <Input
                value={urlDraft()}
                placeholder="http://127.0.0.1:7420"
                onChange={(e) => urlDraft.set(e.value)}
              />
              <Input
                value={tokenDraft()}
                secure
                placeholder="Bearer token"
                onChange={(e) => tokenDraft.set(e.value)}
              />
              <Button
                onPress={() =>
                  void connectWith({
                    baseUrl: urlDraft().trim(),
                    token: tokenDraft().trim(),
                  }).catch((e) => error.set(e instanceof Error ? e.message : String(e)))
                }
                style={{ padding: 8, borderRadius: 7, backgroundColor: p().accent }}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>Connect</Text>
              </Button>
            </View>
          </If>

          {/* Native 1-Click Approval & Alert Inbox */}
          <If when={Boolean(conn()) && attentionCount() > 0}>
            <View style={{ flexDirection: 'column', gap: 8 }}>
              <Text style={{ fontSize: 12, fontWeight: '700', color: p().warn }}>
                Action Inbox ({attentionCount()})
              </Text>

              <Each of={pendingPlans()}>
                {(plan) => (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: p().warn,
                      backgroundColor: p().surface,
                      gap: 6,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: p().fg }}>
                      L2 Plan: {plan().title || plan().summary}
                    </Text>
                    <If when={Boolean(simMap()[plan().id])}>
                      <Text style={{ fontSize: 11, color: p().muted }}>
                        {simMap()[plan().id] ?? ''}
                      </Text>
                    </If>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <Button
                        onPress={() => {
                          if (!rpc) return
                          void rpc
                            .approvePlan(plan().id)
                            .then(() => refreshAll())
                            .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
                        }}
                        style={{
                          paddingHorizontal: 9,
                          paddingVertical: 5,
                          borderRadius: 6,
                          backgroundColor: p().ok,
                        }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: '600', color: '#06121d' }}>
                          Approve &amp; Apply
                        </Text>
                      </Button>
                      <Button
                        onPress={() => {
                          if (!rpc) return
                          void rpc
                            .simulatePlan(plan().id)
                            .then((r) =>
                              simMap.update((m) => ({
                                ...m,
                                [plan().id]:
                                  `[${r.simulation.overallRisk.toUpperCase()}] ${r.simulation.warnings.join('; ') || `${r.simulation.steps.length} step(s) simulated clean`}`,
                              })),
                            )
                            .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
                        }}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: p().border,
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().fg }}>Simulate</Text>
                      </Button>
                      <Button
                        onPress={() => {
                          if (!rpc) return
                          void rpc
                            .rejectPlan(plan().id)
                            .then(() => refreshAll())
                            .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
                        }}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: p().danger,
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().danger }}>Reject</Text>
                      </Button>
                    </View>
                  </View>
                )}
              </Each>

              <Each of={pendingJobs()}>
                {(job) => (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: p().warn,
                      backgroundColor: p().surface,
                      gap: 6,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: p().fg }}>
                      L3 Job ({job().kind}): {job().title} ({job().manifest.objectCount} objs)
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <If when={job().status === 'pending_approval' || job().status === 'dry_run'}>
                        <Button
                          onPress={() => {
                            if (!rpc) return
                            void rpc
                              .approveJob(job().id)
                              .then(() => refreshAll())
                              .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
                          }}
                          style={{
                            paddingHorizontal: 9,
                            paddingVertical: 5,
                            borderRadius: 6,
                            backgroundColor: p().ok,
                          }}
                        >
                          <Text style={{ fontSize: 11, fontWeight: '600', color: '#06121d' }}>
                            Approve &amp; Run
                          </Text>
                        </Button>
                      </If>
                      <Button
                        onPress={() => {
                          if (!rpc) return
                          void rpc
                            .cancelJob(job().id)
                            .then(() => refreshAll())
                            .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
                        }}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: p().danger,
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().danger }}>Cancel</Text>
                      </Button>
                    </View>
                  </View>
                )}
              </Each>

              <If when={unreadAlerts().length > 0}>
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: p().border,
                    backgroundColor: p().surface,
                    flexDirection: 'row',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                  }}
                >
                  <Text style={{ fontSize: 12, color: p().fg }}>
                    {unreadAlerts().length} unread watch alert(s)
                  </Text>
                  <Button
                    onPress={() => void rpc?.ackAllAlerts().then(() => refreshAll())}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: p().border,
                    }}
                  >
                    <Text style={{ fontSize: 11, color: p().fg }}>Ack All</Text>
                  </Button>
                </View>
              </If>
            </View>
          </If>

          {/* Native Quick-Ask HUD */}
          <If when={Boolean(conn())}>
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: p().border,
                backgroundColor: p().surface,
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: '700', color: p().fg }}>
                Quick-Ask Storage Agent
              </Text>
              <Input
                value={promptDraft()}
                placeholder="Ask anything about buckets, logs, 403s, Terraform, or /learn…"
                onChange={(e) => promptDraft.set(e.value)}
                onSubmit={() => void sendQuickAsk()}
              />
              <View style={{ flexDirection: 'row', gap: 6 }}>
                <Button
                  disabled={running() || !promptDraft().trim()}
                  onPress={() => void sendQuickAsk()}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: p().accent,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>
                    {running() ? 'Investigating…' : 'Ask'}
                  </Text>
                </Button>
                <If when={running() && Boolean(sessionId())}>
                  <Button
                    onPress={() => {
                      const sid = sessionId()
                      if (rpc && sid) void rpc.abortSession(sid)
                    }}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: p().danger,
                    }}
                  >
                    <Text style={{ fontSize: 12, color: p().danger }}>Stop</Text>
                  </Button>
                </If>
                <If when={!running() && Boolean(sessionId())}>
                  <Button
                    onPress={() => {
                      const sid = sessionId()
                      if (!rpc || !sid) return
                      void rpc
                        .learnSession(sid)
                        .then((r) =>
                          answer.set(`Distilled Living Skill "${r.skill.name}" -> ${r.skill.path}`),
                        )
                        .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
                    }}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: p().border,
                    }}
                  >
                    <Text style={{ fontSize: 12, color: p().fg }}>/learn Skill</Text>
                  </Button>
                </If>
              </View>

              <If when={traces().length > 0}>
                <View style={{ gap: 3 }}>
                  <Each of={traces()}>
                    {(line) => <Text style={{ fontSize: 11, color: p().muted }}>{line()}</Text>}
                  </Each>
                </View>
              </If>

              <If when={Boolean(answer())}>
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    backgroundColor: p().bg,
                    borderWidth: 1,
                    borderColor: p().border,
                  }}
                >
                  <Text style={{ fontSize: 12, color: p().fg }}>{answer()}</Text>
                </View>
              </If>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  )
}

export function mountDesktopApp(): void {
  mount(() => <Window id="main">{StorageAgentDesktopApp}</Window>)
}
