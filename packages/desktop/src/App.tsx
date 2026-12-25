/**
 * Storage Agent v51 — True Ultra-Thin Native Shell (`longbridge/nsh`, ~380 lines).
 *
 * ZERO Electron. ZERO duplicated workbench UI.
 * 1. Zero-Dependency Embedded Runtime Supervisor (portable Node 22 + sagent + DuckDB + Canvas)
 * 2. Native System Tray + Live `/v1/events` SSE Approval Badge
 * 3. Native Quick-Ask HUD + 1-Click L2/L3 Approval + "Open Full Canvas"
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
  type DesktopConnection,
  type DesktopJob,
  type DesktopPlan,
  DesktopRpcClient,
} from './rpc.js'

const mac = platform.os === 'macos'
interface SpawnedChildHandle {
  kill(): void
}

function genToken(): string {
  const seg = () =>
    Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, '0')
  return `sa_${Date.now().toString(16)}_${seg()}${seg()}${seg()}`
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  )
}

async function discoverExisting(): Promise<DesktopConnection | null> {
  if (process.env.SAGENT_RPC_URL && process.env.SAGENT_RPC_TOKEN) {
    return {
      baseUrl: process.env.SAGENT_RPC_URL.trim(),
      token: process.env.SAGENT_RPC_TOKEN.trim(),
    }
  }
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const dir = process.env.SAGENT_DATA_DIR || (home ? `${home}/.sagent` : '')
  if (!dir) return null
  try {
    const parsed = JSON.parse(
      await fs.readFile(`${dir}/desktop-session.json`, 'utf8'),
    ) as Partial<DesktopConnection>
    if (
      parsed.baseUrl &&
      parsed.token &&
      (await fetch(`${parsed.baseUrl}/v1/health`).catch(() => null))?.ok
    ) {
      return { baseUrl: parsed.baseUrl, token: parsed.token }
    }
  } catch {
    // none
  }
  return null
}

function openBrowser(conn: DesktopConnection): void {
  const proc = process as unknown as { spawn?: (cmd: string, args: string[]) => SpawnedChildHandle }
  if (typeof proc.spawn !== 'function') return
  const url = `${conn.baseUrl.replace(/\/$/, '')}/#token=${encodeURIComponent(conn.token)}`
  try {
    if (mac) proc.spawn('open', [url])
    else if (platform.os === 'windows') proc.spawn('cmd', ['/c', 'start', '', url])
    else proc.spawn('xdg-open', [url])
  } catch {
    // headless ignore
  }
}

async function launchEmbeddedDaemon(): Promise<{
  conn: DesktopConnection
  child: SpawnedChildHandle
} | null> {
  const proc = process as unknown as {
    spawn?: (cmd: string, args: string[]) => SpawnedChildHandle
    cwd?: () => string
    execPath?: string
  }
  if (typeof proc.spawn !== 'function') return null
  let port = 7420
  for (let p = 7420; p <= 7435; p++) {
    if (!(await fetch(`http://127.0.0.1:${p}/v1/health`).catch(() => null))) {
      port = p
      break
    }
  }
  const token = genToken()
  const baseUrl = `http://127.0.0.1:${port}`
  const isWin = platform.os === 'windows'
  const sep = isWin ? '\\' : '/'
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const roots: string[] = []
  if (process.env.SAGENT_BUNDLED_RUNTIME_DIR) roots.push(process.env.SAGENT_BUNDLED_RUNTIME_DIR)
  const cwd = typeof proc.cwd === 'function' ? proc.cwd() : ''
  if (cwd)
    roots.push(
      `${cwd}${sep}runtime`,
      `${cwd}${sep}..${sep}Resources${sep}runtime`,
      `${cwd}${sep}Contents${sep}Resources${sep}runtime`,
    )
  if (typeof proc.execPath === 'string') {
    const idx = Math.max(proc.execPath.lastIndexOf('/'), proc.execPath.lastIndexOf('\\'))
    if (idx > 0) {
      const dir = proc.execPath.slice(0, idx)
      roots.push(`${dir}${sep}runtime`, `${dir}${sep}..${sep}Resources${sep}runtime`)
    }
  }
  const candidates: Array<[string, string[]]> = []
  for (const r of roots) {
    const nodeBin = isWin ? `${r}\\node.exe` : `${r}/bin/node`
    const entry = isWin ? `${r}\\sagent\\dist\\index.js` : `${r}/sagent/dist/index.js`
    const web = isWin ? `${r}\\web` : `${r}/web`
    if ((await exists(nodeBin)) && (await exists(entry))) {
      const args = [entry, 'serve', '--port', String(port), '--token', token]
      if (await exists(web)) args.push('--web-dir', web)
      candidates.push([nodeBin, args])
    }
  }
  if (home) {
    const localBin = isWin
      ? `${home}\\.sagent\\cli\\node_modules\\.bin\\sagent.cmd`
      : `${home}/.sagent/bin/sagent`
    if (await exists(localBin))
      candidates.push([localBin, ['serve', '--port', String(port), '--token', token]])
  }
  candidates.push(['sagent', ['serve', '--port', String(port), '--token', token]])

  for (const [cmd, args] of candidates) {
    let child: SpawnedChildHandle | null = null
    try {
      child = proc.spawn(cmd, args)
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        if ((await fetch(`${baseUrl}/v1/health`).catch(() => null))?.ok)
          return { conn: { baseUrl, token }, child }
        await new Promise((r) => setTimeout(r, 200))
      }
      child.kill()
    } catch {
      try {
        child?.kill()
      } catch {
        /* ignore */
      }
    }
  }
  return null
}

