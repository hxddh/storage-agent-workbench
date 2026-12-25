/**
 * Modern Claude-Code / OpenCode style Rich Terminal UI powered by Ink 8 + React 19.
 *
 * Features:
 * - Streaming text + dimmed extended-thinking preview + live tool cards
 * - Interactive Permission Gate card ([y] allow once / [s] allow session / [n] deny)
 * - Mid-turn steering input + Ctrl+C / Esc clean abort
 * - Slash commands: /help /new /sessions /resume /compact /learn /remember /mode /model /env /skills /exit
 */
import { Box, render, Text, useApp, useInput, usePaste } from 'ink'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  type AgentEvent,
  compactSession,
  learnSkillFromSession,
  runAgentTurn,
} from '../agent/loop.js'
import { parseModelSpec, resolveLanguageModel } from '../agent/model.js'
import type { ApprovalDecision, ApprovalRequest, SafetyMode } from '../safety/policy.js'
import {
  appendMemory,
  createSession,
  listSessions,
  loadSession,
  probeEnvironment,
  type SessionData,
  writeUserConfig,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'
import { connectMcpServers } from '../tools/mcp.js'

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

function TuiApp(props: {
  cwd: string
  initialMode: SafetyMode
  initialModel?: string
  resumeId?: string
}) {
  const { exit } = useApp()
  const env = useRef(probeEnvironment(props.cwd)).current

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
    return parsed ? `${parsed.provider}/${parsed.modelId}` : '(no API key set)'
  })
  const [feed, setFeed] = useState<FeedItem[]>([])
  const [input, setInput] = useState('')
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

  const pushSystem = useCallback((text: string) => {
    setFeed((f) => [
      ...f.slice(-60),
      { id: `sys_${Date.now()}_${Math.random()}`, kind: 'system', text },
    ])
  }, [])

  useEffect(() => {
    const badges = [
      ...(env.awsProfiles.length || env.awsEnvActive
        ? [`aws(${env.awsProfiles.length || 'env'})`]
        : []),
      ...(env.gcpAdc ? ['gcp'] : []),
      ...(env.azureCli ? ['azure'] : []),
      ...(env.rcloneRemotes.length ? [`rclone(${env.rcloneRemotes.length})`] : []),
      ...(env.minioAliases.length ? [`mc(${env.minioAliases.length})`] : []),
      ...(env.tools.includes('duckdb') ? ['duckdb'] : []),
    ]
    pushSystem(
      `Ready in ${props.cwd} · clouds/tools: ${badges.length ? badges.join(', ') : env.tools.join(', ') || 'shell'} · Type /help for commands.`,
    )
  }, [env, props.cwd, pushSystem])

  const promptApproval = useCallback(
    (req: ApprovalRequest) =>
      new Promise<ApprovalDecision>((resolve) => {
        setPendingApproval({ req, resolve })
      }),
    [],
  )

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

      if (text === '/exit' || text === '/quit') {
        exit()
        return
      }
      if (text === '/help') {
        pushSystem(
          [
            'Commands:',
            '  /new                  Start a fresh session',
            '  /sessions             List recent JSONL sessions',
            '  /resume <id-prefix>   Resume a saved session',
            '  /compact              Summarize older messages to save context',
            '  /learn [name]         Distill this session into a reusable Skill (~/.sagent/skills/)',
            '  /remember <note>      Save a persistent note to ~/.sagent/MEMORY.md',
            '  /mode <default|plan|auto-edit|yolo>  Switch safety mode',
            '  /model <provider/id>  Switch model (e.g. anthropic/claude-sonnet-4-5, openai/gpt-4.1)',
            '  /env                  Show detected CLIs & cloud profiles',
            '  /skills               List available Object Storage skills',
            '  Ctrl+C / Esc          Cancel active turn',
          ].join('\n'),
        )
        return
      }
      if (text === '/new') {
        const fresh = createSession(
          props.cwd,
          'New Session',
          modelSpec.startsWith('(') ? undefined : modelSpec,
        )
        setSession(fresh)
        setFeed([])
        pushSystem(`Started new session ${fresh.meta.id}`)
        return
      }
      if (text === '/sessions') {
        const list = listSessions(12)
        pushSystem(
          list.length
            ? list.map((s) => `${s.id}  [${s.updatedAt.slice(0, 16)}]  ${s.title}`).join('\n')
            : 'No saved sessions yet.',
        )
        return
      }
      if (text.startsWith('/resume ')) {
        const needle = text.slice(8).trim()
        const match = listSessions(50).find((s) => s.id === needle || s.id.startsWith(needle))
        const loaded = match ? loadSession(match.id) : null
        if (!loaded) {
          pushSystem(`Session "${needle}" not found.`)
          return
        }
        setSession(loaded)
        pushSystem(
          `Resumed ${loaded.meta.id} (${loaded.messages.length} messages): ${loaded.meta.title}`,
        )
        return
      }
      if (text === '/env') {
        pushSystem(JSON.stringify(probeEnvironment(props.cwd), null, 2))
        return
      }
      if (text === '/skills') {
        const sk = listSkillSummaries(props.cwd)
        pushSystem(sk.map((s) => `• ${s.name} (${s.source}): ${s.description}`).join('\n'))
        return
      }
      if (text.startsWith('/remember ')) {
        const file = appendMemory(text.slice(10))
        pushSystem(`Saved to ${file}`)
        return
      }
      if (text.startsWith('/mode ')) {
        const next = text.slice(6).trim() as SafetyMode
        if (['default', 'plan', 'auto-edit', 'yolo'].includes(next)) {
          setMode(next)
          pushSystem(`Safety mode -> ${next}`)
        } else {
          pushSystem('Usage: /mode default | plan | auto-edit | yolo')
        }
        return
      }
      if (text.startsWith('/model ')) {
        const spec = text.slice(7).trim()
        try {
          const resolved = resolveLanguageModel(spec)
          setModelSpec(resolved.spec)
          session.meta.model = resolved.spec
          writeUserConfig({ model: resolved.spec })
          pushSystem(`Model -> ${resolved.spec}`)
        } catch (err) {
          pushSystem(`Model error: ${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }
      if (text === '/compact') {
        setRunning(true)
        try {
          const r = await compactSession(session, modelSpec.startsWith('(') ? undefined : modelSpec)
          pushSystem(`Compacted session: ${r.before} -> ${r.after} messages.`)
        } catch (err) {
          pushSystem(`Compact error: ${err instanceof Error ? err.message : String(err)}`)
        } finally {
          setRunning(false)
        }
        return
      }
      if (text === '/learn' || text.startsWith('/learn ')) {
        setRunning(true)
        try {
          const customName = text.slice(6).trim() || undefined
          const r = await learnSkillFromSession(
            session,
            customName,
            modelSpec.startsWith('(') ? undefined : modelSpec,
          )
          pushSystem(`${r.evolved ? 'Evolved' : 'Created'} Skill "${r.name}" -> ${r.path}`)
        } catch (err) {
          pushSystem(`Learn error: ${err instanceof Error ? err.message : String(err)}`)
        } finally {
          setRunning(false)
        }
        return
      }

      // Normal Agent Turn
      setFeed((f) => [...f.slice(-60), { id: `u_${Date.now()}`, kind: 'user', text }])
      setRunning(true)
      setStreamText('')
      setThinking('')
      setActiveTools([])
      steerRef.current = []

      const ac = new AbortController()
      abortRef.current = ac

      let mcpClose: (() => Promise<void>) | null = null
      try {
        const resolved = resolveLanguageModel(modelSpec.startsWith('(') ? undefined : modelSpec)
        setModelSpec(resolved.spec)
        const { PermissionGate } = await import('../safety/policy.js')
        const mcp = await connectMcpServers(
          props.cwd,
          new PermissionGate(mode, props.cwd, promptApproval),
        )
        mcpClose = mcp.close

        let finalAnswer = ''
        const res = await runAgentTurn({
          session,
          prompt: text,
          cwd: props.cwd,
          mode,
          model: resolved,
          prompter: promptApproval,
          signal: ac.signal,
          extraTools: mcp.tools,
          steerQueue: steerRef.current,
          onEvent: (ev: AgentEvent) => {
            if (ev.type === 'thinking') {
              setThinking((t) => (t + ev.delta).slice(-400))
            } else if (ev.type === 'text') {
              finalAnswer += ev.delta
              setStreamText(finalAnswer)
            } else if (ev.type === 'tool_start') {
              const preview =
                typeof ev.input === 'object' && ev.input && 'command' in ev.input
                  ? String((ev.input as { command: unknown }).command)
                  : JSON.stringify(ev.input ?? '').slice(0, 90)
              setActiveTools((cur) => [...cur, { id: ev.callId, name: ev.name, preview, tail: '' }])
            } else if (ev.type === 'tool_output') {
              setActiveTools((cur) =>
                cur.map((t) =>
                  t.id === ev.callId
                    ? {
                        ...t,
                        tail: (t.tail + ev.chunk).split('\n').slice(-3).join('\n').slice(-220),
                      }
                    : t,
                ),
              )
            } else if (ev.type === 'tool_end') {
              setActiveTools((cur) => cur.filter((t) => t.id !== ev.callId))
              setFeed((f) => [
                ...f.slice(-60),
                {
                  id: `t_${ev.callId}`,
                  kind: 'tool',
                  title: ev.name,
                  text: ev.summary,
                  ok: ev.ok,
                },
              ])
            } else if (ev.type === 'subagent_start') {
              setFeed((f) => [
                ...f.slice(-60),
                { id: `sub_${Date.now()}`, kind: 'subagent', title: ev.role, text: ev.prompt },
              ])
            } else if (ev.type === 'usage') {
              setTokens((prev) => ({
                in: prev.in + ev.inputTokens,
                out: prev.out + ev.outputTokens,
              }))
            } else if (ev.type === 'error') {
              pushSystem(`Error: ${ev.message}`)
            }
          },
        })

        const ans = res.answer || finalAnswer
        if (ans.trim()) {
          setFeed((f) => [...f.slice(-60), { id: `a_${Date.now()}`, kind: 'assistant', text: ans }])
        }
      } catch (err) {
        pushSystem(`Error: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        if (mcpClose) await mcpClose().catch(() => {})
        abortRef.current = null
        setStreamText('')
        setThinking('')
        setActiveTools([])
        setRunning(false)
      }
    },
    [running, exit, pushSystem, props.cwd, modelSpec, session, mode, promptApproval],
  )

  usePaste((pasted: string) => {
    if (pendingApproval) return
    setInput((cur) => cur + pasted.replace(/\r?\n/g, ' '))
  })

  useInput((ch, key) => {
    // Handle active Permission Gate hotkeys first
    if (pendingApproval) {
      const lower = ch.toLowerCase()
      if (lower === 'y' || key.return) {
        const cur = pendingApproval
        setPendingApproval(null)
        cur.resolve('allow-once')
      } else if (lower === 's' && pendingApproval.req.risk !== 'destructive') {
        const cur = pendingApproval
        setPendingApproval(null)
        cur.resolve('allow-session')
      } else if (lower === 'n' || key.escape || (key.ctrl && lower === 'c')) {
        const cur = pendingApproval
        setPendingApproval(null)
        cur.resolve('deny')
      }
      return
    }

    if (key.ctrl && ch === 'c') {
      if (running && abortRef.current) {
        abortRef.current.abort('ctrl-c')
        pushSystem('[Cancelling active turn...]')
      } else {
        exit()
      }
      return
    }
    if (key.escape && running && abortRef.current) {
      abortRef.current.abort('esc')
      pushSystem('[Cancelling active turn...]')
      return
    }
    if (key.return) {
      const current = input
      setInput('')
      void submitPrompt(current)
      return
    }
    if (key.backspace || key.delete) {
      setInput((cur) => cur.slice(0, -1))
      return
    }
    if (!key.ctrl && !key.meta && ch) {
      setInput((cur) => cur + ch)
    }
  })

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box
        borderStyle="round"
        borderColor="cyan"
        paddingX={1}
        justifyContent="space-between"
        marginBottom={1}
      >
        <Text bold color="cyan">
          Storage Agent v53
        </Text>
        <Text color="gray">
          {modelSpec} · mode:{mode} · {session.meta.id.slice(0, 10)} · {tokens.in + tokens.out} tok
        </Text>
      </Box>

      <Box flexDirection="column" gap={1}>
        {feed.slice(-24).map((item) => {
          if (item.kind === 'user') {
            return (
              <Box key={item.id}>
                <Text bold color="green">
                  ❯{' '}
                </Text>
                <Text>{item.text}</Text>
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
              <Box key={item.id}>
                <Text color="gray">{item.text}</Text>
              </Box>
            )
          }
          return (
            <Box key={item.id} flexDirection="column">
              <Text>{item.text}</Text>
            </Box>
          )
        })}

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
          <Box marginTop={1}>
            <Text>{streamText}</Text>
          </Box>
        ) : null}
      </Box>

      {pendingApproval ? (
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
        <Box
          borderStyle="single"
          borderColor={running ? 'yellow' : 'gray'}
          paddingX={1}
          marginTop={1}
        >
          <Text color={running ? 'yellow' : 'cyan'} bold>
            {running ? 'steer❯ ' : 'sagent❯ '}
          </Text>
          <Text>{input}</Text>
          <Text color="gray">▋</Text>
        </Box>
      )}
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
