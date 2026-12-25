#!/usr/bin/env node
/**
 * `sagent` v53 — Frontier Code-as-Action Object Storage Agent.
 *
 * Verbs:
 *   sagent                         Modern Ink Rich Terminal UI
 *   sagent "<question>"            One-shot streaming investigation (CI/pipe friendly)
 *   sagent web [--port 7420]       Ultra-thin single-page Web Chat UI (loopback + Bearer)
 *   sagent mcp                     Read-only stdio MCP server for Claude Code / Cursor / Codex
 *   sagent env                     Instant ambient cloud & CLI readiness check
 *   sagent skills                  List built-in, user, and project Object Storage Skills
 */
import { parseArgs } from 'node:util'
import { runAgentTurn } from './agent/loop.js'
import { parseModelSpec } from './agent/model.js'
import { startMcpServer } from './mcp-server.js'
import { PermissionGate, type SafetyMode } from './safety/policy.js'
import { createSession, listSessions, loadSession, probeEnvironment } from './state/files.js'
import { listSkillSummaries } from './state/skills.js'
import { connectMcpServers } from './tools/mcp.js'
import { startInkTui } from './tui/app.js'
import { startWebServer } from './web/server.js'

function printHelp(): void {
  console.log(`Storage Agent v53 (sagent) — Frontier Code-as-Action Object Storage Agent

Usage:
  sagent                                    Launch interactive Ink TUI
  sagent "<question>" [--json]              One-shot autonomous investigation
  sagent web [--port 7420] [--host 127.0.0.1]
                                            Start ultra-thin single-page Web Chat UI
  sagent mcp                                Start read-only stdio MCP server
  sagent env                                Inspect detected CLIs, cloud profiles & LLM config
  sagent skills                             List Object Storage Skills (built-in / user / project)

Options:
  --model <provider/model>   Override LLM (e.g. anthropic/claude-sonnet-4-5, openai/gpt-4.1, gemini/gemini-2.5-pro)
  --mode <mode>              Safety mode: default | plan | auto-edit | yolo (default: default)
  --yolo                     Shorthand for --mode yolo
  --plan                     Shorthand for --mode plan (strict read-only)
  --resume <session-id>      Resume a previous JSONL session
  --json                     Emit structured JSON output in one-shot mode
  -h, --help                 Show this help`)
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      yolo: { type: 'boolean' },
      plan: { type: 'boolean' },
      mode: { type: 'string' },
      model: { type: 'string' },
      resume: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      token: { type: 'string' },
    },
  })

  if (values.help || positionals[0] === 'help') {
    printHelp()
    return
  }

  const cwd = process.cwd()
  const rawMode = values.yolo
    ? 'yolo'
    : values.plan
      ? 'plan'
      : typeof values.mode === 'string'
        ? values.mode
        : 'default'
  if (!['default', 'plan', 'auto-edit', 'yolo'].includes(rawMode)) {
    throw new Error(`Invalid --mode "${rawMode}". Expected: default | plan | auto-edit | yolo`)
  }
  const mode = rawMode as SafetyMode
  const modelSpec = typeof values.model === 'string' ? values.model : undefined
  const resumeId = typeof values.resume === 'string' ? values.resume : undefined
  const cmd = positionals[0]

  if (cmd === 'env') {
    const env = probeEnvironment(cwd)
    const model = parseModelSpec(modelSpec)
    console.log(
      JSON.stringify(
        {
          ok: true,
          version: '53.0.0',
          nodeVersion: process.version,
          model: model ? `${model.provider}/${model.modelId}` : null,
          skillsCount: listSkillSummaries(cwd).length,
          sessionsCount: listSessions(100).length,
          ...env,
        },
        null,
        2,
      ),
    )
    return
  }

  if (cmd === 'skills') {
    console.log(JSON.stringify(listSkillSummaries(cwd), null, 2))
    return
  }

  if (cmd === 'mcp') {
    await startMcpServer(cwd)
    return
  }

  if (cmd === 'web') {
    const portRaw = values.port ?? '7420'
    const port = Number(portRaw)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid --port "${String(portRaw)}": expected integer 0-65535`)
    }
    const host =
      typeof values.host === 'string' && values.host.trim() ? values.host.trim() : '127.0.0.1'
    const token =
      typeof values.token === 'string' && values.token.trim() ? values.token.trim() : undefined
    const srv = await startWebServer({ cwd, mode, modelSpec, host, port, token })
    const shutdown = async () => {
      await srv.close()
      process.exit(0)
    }
    process.once('SIGINT', () => void shutdown())
    process.once('SIGTERM', () => void shutdown())
    console.log(`Storage Agent v53 Web Chat listening on ${srv.url}`)
    console.log(`Open: ${srv.url}/#token=${srv.token}`)
    await new Promise(() => {})
  }

  // Interactive Ink TUI when no prompt positional is given
  if (!cmd) {
    if (!process.stdin.isTTY) {
      printHelp()
      return
    }
    await startInkTui({ cwd, mode, model: modelSpec, resumeId })
    return
  }

  // One-shot streaming investigation (`sagent "audit bucket X"`)
  const prompt = positionals.join(' ').trim()
  const session =
    (resumeId ? loadSession(resumeId) : null) ?? createSession(cwd, prompt.slice(0, 60), modelSpec)
  const mcp = await connectMcpServers(cwd, new PermissionGate(mode, cwd))
  const ac = new AbortController()
  process.once('SIGINT', () => ac.abort('sigint'))

  try {
    let streamed = false
    const res = await runAgentTurn({
      session,
      prompt,
      cwd,
      mode,
      modelSpec,
      signal: ac.signal,
      extraTools: mcp.tools,
      onEvent: values.json
        ? undefined
        : (ev) => {
            if (ev.type === 'tool_start') {
              const c =
                typeof ev.input === 'object' && ev.input && 'command' in ev.input
                  ? String((ev.input as { command: unknown }).command)
                  : ''
              process.stderr.write(`▸ ${ev.name}${c ? `: ${c.slice(0, 100)}` : ''}\n`)
            } else if (ev.type === 'tool_end') {
              process.stderr.write(`${ev.ok ? '✓' : '✗'} ${ev.name}: ${ev.summary}\n`)
            } else if (ev.type === 'text') {
              streamed = true
              process.stdout.write(ev.delta)
            }
          },
    })
    if (values.json) {
      console.log(JSON.stringify({ sessionId: session.meta.id, ...res }, null, 2))
    } else if (streamed) {
      process.stdout.write('\n')
    } else if (res.answer) {
      console.log(res.answer)
    }
  } finally {
    await mcp.close()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
