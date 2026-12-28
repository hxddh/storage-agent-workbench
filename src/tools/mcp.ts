/**
 * Ultra-slim Standard MCP Client Bridge powered by official `@modelcontextprotocol/sdk`.
 * Reads `~/.sagent/mcp.json` and `./.sagent/mcp.json` (`{ "mcpServers": { ... } }`) and
 * exposes discovered external tools cleanly into the AI SDK `ToolSet` through `PermissionGate`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { jsonSchema, type ToolSet, tool } from 'ai'
import { APP_VERSION } from '../generated/assets.js'
import type { PermissionGate, RiskLevel } from '../safety/policy.js'
import { buildSanitizedChildEnv, redactSecrets } from '../safety/redact.js'
import { getHomeDir } from '../state/files.js'

interface McpServerEntry {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export interface ConnectedMcp {
  tools: ToolSet
  names: string[]
  close: () => Promise<void>
}

function loadMcpConfig(cwd: string): Record<string, McpServerEntry> {
  const merged: Record<string, McpServerEntry> = {}
  for (const p of [join(getHomeDir(), 'mcp.json'), join(cwd, '.sagent', 'mcp.json')]) {
    if (!existsSync(p)) continue
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
        mcpServers?: Record<string, McpServerEntry>
      }
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        Object.assign(merged, parsed.mcpServers)
      }
    } catch {
      // ignore invalid config
    }
  }
  return merged
}

function classifyMcpTool(name: string): RiskLevel {
  if (/(delete|remove|drop|purge|destroy|terminate|wipe)/i.test(name)) return 'destructive'
  if (/(put|create|update|write|set|patch|apply|sync|upload|copy|move|exec|run)/i.test(name)) {
    return 'write'
  }
  return 'read'
}

export async function connectMcpServers(
  cwd: string,
  gateOrGetter: PermissionGate | (() => PermissionGate),
): Promise<ConnectedMcp> {
  const resolveGate = typeof gateOrGetter === 'function' ? gateOrGetter : () => gateOrGetter
  const entries = Object.entries(loadMcpConfig(cwd))
  const tools: ToolSet = {}
  const clients: Client[] = []
  const names: string[] = []

  for (const [serverName, cfg] of entries) {
    let connectedClient: Client | null = null
    try {
      const client = new Client({ name: 'storage-agent', version: APP_VERSION })
      if (cfg.url) {
        const transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
          requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
        })
        await client.connect(transport)
      } else if (cfg.command) {
        const sanitized = buildSanitizedChildEnv(cfg.env)
        const envStrings: Record<string, string> = {}
        for (const [k, v] of Object.entries(sanitized)) {
          if (typeof v === 'string') envStrings[k] = v
        }
        const transport = new StdioClientTransport({
          command: cfg.command,
          args: cfg.args ?? [],
          env: envStrings,
          cwd,
        })
        await client.connect(transport)
      } else {
        continue
      }
      connectedClient = client

      const listed = await client.listTools()
      clients.push(client)
      names.push(serverName)
      connectedClient = null
      for (const t of listed.tools) {
        const safeName = `mcp_${serverName}_${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
        const schema = (t.inputSchema as Record<string, unknown>) ?? {
          type: 'object',
          properties: {},
        }
        tools[safeName] = tool({
          description: `[MCP:${serverName}] ${t.description ?? t.name}`,
          inputSchema: jsonSchema<Record<string, unknown>>(schema),
          execute: async (args) => {
            const risk = classifyMcpTool(t.name)
            await resolveGate().check({
              tool: safeName,
              risk,
              category: `mcp:${serverName}`,
              reason: `Invoke external MCP tool ${serverName}/${t.name}`,
              preview: `${serverName}/${t.name}(${JSON.stringify(args).slice(0, 240)})`,
            })
            const res = await client.callTool({ name: t.name, arguments: args })
            return redactSecrets(JSON.stringify(res.content ?? res))
          },
        })
      }
    } catch {
      if (connectedClient) {
        await connectedClient.close().catch(() => {})
      }
      // Skip unreachable MCP server without crashing startup
    }
  }

  return {
    tools,
    names,
    close: async () => {
      await Promise.allSettled(clients.map((c) => c.close()))
    },
  }
}
