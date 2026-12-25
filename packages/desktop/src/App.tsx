/**
 * Storage Agent v52 — Ultra-Thin Native Shell (`longbridge/nsh`).
 *
 * ZERO Electron. ZERO duplicated workbench UI or RPC client.
 * 1. Embedded Runtime Supervisor (`./launcher.ts`)
 * 2. Native System Tray + Live `/v1/events` SSE Approval Badge
 * 3. Compact Quick-Ask HUD + 1-Click L2/L3 Approval + "Open Full Canvas"
 */
import {
  type AccountSummary,
  type BatchJob,
  type ChangePlan,
  type RpcConnection,
  StorageRpcClient,
} from '@storage-agent/core/client'
import { cleanup, computed, effect, mount, platform, Scroll, signal, Text, View } from 'nsh'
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
import trayIcon from '../tray.svg'
import {
  discoverExisting,
  getPalette,
  launchEmbeddedDaemon,
  openBrowser,
  type SpawnedChildHandle,
} from './launcher.js'

const mac = platform.os === 'macos'
const card = (bdr: string, bg: string) => ({
  padding: 10,
  borderRadius: 8,
  borderWidth: 1,
  borderColor: bdr,
  backgroundColor: bg,
  gap: 6,
})
const btnOut = (bdr: string) => ({
  paddingHorizontal: 8,
  paddingVertical: 5,
  borderRadius: 6,
  borderWidth: 1,
  borderColor: bdr,
})
const btnFill = (bg: string) => ({
  paddingHorizontal: 10,
  paddingVertical: 5,
  borderRadius: 6,
  backgroundColor: bg,
})