export function StorageAgentDesktopApp() {
  const win = currentWindow()
  win.set({ title: 'Storage Agent' })
  win.on('closePress', () => win.hide())

  const p = () =>
    colorScheme() === 'dark'
      ? {
          bg: '#090d14',
          surf: '#121826',
          bar: '#171f30',
          bdr: '#253047',
          fg: '#e6edf7',
          mut: '#8b9bb4',
          acc: '#38bdf8',
          ok: '#34d399',
          warn: '#fbbf24',
          err: '#f87171',
        }
      : {
          bg: '#f5f7fb',
          surf: '#ffffff',
          bar: '#e9edf5',
          bdr: '#d6dce8',
          fg: '#181c25',
          mut: '#5c667a',
          acc: '#0284c7',
          ok: '#16a34a',
          warn: '#d97706',
          err: '#dc2626',
        }

  const conn = signal<DesktopConnection | null>(null)
  const urlDraft = signal('http://127.0.0.1:7420')
  const tokDraft = signal('')
  const version = signal('51.0.0')
  const banner = signal('Booting embedded Storage Agent runtime…')
  const error = signal<string | null>(null)
  const launchAtLogin = signal(false)
  const accounts = signal<DesktopAccount[]>([])
  const plans = signal<DesktopPlan[]>([])
  const jobs = signal<DesktopJob[]>([])
  const simNote = signal<Record<string, string>>({})
  const sessionId = signal<string | null>(null)
  const promptDraft = signal('')
  const running = signal(false)
  const traces = signal<string[]>([])
  const answer = signal('')

  let rpc: DesktopRpcClient | null = null
  let sidecar: SpawnedChildHandle | null = null
  let unsub: (() => void) | null = null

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
  const pendingCount = computed(() => pendingPlans().length + pendingJobs().length)

  const sync = async () => {
    if (!rpc) return
    try {
      const [h, a, pl, jb] = await Promise.all([
        rpc.health(),
        rpc.listAccounts(),
        rpc.listPlans(),
        rpc.listJobs(),
      ])
      version.set(h.version || '51.0.0')
      accounts.set(a.accounts ?? [])
      plans.set(pl.plans ?? [])
      jobs.set(jb.jobs ?? [])
      error.set(null)
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e))
    }
  }

  const attach = async (target: DesktopConnection) => {
    unsub?.()
    const next = new DesktopRpcClient(target)
    const h = await next.health()
    if (!h.ok) throw new Error('Daemon health check failed')
    rpc = next
    conn.set(target)
    version.set(h.version || '51.0.0')
    banner.set(`Live · ${target.baseUrl} · v${h.version}`)
    await sync()
    unsub = next.subscribeEvents(() => void sync())
  }

  effect(() => {
    let alive = true
    void (async () => {
      try {
        launchAtLogin.set(await Application.launchAtLogin())
      } catch {
        /* optional */
      }
      const existing = await discoverExisting()
      if (existing && alive) {
        await attach(existing).catch(() => null)
        if (conn()) return
      }
      const launched = await launchEmbeddedDaemon()
      if (launched && alive) {
        sidecar = launched.child
        await attach(launched.conn).catch((e) =>
          error.set(e instanceof Error ? e.message : String(e)),
        )
        return
      }
      if (alive) banner.set('Paste local URL & Bearer token from `sagent serve`.')
    })()
    cleanup(() => {
      alive = false
      unsub?.()
      try {
        sidecar?.kill()
      } catch {
        /* ignore */
      }
    })
  })

  effect(() => {
    const count = pendingCount()
    const c = conn()
    const trayMenu: MenuItem[] = [
      { label: 'Show Quick-Ask HUD', onSelect: () => win.focus() },
      ...(c ? [{ label: 'Open Full Agent Canvas', onSelect: () => openBrowser(c) }] : []),
      { type: 'separator' },
      { label: `Pending Approvals: ${count}`, disabled: true },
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
      tooltip: count > 0 ? `Storage Agent (${count} pending)` : 'Storage Agent — Ready',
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
          ...(c
            ? [
                {
                  label: 'Open Full Canvas',
                  shortcut: 'CmdOrCtrl+O',
                  onSelect: () => openBrowser(c),
                },
              ]
            : []),
          { label: 'Refresh', shortcut: 'CmdOrCtrl+R', onSelect: () => void sync() },
        ],
      },
    ])
  })

  const ask = async () => {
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
        sid = (await rpc.createSession(text.slice(0, 48))).session.id
        sessionId.set(sid)
      }
      if (text.startsWith('/learn')) {
        const res = await rpc.learnSession(sid, text.slice(6).trim() || undefined)
        answer.set(
          `${res.skill.evolved ? 'Evolved' : 'Distilled'} Living Skill "${res.skill.name}" -> ${res.skill.path}`,
        )
        running.set(false)
        return
      }
      let buf = ''
      await rpc.runTurnSse(sid, text, (ev) => {
        if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
          buf += ev.delta
          answer.set(buf)
        } else if (ev.type === 'tool_end')
          traces.update((t) => [
            ...t.slice(-5),
            `${ev.status === 'ok' ? '✓' : '✗'} ${String(ev.tool ?? 'tool')}: ${String(ev.summary ?? '').slice(0, 68)}`,
          ])
        else if (ev.type === 'ui_view' && ev.view)
          traces.update((t) => [
            ...t.slice(-5),
            `◆ Rendered interactive ${(ev.view as { kind?: string }).kind ?? 'view'} (open Canvas for rich chart)`,
          ])
        else if (ev.type === 'done' && typeof ev.answer === 'string' && ev.answer) {
          buf = ev.answer
          answer.set(buf)
        } else if (ev.type === 'error') error.set(String(ev.message ?? 'Turn failed'))
      })
      await sync()
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e))
    } finally {
      running.set(false)
    }
  }

  const tb = titleBar()
  return (
    <View style={{ flex: 1, flexDirection: 'column', backgroundColor: p().bg }}>
      <View
        desktop={{ windowDrag: true }}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingTop: 10,
          paddingBottom: 10,
          paddingLeft: Math.max(14, tb.left + 10),
          paddingRight: 14,
          backgroundColor: p().bar,
          borderWidth: 1,
          borderColor: p().bdr,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text style={{ fontSize: 14, fontWeight: '700', color: p().fg }}>Storage Agent</Text>
          <Text style={{ fontSize: 11, color: p().acc }}>v{version()}</Text>
          <Text style={{ fontSize: 11, color: p().mut }}>{accounts().length} clouds</Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <If when={Boolean(conn())}>
            <Button
              onPress={() => {
                const c = conn()
                if (c) openBrowser(c)
              }}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: p().acc,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>
                Open Full Canvas
              </Text>
            </Button>
          </If>
          <Button
            onPress={() => void sync()}
            style={{
              paddingHorizontal: 8,
              paddingVertical: 5,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: p().bdr,
            }}
          >
            <Text style={{ fontSize: 12, color: p().fg }}>Sync</Text>
          </Button>
        </View>
      </View>

      <Scroll style={{ flex: 1, padding: 14 }}>
        <View style={{ flexDirection: 'column', gap: 12 }}>
          <Text style={{ fontSize: 11, color: p().mut }}>{banner()}</Text>
          <If when={Boolean(error())}>
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: p().err,
                backgroundColor: p().surf,
              }}
            >
              <Text style={{ fontSize: 12, color: p().err }}>{error() ?? ''}</Text>
            </View>
          </If>

          <If when={!conn()}>
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: p().bdr,
                backgroundColor: p().surf,
                gap: 8,
              }}
            >
              <Input
                value={urlDraft()}
                placeholder="http://127.0.0.1:7420"
                onChange={(e) => urlDraft.set(e.value)}
              />
              <Input
                value={tokDraft()}
                secure
                placeholder="Bearer token"
                onChange={(e) => tokDraft.set(e.value)}
              />
              <Button
                onPress={() =>
                  void attach({ baseUrl: urlDraft().trim(), token: tokDraft().trim() }).catch((e) =>
                    error.set(String(e)),
                  )
                }
                style={{ padding: 8, borderRadius: 7, backgroundColor: p().acc }}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>Connect</Text>
              </Button>
            </View>
          </If>

          <If when={Boolean(conn()) && pendingCount() > 0}>
            <View style={{ gap: 8 }}>
              <Text style={{ fontSize: 12, fontWeight: '700', color: p().warn }}>
                Approval Inbox ({pendingCount()})
              </Text>
              <Each of={pendingPlans()}>
                {(plan) => (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: p().warn,
                      backgroundColor: p().surf,
                      gap: 6,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: p().fg }}>
                      L2 Plan: {plan().title}
                    </Text>
                    <If when={Boolean(simNote()[plan().id])}>
                      <Text style={{ fontSize: 11, color: p().mut }}>
                        {simNote()[plan().id] ?? ''}
                      </Text>
                    </If>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <Button
                        onPress={() => void rpc?.approvePlan(plan().id).then(() => sync())}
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
                        onPress={() =>
                          void rpc?.simulatePlan(plan().id).then((r) =>
                            simNote.update((m) => ({
                              ...m,
                              [plan().id]:
                                `[${r.simulation.overallRisk.toUpperCase()}] ${r.simulation.warnings.join('; ') || 'Clean'}`,
                            })),
                          )
                        }
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: p().bdr,
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().fg }}>Simulate</Text>
                      </Button>
                      <Button
                        onPress={() => void rpc?.rejectPlan(plan().id).then(() => sync())}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: p().err,
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().err }}>Reject</Text>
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
                      backgroundColor: p().surf,
                      gap: 6,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: p().fg }}>
                      L3 Job ({job().kind}): {job().title}
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <If when={job().status === 'pending_approval' || job().status === 'dry_run'}>
                        <Button
                          onPress={() => void rpc?.approveJob(job().id).then(() => sync())}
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
                        onPress={() => void rpc?.cancelJob(job().id).then(() => sync())}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: p().err,
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().err }}>Cancel</Text>
                      </Button>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={Boolean(conn())}>
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: p().bdr,
                backgroundColor: p().surf,
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: '700', color: p().fg }}>
                Quick-Ask Storage Agent
              </Text>
              <Input
                value={promptDraft()}
                placeholder="Ask anything about buckets, 403s, costs, Iceberg, or /learn…"
                onChange={(e) => promptDraft.set(e.value)}
                onSubmit={() => void ask()}
              />
              <View style={{ flexDirection: 'row', gap: 6 }}>
                <Button
                  disabled={running() || !promptDraft().trim()}
                  onPress={() => void ask()}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: p().acc,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>
                    {running() ? 'Running…' : 'Ask'}
                  </Text>
                </Button>
                <If when={running() && Boolean(sessionId())}>
                  <Button
                    onPress={() => {
                      const s = sessionId()
                      if (s) void rpc?.cancelTurn(s)
                    }}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: p().err,
                    }}
                  >
                    <Text style={{ fontSize: 12, color: p().err }}>Stop</Text>
                  </Button>
                </If>
                <If when={!running() && Boolean(sessionId())}>
                  <Button
                    onPress={() => {
                      const s = sessionId()
                      if (s)
                        void rpc
                          ?.learnSession(s)
                          .then((r) =>
                            answer.set(`Living Skill "${r.skill.name}" -> ${r.skill.path}`),
                          )
                    }}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: p().bdr,
                    }}
                  >
                    <Text style={{ fontSize: 12, color: p().fg }}>/learn</Text>
                  </Button>
                </If>
              </View>
              <If when={traces().length > 0}>
                <View style={{ gap: 2 }}>
                  <Each of={traces()}>
                    {(line) => <Text style={{ fontSize: 11, color: p().mut }}>{line()}</Text>}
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
                    borderColor: p().bdr,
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
