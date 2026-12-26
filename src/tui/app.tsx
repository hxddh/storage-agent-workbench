/**
 * Flagship Claude-Code / OpenCode style Interactive Terminal UI powered by Ink 8 + React 19.
 *
 * Product-grade UX:
 * - Real cursor-aware multiline editor (Left/Right, Ctrl+A/E/W/U/K, Shift+Enter newline, paste)
 * - Persistent prompt history (Up/Down backed by ~/.sagent/history.txt)
 * - Live `/` slash-command autocomplete palette (Up/Down + Tab/Enter)
 * - In-TUI interactive `/connect` (AI model + live verify) & `/storage` (S3/R2/OSS/COS/MinIO SigV4)
 * - Ink <Static> native scrollback + rendered Markdown tables & code blocks
 * - Inline Permission Gate ([y] once / [s] session / [n] deny) + mid-turn steering + Ctrl+C cancel
 */
import { Box, render, Static, Text, useApp, useInput, usePaste } from 'ink'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type AgentEvent,
  compactSession,
  learnSkillFromSession,
  runAgentTurn,
} from '../agent/loop.js'
import {
  formatFriendlyError,
  hasConfiguredModel,
  parseModelSpec,
  resolveLanguageModel,
} from '../agent/model.js'
import { checkLatestVersionCached } from '../cli/manage.js'
import { APP_VERSION } from '../generated/assets.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
  type SafetyMode,
} from '../safety/policy.js'
import {
  appendMemory,
  appendPromptHistory,
  appendSessionMessage,
  createSession,
  listSessions,
  loadPromptHistory,
  loadSession,
  probeEnvironment,
  type SessionData,
  updateUserConfig,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'
import { formatAuditTerminal, runDemoStorageAudit, runStorageAudit } from '../storage/audit.js'
import { listSnapshots } from '../storage/mutate.js'
import {
  explainPresignedUrl,
  formatPresignedReport,
  isLikelyPresignedUrl,
} from '../storage/presigned.js'
import { type ConnectedMcp, connectMcpServers } from '../tools/mcp.js'
import { MarkdownText } from './markdown.js'
import { ConnectModelModal, ConnectStorageModal } from './modals.js'

interface FeedItem {
  id: string
  kind: 'user' | 'assistant' | 'system' | 'tool' | 'subagent'
  title?: string
  text: string
  ok?: boolean
}

interface PendingApproval {
  req: ApprovalRequest
  resolve: (decision: ApprovalDecision) => void
}

const SLASH_COMMANDS: ReadonlyArray<{ cmd: string; desc: string }> = [
  { cmd: '/audit', desc: 'Run 5-second zero-key security & cost audit across buckets' },
  { cmd: '/explain-url', desc: 'Offline Presigned URL X-Ray (expiry, STS token, headers)' },
  { cmd: '/storage', desc: 'Connect AWS S3, Cloudflare R2, Aliyun OSS, Tencent COS, or MinIO' },
  { cmd: '/connect', desc: 'Connect or switch AI provider & verify API key / Ollama' },
  { cmd: '/snapshots', desc: 'List pre-flight mutation snapshots (for 1-command rollback)' },
  { cmd: '/model', desc: 'Switch model ID (e.g. /model anthropic/claude-sonnet-4-5)' },
  { cmd: '/mode', desc: 'Switch safety mode: default | plan | auto-edit | yolo' },
  { cmd: '/new', desc: 'Start a fresh session' },
  { cmd: '/sessions', desc: 'List recent sessions' },
  { cmd: '/resume', desc: 'Resume a session by ID prefix' },
  { cmd: '/compact', desc: 'Summarize older messages to save context' },
  { cmd: '/learn', desc: 'Distill this session into a reusable Skill (~/.sagent/skills/)' },
  { cmd: '/remember', desc: 'Save a persistent note to ~/.sagent/MEMORY.md' },
  { cmd: '/env', desc: 'Inspect detected clouds, storage profiles & CLIs' },
  { cmd: '/skills', desc: 'List built-in and custom Object Storage Skills' },
  { cmd: '/help', desc: 'Show keyboard shortcuts & commands' },
  { cmd: '/exit', desc: 'Exit Storage Agent' },
]

function TuiApp(props: {
  cwd: string
  initialMode: SafetyMode
  initialModel?: string
  resumeId?: string
}) {
  const { exit } = useApp()
  const [env, setEnv] = useState(() => probeEnvironment(props.cwd))
  const [modal, setModal] = useState<'none' | 'connect' | 'storage'>('none')
  const [isFirstRun] = useState(() => !hasConfiguredModel(props.initialModel))
  const [updateAvailable, setUpdateAvailable] = useState<string | null>(null)

  const [session, setSession] = useState<SessionData>(() => {
    if (props.resumeId) {
      const match = listSessions(50).find(
        (s) => s.id === props.resumeId || s.id.startsWith(props.resumeId!),
      )
      if (match) {
        const loaded = loadSession(match.id)
        if (loaded) return loaded
      }
    }
    return createSession(props.cwd, 'New Session', props.initialModel)
  })
  const [mode, setMode] = useState<SafetyMode>(props.initialMode)
  const [modelSpec, setModelSpec] = useState<string>(() => {
    const parsed = parseModelSpec(props.initialModel)
    return parsed ? `${parsed.provider}/${parsed.modelId}` : 'Not configured'
  })

  // Completed items rendered via Ink <Static> for true native terminal scrollback
  const [feed, setFeed] = useState<FeedItem[]>([])
  const [input, setInput] = useState('')
  const [cursor, setCursor] = useState(0)
  const [history, setHistory] = useState<string[]>(() => loadPromptHistory(100))
  const [histIdx, setHistIdx] = useState<number>(-1)
  const [slashIdx, setSlashIdx] = useState(0)

  const [running, setRunning] = useState(false)
  const [streamText, setStreamText] = useState('')
  const [thinking, setThinking] = useState('')
  const [activeTools, setActiveTools] = useState<
    Array<{ id: string; name: string; preview: string; tail: string }>
  >([])
  const [tokens, setTokens] = useState({ in: 0, out: 0 })
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const steerRef = useRef<string[]>([])
  const draftRef = useRef('')
  const mcpRef = useRef<ConnectedMcp | null>(null)
  const modeRef = useRef<SafetyMode>(props.initialMode)
  modeRef.current = mode

  const pushFeed = useCallback((item: Omit<FeedItem, 'id'>) => {
    setFeed((f) => [
      ...f,
      { ...item, id: `it_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` },
    ])
  }, [])

  const pushSystem = useCallback(
    (text: string) => {
      pushFeed({ kind: 'system', text })
    },
    [pushFeed],
  )

  const promptApproval = useCallback(
    (req: ApprovalRequest) =>
      new Promise<ApprovalDecision>((resolve) => {
        setPendingApproval({ req, resolve })
      }),
    [],
  )

  const gateRef = useRef<PermissionGate>(
    new PermissionGate(props.initialMode, props.cwd, promptApproval),
  )
  useEffect(() => {
    gateRef.current = new PermissionGate(mode, props.cwd, promptApproval)
  }, [mode, props.cwd, promptApproval])

  // Connect external MCP servers ONCE per TUI lifecycle (closed cleanly on unmount)
  useEffect(() => {
    let disposed = false
    void connectMcpServers(props.cwd, () => gateRef.current)
      .then((conn) => {
        if (disposed) {
          void conn.close().catch(() => {})
        } else {
          mcpRef.current = conn
        }
      })
      .catch(() => {})
    return () => {
      disposed = true
      const conn = mcpRef.current
      mcpRef.current = null
      if (conn) void conn.close().catch(() => {})
    }
  }, [props.cwd])

  useEffect(() => {
    void checkLatestVersionCached().then((v) => {
      if (v) setUpdateAvailable(v)
    })
  }, [])

  const slashMatches = useMemo(() => {
    if (!input.startsWith('/') || input.includes(' ') || input.includes('\n')) return []
    const q = input.toLowerCase()
    return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q)).slice(0, 7)
  }, [input])

  const cloudBadges = useMemo(() => {
    const b: string[] = []
    for (const p of env.sagentProfiles) b.push(`${p.name}(${p.provider})`)
    if (env.awsProfiles.length || env.awsEnvActive) {
      b.push(`aws(${env.awsProfiles.length || 'env'})`)
    }
    if (env.gcpAdc) b.push('gcp')
    if (env.azureCli) b.push('azure')
    if (env.rcloneRemotes.length) b.push(`rclone(${env.rcloneRemotes.length})`)
    if (env.minioAliases.length) b.push(`mc(${env.minioAliases.length})`)
    if (env.tools.includes('duckdb')) b.push('duckdb')
    return b
  }, [env])

  const submitPrompt = useCallback(
    async (raw: string) => {
      const text = raw.trim()
      if (!text) return

      // Mid-turn steering!
      if (running) {
        steerRef.current.push(text)
        pushSystem(`[Steer queued] ${text}`)
        return
      }

      if (!text.startsWith('/')) {
        appendPromptHistory(text)
        setHistory((h) => [...h.slice(-99), text])
      }
      setHistIdx(-1)

      if (text === '/exit' || text === '/quit') {
        exit()
        return
      }
      if (text === '/connect' || text === '/setup' || text === '/login') {
        setModal('connect')
        return
      }
      if (text === '/storage') {
        setModal('storage')
        return
      }
      if (text === '/audit' || text.startsWith('/audit ')) {
        const arg = text.slice(6).trim()
        const isDemo = arg === '--demo' || arg === 'demo'
        setRunning(true)
        try {
          const report = isDemo
            ? runDemoStorageAudit()
            : await runStorageAudit({ bucket: arg || undefined })
          pushSystem(formatAuditTerminal(report))
          // Close the Audit -> AI Remediation loop: inject concise audit findings into session context
          const findingsText = report.buckets
            .flatMap((bk) =>
              bk.findings.map(
                (f) => `- [${f.severity.toUpperCase()}] s3://${bk.bucket} (${f.code}): ${f.title}`,
              ),
            )
            .slice(0, 40)
            .join('\n')
          const ctxMsg = {
            role: 'user' as const,
            content: `[Zero-Key Audit Completed: profile=${report.profile}, buckets=${report.bucketsScanned}, critical=${report.summary.critical}, high=${report.summary.high}, waste=$${report.summary.estimatedMonthlyWasteUsd}/mo]\n${findingsText || 'No issues found.'}`,
          }
          session.messages.push(ctxMsg)
          appendSessionMessage(session.meta.id, ctxMsg)
        } catch (err) {
          const msg = formatFriendlyError(err)
          if (/No storage profile or AWS credentials found/i.test(msg)) {
            pushSystem(
              'No storage credentials found — opening /storage wizard (or run "/audit --demo" to preview offline).',
            )
            setModal('storage')
          } else {
            pushSystem(`Audit error: ${msg}`)
          }
        } finally {
          setRunning(false)
        }
        return
      }
      if (text.startsWith('/explain-url ')) {
        const rawUrl = text.slice(13).trim()
        try {
          pushSystem(formatPresignedReport(explainPresignedUrl(rawUrl)))
        } catch (err) {
          pushSystem(`URL parse error: ${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }
      if (text === '/snapshots') {
        const snaps = listSnapshots(12)
        pushSystem(
          snaps.length
            ? snaps
                .map(
                  (s) =>
                    `  ${s.id}  s3://${s.bucket} (${s.kind})  ${s.applied ? 'applied' : 'proposed'}${s.rolledBackAt ? ' [rolled back]' : ''}  -> sagent rollback ${s.id}`,
                )
                .join('\n')
            : 'No bucket mutation snapshots saved yet.',
        )
        return
      }
      if (text === '/help') {
        pushSystem(
          [
            'Commands:',
            ...SLASH_COMMANDS.map((c) => `  ${c.cmd.padEnd(14)} ${c.desc}`),
            '',
            'Tips:',
            '  /audit --demo   Preview full scorecard offline (zero credentials)',
            '  Paste any S3/R2/OSS/COS/GCS presigned URL directly -> instant offline X-Ray',
            '',
            'Editor shortcuts:',
            '  ←/→ · Ctrl+A/E  Move cursor      Ctrl+W / Ctrl+U  Delete word / line',
            '  ↑/↓             Prompt history   Ctrl+J or \\      Insert newline',
            '  Ctrl+C / Esc    Cancel active turn',
          ].join('\n'),
        )
        return
      }
      if (text === '/new') {
        const fresh = createSession(
          props.cwd,
          'New Session',
          modelSpec === 'Not configured' ? undefined : modelSpec,
        )
        setSession(fresh)
        setTokens({ in: 0, out: 0 })
        pushSystem(`Started fresh session ${fresh.meta.id}`)
        return
      }
      if (text === '/sessions') {
        const list = listSessions(12)
        pushSystem(
          list.length
            ? list
                .map((s) => `  ${s.id}  ${s.updatedAt.slice(0, 16).replace('T', ' ')}  ${s.title}`)
                .join('\n')
            : 'No saved sessions yet.',
        )
        return
      }
      if (text.startsWith('/resume ')) {
        const prefix = text.slice(8).trim()
        const match = listSessions(50).find((s) => s.id === prefix || s.id.startsWith(prefix))
        if (!match) {
          pushSystem(`No session matching "${prefix}". Run /sessions to list IDs.`)
          return
        }
        const loaded = loadSession(match.id)
        if (!loaded) {
          pushSystem(`Failed to load session ${match.id}.`)
          return
        }
        setSession(loaded)
        pushSystem(
          `Resumed session ${loaded.meta.id} (${loaded.messages.length} msgs): ${loaded.meta.title}`,
        )
        return
      }
      if (text.startsWith('/mode ')) {
        const next = text.slice(6).trim() as SafetyMode
        if (!['default', 'plan', 'auto-edit', 'yolo'].includes(next)) {
          pushSystem('Invalid mode. Use: /mode default | plan | auto-edit | yolo')
          return
        }
        setMode(next)
        pushSystem(`Safety mode -> ${next}`)
        return
      }
      if (text === '/model') {
        setModal('connect')
        return
      }
      if (text.startsWith('/model ')) {
        const spec = text.slice(7).trim()
        try {
          const resolved = resolveLanguageModel(spec)
          setModelSpec(resolved.spec)
          session.meta.model = resolved.spec
          updateUserConfig({ provider: resolved.provider, model: resolved.spec })
          pushSystem(`Model -> ${resolved.spec}`)
        } catch (err) {
          pushSystem(`Model error: ${formatFriendlyError(err)}`)
        }
        return
      }
      if (text.startsWith('/remember ')) {
        const note = text.slice(10).trim()
        const file = appendMemory(note)
        pushSystem(`Remembered in ${file}`)
        return
      }
      if (text === '/env') {
        const freshEnv = probeEnvironment(props.cwd)
        setEnv(freshEnv)
        pushSystem(JSON.stringify(freshEnv, null, 2))
        return
      }
      if (text === '/skills') {
        const skills = listSkillSummaries(props.cwd)
        pushSystem(
          skills.map((s) => `  • ${s.name} [${s.source}]: ${s.description}`).join('\n') ||
            'No skills found.',
        )
        return
      }
      if (text === '/compact') {
        setRunning(true)
        try {
          const res = await compactSession(
            session,
            modelSpec === 'Not configured' ? undefined : modelSpec,
          )
          pushSystem(
            res.after < res.before
              ? `Compacted session: ${res.before} -> ${res.after} messages.`
              : `Session is already compact (${res.before} messages).`,
          )
        } catch (err) {
          pushSystem(`Compact error: ${formatFriendlyError(err)}`)
        } finally {
          setRunning(false)
        }
        return
      }
      if (text === '/learn' || text.startsWith('/learn ')) {
        const name = text.slice(6).trim() || undefined
        setRunning(true)
        try {
          const learned = await learnSkillFromSession(
            session,
            name,
            modelSpec === 'Not configured' ? undefined : modelSpec,
          )
          pushSystem(
            `${learned.evolved ? 'Updated' : 'Created'} Skill "${learned.name}" -> ${learned.path}`,
          )
        } catch (err) {
          pushSystem(`Learn error: ${formatFriendlyError(err)}`)
        } finally {
          setRunning(false)
        }
        return
      }

      // Zero-friction auto-X-Ray: pasting any Presigned URL works offline with ZERO AI API key!
      if (isLikelyPresignedUrl(text)) {
        pushFeed({ kind: 'user', text })
        pushSystem(formatPresignedReport(explainPresignedUrl(text)))
        return
      }

      if (!hasConfiguredModel(modelSpec === 'Not configured' ? undefined : modelSpec)) {
        pushSystem(
          'No AI model configured yet — opening /connect wizard (tip: /audit --demo & pasting presigned URLs work offline without an API key!).',
        )
        setModal('connect')
        return
      }

      // Normal Agent Turn (reuses persistent MCP servers with dynamic PermissionGate!)
      pushFeed({ kind: 'user', text })
      setRunning(true)
      setStreamText('')
      setThinking('')
      setActiveTools([])
      steerRef.current = []

      const ac = new AbortController()
      abortRef.current = ac

      try {
        const res = await runAgentTurn({
          session,
          prompt: text,
          cwd: props.cwd,
          mode,
          modelSpec: modelSpec === 'Not configured' ? undefined : modelSpec,
          prompter: promptApproval,
          signal: ac.signal,
          steerQueue: steerRef.current,
          extraTools: mcpRef.current?.tools,
          onEvent: (ev: AgentEvent) => {
            if (ev.type === 'thinking') {
              setThinking((t) => (t + ev.delta).slice(-600))
            } else if (ev.type === 'text') {
              setStreamText((t) => t + ev.delta)
            } else if (ev.type === 'tool_start') {
              const preview =
                typeof ev.input === 'object' && ev.input && 'command' in ev.input
                  ? String((ev.input as { command: unknown }).command)
                  : JSON.stringify(ev.input).slice(0, 100)
              setActiveTools((cur) => [...cur, { id: ev.callId, name: ev.name, preview, tail: '' }])
            } else if (ev.type === 'tool_output') {
              setActiveTools((cur) =>
                cur.map((t) =>
                  t.id === ev.callId
                    ? { ...t, tail: (t.tail + ev.chunk).replace(/\s+/g, ' ').slice(-120) }
                    : t,
                ),
              )
            } else if (ev.type === 'tool_end') {
              setActiveTools((cur) => cur.filter((t) => t.id !== ev.callId))
              pushFeed({
                kind: 'tool',
                title: ev.name,
                text: ev.summary,
                ok: ev.ok,
              })
            } else if (ev.type === 'subagent_start') {
              pushFeed({
                kind: 'subagent',
                title: ev.role,
                text: `started — ${ev.prompt.slice(0, 100)}`,
              })
            } else if (ev.type === 'subagent_end') {
              pushFeed({
                kind: 'subagent',
                title: ev.role,
                text: ev.summary,
              })
            } else if (ev.type === 'usage') {
              setTokens((tk) => ({
                in: tk.in + ev.inputTokens,
                out: tk.out + ev.outputTokens,
              }))
            }
          },
        })

        if (res.answer) {
          pushFeed({ kind: 'assistant', text: res.answer })
        }
      } catch (err) {
        pushSystem(`Error: ${formatFriendlyError(err)}`)
      } finally {
        abortRef.current = null
        setRunning(false)
        setStreamText('')
        setThinking('')
        setActiveTools([])
      }
    },
    [running, exit, props.cwd, modelSpec, session, mode, promptApproval, pushSystem, pushFeed],
  )

  usePaste((pasted) => {
    if (modal !== 'none' || pendingApproval) return
    const clean = pasted.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const chars = Array.from(input)
    const add = Array.from(clean)
    const next = [...chars.slice(0, cursor), ...add, ...chars.slice(cursor)].join('')
    setInput(next)
    setCursor((c) => c + add.length)
  })

  useInput((ch, key) => {
    if (modal !== 'none') return

    // Permission Gate hotkeys take absolute priority
    if (pendingApproval) {
      if (ch === 'y' || ch === 'Y' || key.return) {
        const fn = pendingApproval.resolve
        setPendingApproval(null)
        fn('allow-once')
      } else if ((ch === 's' || ch === 'S') && pendingApproval.req.risk !== 'destructive') {
        const fn = pendingApproval.resolve
        setPendingApproval(null)
        fn('allow-session')
      } else if (ch === 'n' || ch === 'N' || key.escape || (key.ctrl && ch === 'c')) {
        const fn = pendingApproval.resolve
        setPendingApproval(null)
        fn('deny')
      }
      return
    }

    if (key.ctrl && ch === 'c') {
      if (running && abortRef.current) {
        abortRef.current.abort('ctrl-c')
        pushSystem('[Cancelling active turn...]')
      } else if (input) {
        setInput('')
        setCursor(0)
      } else {
        exit()
      }
      return
    }
    if (key.escape) {
      if (running && abortRef.current) {
        abortRef.current.abort('esc')
        pushSystem('[Cancelling active turn...]')
      } else if (input.startsWith('/')) {
        setInput('')
        setCursor(0)
      }
      return
    }

    // Slash command palette navigation
    if (slashMatches.length > 0) {
      if (key.upArrow) {
        setSlashIdx((i) => (i > 0 ? i - 1 : slashMatches.length - 1))
        return
      }
      if (key.downArrow) {
        setSlashIdx((i) => (i + 1) % slashMatches.length)
        return
      }
      if (key.tab) {
        const picked = slashMatches[Math.min(slashIdx, slashMatches.length - 1)]!.cmd
        const next = ['/mode', '/model', '/resume', '/remember', '/learn', '/explain-url'].includes(
          picked,
        )
          ? `${picked} `
          : picked
        setInput(next)
        setCursor(Array.from(next).length)
        setSlashIdx(0)
        return
      }
      if (key.return) {
        const picked = slashMatches[Math.min(slashIdx, slashMatches.length - 1)]!.cmd
        setInput('')
        setCursor(0)
        setSlashIdx(0)
        if (['/mode', '/resume', '/remember', '/explain-url'].includes(picked)) {
          const prefill = `${picked} `
          setInput(prefill)
          setCursor(Array.from(prefill).length)
        } else {
          void submitPrompt(picked)
        }
        return
      }
    }

    const chars = Array.from(input)

    // Universal multiline newline: Ctrl+J, Alt+Enter, Shift+Enter, or trailing `\` + Enter
    if ((key.ctrl && ch === 'j') || (key.return && (key.meta || key.shift))) {
      const next = [...chars.slice(0, cursor), '\n', ...chars.slice(cursor)].join('')
      setInput(next)
      setCursor((c) => c + 1)
      return
    }
    if (key.return) {
      if (cursor > 0 && chars[cursor - 1] === '\\') {
        const next = [...chars.slice(0, cursor - 1), '\n', ...chars.slice(cursor)].join('')
        setInput(next)
        return
      }
      const current = input
      setInput('')
      setCursor(0)
      setSlashIdx(0)
      void submitPrompt(current)
      return
    }

    // Prompt history via Up / Down when single-line
    if (key.upArrow && !input.includes('\n') && history.length > 0) {
      const nextIdx = histIdx < 0 ? history.length - 1 : Math.max(0, histIdx - 1)
      if (histIdx < 0) draftRef.current = input
      setHistIdx(nextIdx)
      const val = history[nextIdx] || ''
      setInput(val)
      setCursor(Array.from(val).length)
      return
    }
    if (key.downArrow && !input.includes('\n') && histIdx >= 0) {
      const nextIdx = histIdx + 1
      if (nextIdx >= history.length) {
        setHistIdx(-1)
        setInput(draftRef.current)
        setCursor(Array.from(draftRef.current).length)
      } else {
        setHistIdx(nextIdx)
        const val = history[nextIdx] || ''
        setInput(val)
        setCursor(Array.from(val).length)
      }
      return
    }

    // Grapheme-safe cursor movement & readline editing (CJK & Emoji safe!)
    if (key.leftArrow) {
      setCursor((c) => Math.max(0, c - 1))
      return
    }
    if (key.rightArrow) {
      setCursor((c) => Math.min(chars.length, c + 1))
      return
    }
    if (key.ctrl && ch === 'a') {
      setCursor(0)
      return
    }
    if (key.ctrl && ch === 'e') {
      setCursor(chars.length)
      return
    }
    if (key.ctrl && ch === 'u') {
      setInput(chars.slice(cursor).join(''))
      setCursor(0)
      return
    }
    if (key.ctrl && ch === 'k') {
      setInput(chars.slice(0, cursor).join(''))
      return
    }
    if (key.ctrl && ch === 'w') {
      const before = chars.slice(0, cursor).join('').replace(/\s+$/, '')
      const cutStr = before.slice(0, before.lastIndexOf(' ') + 1)
      const cutLen = Array.from(cutStr).length
      setInput(cutStr + chars.slice(cursor).join(''))
      setCursor(cutLen)
      return
    }
    if (key.backspace || key.delete) {
      if (cursor > 0) {
        setInput([...chars.slice(0, cursor - 1), ...chars.slice(cursor)].join(''))
        setCursor((c) => c - 1)
      }
      return
    }
    if (!key.ctrl && !key.meta && ch) {
      const add = Array.from(ch)
      setInput([...chars.slice(0, cursor), ...add, ...chars.slice(cursor)].join(''))
      setCursor((c) => c + add.length)
      setSlashIdx(0)
    }
  })

  const inputChars = Array.from(input)
  const beforeCursor = inputChars.slice(0, cursor).join('')
  const atCursor = inputChars[cursor] ?? ' '
  const afterCursor = inputChars.slice(cursor + 1).join('')

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* Completed turns rendered in native terminal scrollback via <Static> */}
      <Static items={feed}>
        {(item) => {
          if (item.kind === 'user') {
            return (
              <Box key={item.id} marginBottom={1}>
                <Text bold color="green">
                  ❯{' '}
                </Text>
                <Text bold>{item.text}</Text>
              </Box>
            )
          }
          if (item.kind === 'tool') {
            return (
              <Box key={item.id} paddingLeft={2}>
                <Text color={item.ok ? 'green' : 'red'}>{item.ok ? '✓' : '✗'} </Text>
                <Text bold color="yellow">
                  {item.title}
                </Text>
                <Text color="gray"> — {item.text}</Text>
              </Box>
            )
          }
          if (item.kind === 'subagent') {
            return (
              <Box key={item.id} paddingLeft={2}>
                <Text color="magenta">⇢ subagent:{item.title} </Text>
                <Text color="gray">{item.text}</Text>
              </Box>
            )
          }
          if (item.kind === 'system') {
            return (
              <Box key={item.id} marginBottom={1}>
                <Text color="gray">{item.text}</Text>
              </Box>
            )
          }
          return (
            <Box key={item.id} flexDirection="column" marginBottom={1}>
              <MarkdownText text={item.text} />
            </Box>
          )
        }}
      </Static>

      {/* Header status bar (single-line safe on 80-col terminals) */}
      <Box
        borderStyle="round"
        borderColor="cyan"
        paddingX={1}
        justifyContent="space-between"
        marginBottom={1}
      >
        <Text bold color="cyan" wrap="truncate-end">
          Storage Agent v{APP_VERSION}
        </Text>
        <Text color="gray" wrap="truncate-end">
          {modelSpec} · {mode}
          {tokens.in + tokens.out > 0 ? ` · ${tokens.in + tokens.out} tok` : ''}
        </Text>
      </Box>

      {/* Empty-state welcome hints */}
      {feed.length === 0 && modal === 'none' && !running ? (
        <Box flexDirection="column" marginBottom={1} paddingX={1}>
          <Text color="gray">
            {cloudBadges.length > 0
              ? `Connected: ${cloudBadges.join(', ')} · Run /audit for a 5s check or ask any storage question.`
              : `Run /audit (5s check), /explain-url <url>, /storage (S3/R2/OSS/COS/MinIO), or /connect (AI).`}
          </Text>
          <Text color="gray" dimColor>
            / commands · ↑/↓ history · ←/→ edit · Ctrl+J newline · Ctrl+C exit
          </Text>
        </Box>
      ) : null}

      {/* Live streaming turn area */}
      {thinking ? (
        <Box paddingLeft={1}>
          <Text dimColor italic>
            thinking: {thinking.replace(/\s+/g, ' ').slice(-180)}
          </Text>
        </Box>
      ) : null}

      {activeTools.map((t) => (
        <Box key={t.id} flexDirection="column" paddingLeft={2}>
          <Text color="cyan">
            ▸ {t.name}: <Text color="white">{t.preview.slice(0, 100)}</Text>
          </Text>
          {t.tail ? <Text dimColor> {t.tail}</Text> : null}
        </Box>
      ))}

      {streamText ? (
        <Box marginY={1} flexDirection="column">
          <MarkdownText text={streamText} />
        </Box>
      ) : null}

      {/* In-TUI interactive modals */}
      {modal === 'connect' ? (
        <ConnectModelModal
          isFirstRun={isFirstRun}
          onDone={(spec) => {
            setModelSpec(spec)
            setModal('none')
            pushSystem(`✓ Connected AI model: ${spec}`)
          }}
          onCancel={() => setModal('none')}
        />
      ) : modal === 'storage' ? (
        <ConnectStorageModal
          onDone={(name, summary) => {
            setEnv(probeEnvironment(props.cwd))
            setModal('none')
            pushSystem(
              `✓ Connected storage profile "${name}" (${summary}) — ready via built-in sagent s3!`,
            )
          }}
          onCancel={() => setModal('none')}
        />
      ) : pendingApproval ? (
        <Box
          flexDirection="column"
          borderStyle="double"
          borderColor={pendingApproval.req.risk === 'destructive' ? 'red' : 'yellow'}
          paddingX={1}
          marginY={1}
        >
          <Text bold color={pendingApproval.req.risk === 'destructive' ? 'red' : 'yellow'}>
            PERMISSION REQUIRED [{pendingApproval.req.risk.toUpperCase()} ·{' '}
            {pendingApproval.req.category}]
          </Text>
          <Text>{pendingApproval.req.reason}</Text>
          <Text color="cyan">{pendingApproval.req.preview}</Text>
          <Text bold>
            [y/Enter] Allow once
            {pendingApproval.req.risk !== 'destructive'
              ? '  ·  [s] Allow category this session'
              : ''}
            {'  ·  [n/Esc] Deny'}
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column">
          {/* Slash autocomplete menu */}
          {slashMatches.length > 0 ? (
            <Box
              flexDirection="column"
              borderStyle="round"
              borderColor="gray"
              paddingX={1}
              marginBottom={0}
            >
              {slashMatches.map((c, i) => (
                <Text
                  key={c.cmd}
                  color={i === Math.min(slashIdx, slashMatches.length - 1) ? 'cyan' : 'gray'}
                  bold={i === Math.min(slashIdx, slashMatches.length - 1)}
                >
                  {i === Math.min(slashIdx, slashMatches.length - 1) ? '❯ ' : '  '}
                  {c.cmd.padEnd(11)} {c.desc}
                </Text>
              ))}
            </Box>
          ) : null}

          <Box borderStyle="single" borderColor={running ? 'yellow' : 'gray'} paddingX={1}>
            <Text color={running ? 'yellow' : 'cyan'} bold>
              {running ? 'steer❯ ' : 'sagent❯ '}
            </Text>
            <Text>
              {beforeCursor}
              <Text inverse>{atCursor}</Text>
              {afterCursor}
            </Text>
          </Box>
        </Box>
      )}

      {updateAvailable ? (
        <Text color="yellow" dimColor>
          ↑ Storage Agent v{updateAvailable} available — run "sagent update"
        </Text>
      ) : null}
    </Box>
  )
}

export async function startInkTui(opts: {
  cwd: string
  mode: SafetyMode
  model?: string
  resumeId?: string
}): Promise<void> {
  const { waitUntilExit } = render(
    <TuiApp
      cwd={opts.cwd}
      initialMode={opts.mode}
      initialModel={opts.model}
      resumeId={opts.resumeId}
    />,
  )
  await waitUntilExit()
}