export function StorageAgentDesktopApp() {
  const win = currentWindow()
  win.set({ title: 'Storage Agent' })
  win.on('closePress', () => win.hide())

  const p = getPalette
  const conn = signal<RpcConnection | null>(null)
  const urlDraft = signal('http://127.0.0.1:7420')
  const tokDraft = signal('')
  const version = signal('52.0.0')
  const banner = signal('Booting embedded Storage Agent runtime…')
  const error = signal<string | null>(null)
  const launchAtLogin = signal(false)
  const accounts = signal<AccountSummary[]>([])
  const plans = signal<ChangePlan[]>([])
  const jobs = signal<BatchJob[]>([])
  const simNote = signal<Record<string, string>>({})
  const approverDraft = signal<Record<string, string>>({})
  const sessionId = signal<string | null>(null)
  const promptDraft = signal('')
  const running = signal(false)
  const traces = signal<string[]>([])
  const answer = signal('')
  const pendingAsk = signal<{ question: string; options: string[] } | null>(null)

  let rpc: StorageRpcClient | null = null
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
      version.set(h.version || '52.0.0')
      accounts.set(a.accounts ?? [])
      plans.set(pl.plans ?? [])
      jobs.set(jb.jobs ?? [])
      error.set(null)
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e))
    }
  }

  const attach = async (target: RpcConnection) => {
    unsub?.()
    const next = new StorageRpcClient(target)
    const h = await next.health()
    if (!h.ok) throw new Error('Daemon health check failed')
    rpc = next
    conn.set(target)
    version.set(h.version || '52.0.0')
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
      if (launched) {
        if (!alive) {
          try {
            launched.child.kill()
          } catch {
            /* ignore */
          }
          return
        }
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
          void Application.setLaunchAtLogin(next)
            .then(() => launchAtLogin.set(next))
            .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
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

  const startNewThread = () => {
    if (running()) return
    sessionId.set(null)
    traces.set([])
    answer.set('')
    pendingAsk.set(null)
    error.set(null)
  }

  const ask = async (overrideText?: string) => {
    const text = (overrideText ?? promptDraft()).trim()
    if (!rpc || !text || running()) return
    if (overrideText === undefined) promptDraft.set('')
    error.set(null)
    running.set(true)
    traces.set([])
    answer.set('')
    pendingAsk.set(null)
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
        return
      }
      let buf = ''
      await rpc.streamTurn(sid, text, (ev) => {
        if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
          buf += ev.delta
          answer.set(buf)
        } else if (ev.type === 'tool_end') {
          traces.update((t) => [
            ...t.slice(-5),
            `${ev.status === 'ok' ? '✓' : '✗'} ${String(ev.tool ?? 'tool')}: ${String(ev.summary ?? '').slice(0, 68)}`,
          ])
        } else if (ev.type === 'ui_view' && ev.view) {
          traces.update((t) => [
            ...t.slice(-5),
            `◆ Rendered ${(ev.view as { kind?: string }).kind ?? 'view'} (open Canvas for rich chart)`,
          ])
        } else if (ev.type === 'ask' && typeof ev.question === 'string') {
          pendingAsk.set({
            question: ev.question,
            options: Array.isArray(ev.options) ? ev.options.map((o) => String(o)) : [],
          })
        } else if (ev.type === 'done' && typeof ev.answer === 'string' && ev.answer) {
          buf = ev.answer
          answer.set(buf)
        } else if (ev.type === 'error') {
          error.set(String(ev.message ?? 'Turn failed'))
        }
      })
      await sync()
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e))
    } finally {
      running.set(false)
    }
  }

  const runAction = (fn: () => Promise<unknown>) => {
    void fn().catch((e) => error.set(e instanceof Error ? e.message : String(e)))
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
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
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
              style={btnFill(p().acc)}
            >
              <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>Canvas</Text>
            </Button>
          </If>
          <Button onPress={() => void sync()} style={btnOut(p().bdr)}>
            <Text style={{ fontSize: 12, color: p().fg }}>Sync</Text>
          </Button>
        </View>
      </View>

      <Scroll style={{ flex: 1, padding: 12 }}>
        <View style={{ flexDirection: 'column', gap: 10 }}>
          <Text style={{ fontSize: 11, color: p().mut }}>{banner()}</Text>
          <If when={Boolean(error())}>
            <View style={card(p().err, p().surf)}>
              <Text style={{ fontSize: 12, color: p().err }}>{error() ?? ''}</Text>
            </View>
          </If>

          <If when={!conn()}>
            <View style={card(p().bdr, p().surf)}>
              <Input
                value={urlDraft()}
                placeholder="http://127.0.0.1:7420"
                onChange={(e) => urlDraft.set(e.value)}
              />
              <Input
                value={tokDraft()}
                masked
                placeholder="Bearer token"
                onChange={(e) => tokDraft.set(e.value)}
              />
              <Button
                onPress={() =>
                  runAction(() => attach({ baseUrl: urlDraft().trim(), token: tokDraft().trim() }))
                }
                style={btnFill(p().acc)}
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
                  <View style={card(p().warn, p().surf)}>
                    <Text style={{ fontSize: 12, fontWeight: '600', color: p().fg }}>
                      L2 Plan: {plan().title} [{plan().status}]
                    </Text>
                    <If when={Boolean(simNote()[plan().id])}>
                      <Text style={{ fontSize: 11, color: p().mut }}>
                        {simNote()[plan().id] ?? ''}
                      </Text>
                    </If>
                    <If
                      when={
                        Boolean(plan().requireDualApproval) ||
                        plan().status === 'awaiting_second_approval'
                      }
                    >
                      <Input
                        value={approverDraft()[plan().id] ?? ''}
                        placeholder={
                          plan().status === 'awaiting_second_approval'
                            ? '2nd reviewer name (distinct)'
                            : 'Reviewer name (optional)'
                        }
                        onChange={(e) =>
                          approverDraft.update((m) => ({ ...m, [plan().id]: e.value }))
                        }
                      />
                    </If>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <Button
                        onPress={() =>
                          runAction(async () => {
                            const who = (approverDraft()[plan().id] ?? '').trim() || undefined
                            await rpc?.approvePlan(plan().id, who)
                            approverDraft.update((m) => ({ ...m, [plan().id]: '' }))
                            await sync()
                          })
                        }
                        style={btnFill(p().ok)}
                      >
                        <Text style={{ fontSize: 11, fontWeight: '600', color: '#06121d' }}>
                          {plan().status === 'awaiting_second_approval' ? '2nd Approve' : 'Approve'}
                        </Text>
                      </Button>
                      <Button
                        onPress={() =>
                          runAction(async () => {
                            const r = await rpc?.simulatePlan(plan().id)
                            if (r) {
                              simNote.update((m) => ({
                                ...m,
                                [plan().id]:
                                  `[${r.simulation.overallRisk.toUpperCase()}] ${r.simulation.warnings.join('; ') || 'Clean'}`,
                              }))
                            }
                          })
                        }
                        style={btnOut(p().bdr)}
                      >
                        <Text style={{ fontSize: 11, color: p().fg }}>Simulate</Text>
                      </Button>
                      <Button
                        onPress={() =>
                          runAction(async () => {
                            await rpc?.rejectPlan(plan().id)
                            await sync()
                          })
                        }
                        style={btnOut(p().err)}
                      >
                        <Text style={{ fontSize: 11, color: p().err }}>Reject</Text>
                      </Button>
                    </View>
                  </View>
                )}
              </Each>
              <Each of={pendingJobs()}>
                {(job) => (
                  <View style={card(p().warn, p().surf)}>
                    <Text style={{ fontSize: 12, fontWeight: '600', color: p().fg }}>
                      L3 ({job().kind}): {job().title}
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <If when={job().status === 'pending_approval' || job().status === 'dry_run'}>
                        <Button
                          onPress={() =>
                            runAction(async () => {
                              await rpc?.approveJob(job().id)
                              await sync()
                            })
                          }
                          style={btnFill(p().ok)}
                        >
                          <Text style={{ fontSize: 11, fontWeight: '600', color: '#06121d' }}>
                            Approve
                          </Text>
                        </Button>
                      </If>
                      <Button
                        onPress={() =>
                          runAction(async () => {
                            await rpc?.cancelJob(job().id)
                            await sync()
                          })
                        }
                        style={btnOut(p().err)}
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
            <View style={card(p().bdr, p().surf)}>
              <View
                style={{
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '700', color: p().fg }}>
                  Quick-Ask Storage Agent
                </Text>
                <If when={!running() && Boolean(sessionId())}>
                  <Button onPress={startNewThread} style={btnOut(p().bdr)}>
                    <Text style={{ fontSize: 11, color: p().fg }}>+ New Thread</Text>
                  </Button>
                </If>
              </View>
              <Input
                value={promptDraft()}
                placeholder="Ask about buckets, 403s, costs, Iceberg, or /learn…"
                onChange={(e) => promptDraft.set(e.value)}
                onSubmit={() => void ask()}
              />
              <View style={{ flexDirection: 'row', gap: 6 }}>
                <Button
                  disabled={running() || !promptDraft().trim()}
                  onPress={() => void ask()}
                  style={btnFill(p().acc)}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: '#06121d' }}>
                    {running() ? 'Running…' : 'Ask'}
                  </Text>
                </Button>
                <If when={running() && Boolean(sessionId())}>
                  <Button
                    onPress={() => {
                      const s = sessionId()
                      if (s) runAction(async () => rpc?.cancelTurn(s))
                    }}
                    style={btnOut(p().err)}
                  >
                    <Text style={{ fontSize: 12, color: p().err }}>Stop</Text>
                  </Button>
                </If>
                <If when={!running() && Boolean(sessionId())}>
                  <Button
                    onPress={() => {
                      const s = sessionId()
                      if (s) {
                        runAction(async () => {
                          const r = await rpc?.learnSession(s)
                          if (r) answer.set(`Living Skill "${r.skill.name}" -> ${r.skill.path}`)
                        })
                      }
                    }}
                    style={btnOut(p().bdr)}
                  >
                    <Text style={{ fontSize: 12, color: p().fg }}>/learn</Text>
                  </Button>
                </If>
              </View>
              <If when={Boolean(pendingAsk())}>
                <View style={card(p().acc, p().bg)}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: p().acc }}>
                    AGENT QUESTION
                  </Text>
                  <Text style={{ fontSize: 12, color: p().fg }}>
                    {pendingAsk()?.question ?? ''}
                  </Text>
                  <If when={(pendingAsk()?.options.length ?? 0) > 0}>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <Each of={pendingAsk()?.options ?? []}>
                        {(opt) => (
                          <Button onPress={() => void ask(opt())} style={btnFill(p().acc)}>
                            <Text style={{ fontSize: 11, fontWeight: '600', color: '#06121d' }}>
                              {opt()}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>
              <If when={traces().length > 0}>
                <View style={{ gap: 2 }}>
                  <Each of={traces()}>
                    {(line) => <Text style={{ fontSize: 11, color: p().mut }}>{line()}</Text>}
                  </Each>
                </View>
              </If>
              <If when={Boolean(answer())}>
                <View style={card(p().bdr, p().bg)}>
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
