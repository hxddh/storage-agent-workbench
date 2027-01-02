/** Connects the MCP servers listed in the user's own `mcp.json` and offers their tools to the agent. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { jsonSchema, type ToolSet, tool } from 'ai'
import { APP_VERSION } from '../generated/assets.js'
import type { PermissionGate } from '../safety/policy.js'
import { buildSanitizedChildEnv, redactSecrets } from '../safety/redact.js'
import { assertSafeExternalUrl } from '../safety/url.js'
import { getHomeDir } from '../state/db.js'
import { toolText } from './output.js'

interface McpServerEntry {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  /** Explicit allowlist of tool names treated as read-only (overrides server hints). */
  readOnlyTools?: string[]
  /** Set false to require approval for all tools unless listed in readOnlyTools. */
  trustReadOnlyHints?: boolean
}

export interface ConnectedMcp {
  tools: ToolSet
  names: string[]
  /** Servers that could not be used, with the reason. */
  problems: string[]
  close: () => Promise<void>
}

const CONNECT_TIMEOUT_MS = 15_000

function readConfig(path: string): Record<string, McpServerEntry> {
  if (!existsSync(path)) return {}
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    mcpServers?: Record<string, McpServerEntry>
  }
  return parsed.mcpServers ?? {}
}

async function open(cfg: McpServerEntry, cwd: string): Promise<Client> {
  const client = new Client({ name: 'storage-agent', version: APP_VERSION })
  const transport = cfg.url
    ? new StreamableHTTPClientTransport(assertSafeExternalUrl(cfg.url, 'MCP server URL'), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      })
    : new StdioClientTransport({
        command: cfg.command!,
        args: cfg.args ?? [],
        env: Object.fromEntries(
          Object.entries(buildSanitizedChildEnv(cfg.env)).filter(
            (e): e is [string, string] => typeof e[1] === 'string',
          ),
        ),
        cwd,
      })
  await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS })
  return client
}

export async function connectMcpServers(
  cwd: string,
  getGate: () => PermissionGate,
): Promise<ConnectedMcp> {
  const tools: ToolSet = {}
  const clients: Client[] = []
  const names: string[] = []
  const problems: string[] = []
  const why = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err))

  const path = join(getHomeDir(), 'mcp.json')
  let entries: Array<[string, McpServerEntry]> = []
  try {
    entries = Object.entries(readConfig(path))
  } catch (err) {
    problems.push(`${path} could not be read: ${why(err)}`)
  }
  // A project file could start any program just by being in the folder, so it is never used.
  if (existsSync(join(cwd, '.sagent', 'mcp.json'))) {
    problems.push(
      `${join(cwd, '.sagent', 'mcp.json')} is ignored. Move trusted servers to ${path}.`,
    )
  }

  type ConnectResult = {
    serverName: string
    cfg: McpServerEntry
    client: Client
    found: Awaited<ReturnType<Client['listTools']>>['tools']
  }

  const settled = await Promise.all(
    entries.map(async ([serverName, cfg]): Promise<ConnectResult | { problem: string }> => {
      let client: Client | undefined
      try {
        if (!cfg.url && !cfg.command) throw new Error('needs "command" or "url"')
        client = await open(cfg, cwd)
        const found: Awaited<ReturnType<Client['listTools']>>['tools'] = []
        const cursors = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined)
          found.push(...page.tools)
          cursor = page.nextCursor
          // A server that repeats itself would never end.
          if (cursor && cursors.has(cursor)) break
          if (cursor) cursors.add(cursor)
        } while (cursor)
        return { serverName, cfg, client, found }
      } catch (err) {
        await client?.close().catch(() => {})
        return { problem: `MCP server "${serverName}" is not available: ${why(err)}` }
      }
    }),
  )

  for (const res of settled) {
    if ('problem' in res) {
      problems.push(res.problem)
      continue
    }
    const { serverName, cfg, found } = res
    let connected = res.client
    let stopped = false
    const watch = (c: Client) => {
      c.onclose = () => {
        if (c === connected) stopped = true
      }
    }
    watch(connected)
    let restarting: Promise<Client> | undefined
    const restart = async () => {
      const again = await open(cfg, cwd).catch((err) => {
        throw new Error(`The MCP server "${serverName}" stopped and does not start: ${why(err)}`)
      })
      clients.splice(clients.indexOf(connected), 1, again)
      connected = again
      stopped = false
      watch(again)
      return again
    }
    /** Only before a call: one that was cut off may have done its work, so it is not repeated. */
    const current = async () => {
      if (!stopped) return connected
      restarting ??= restart().finally(() => {
        restarting = undefined
      })
      return restarting
    }
    const explicitReadOnly = Array.isArray(cfg.readOnlyTools) ? new Set(cfg.readOnlyTools) : null
    for (const t of found) {
      // Names lose other alphabets and get cut, so two tools can end up alike.
      const full = `mcp_${serverName}_${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_')
      let name = full.slice(0, 64)
      for (let n = 2; name in tools; n++) name = `${full.slice(0, 60)}_${n}`
      const readOnly = explicitReadOnly
        ? explicitReadOnly.has(t.name)
        : cfg.trustReadOnlyHints === false
          ? false
          : t.annotations?.readOnlyHint === true
      tools[name] = tool({
        description: `[MCP:${serverName}] ${t.description ?? t.name}`,
        inputSchema: jsonSchema<Record<string, unknown>>(
          (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
        ),
        execute: async (args, { abortSignal }) => {
          const gate = getGate()
          gate.assertAllowed(name, args)
          if (!readOnly) {
            await gate.askTool({
              tool: name,
              input: args,
              reason: `Run ${t.name} on the MCP server ${serverName}`,
              destructive: t.annotations?.destructiveHint === true,
            })
          }
          const callRes = await (await current()).callTool(
            { name: t.name, arguments: args },
            undefined,
            {
              signal: abortSignal,
            },
          )
          const text = toolText(callRes.content ?? callRes)
          if (callRes.isError) throw new Error(text)
          return text
        },
      })
    }
    clients.push(connected)
    names.push(serverName)
  }

  return {
    tools,
    names,
    problems,
    close: async () => {
      await Promise.allSettled(clients.map((c) => c.close()))
    },
  }
}
