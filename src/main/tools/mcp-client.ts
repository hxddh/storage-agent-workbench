/**
 * External MCP servers as deferred tools.
 *
 * A configured server is connected over stdio, its tools are discovered, and
 * each becomes a pi tool the model finds through `tool_search` like any other
 * deferred tool. There is no per-tool gate list: a tool the user connected a
 * server for is offered, and every call goes through the same audit,
 * redaction and untrusted-envelope layer as the app's own tools (see
 * `policy.ts`). Disabling a server in Settings is the kill switch.
 *
 * The server's own results are data: they are redacted whole, kept for
 * `more`, and wrapped before the model sees them. A server that cannot be
 * reached reports its error in Settings and offers no tools.
 */

import { defineTool } from '@earendil-works/pi-durable'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpServerConfig, McpServerStatus } from '@shared/contract'
import { redact } from '../security/redact'
import type { ToolDeps } from './policy'
import { wrapExternal } from './policy'

/** The tool name the model and the window see: `<server>__<tool>`, sanitised. */
export function toolName(server: string, tool: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60)
  return `${clean(server)}__${clean(tool)}`
}

/** The JSON Schema the model gets for an external tool, defaulting to an open object. */
function parametersOf(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    const record = schema as Record<string, unknown>
    if (typeof record.type === 'string' || 'properties' in record || '$ref' in record) return record
  }
  return { type: 'object', properties: {}, additionalProperties: true }
}

interface Connected {
  config: McpServerConfig
  client: Client
  transport: StdioClientTransport
  tools: { name: string; description?: string; inputSchema?: unknown }[]
}

export interface McpManager {
  /** Connect every enabled server; never throws — failures land in `status()`. */
  start(deps: ToolDeps): Promise<void>
  status(): McpServerStatus[]
  /** The discovered tools, already wrapped as pi tools. */
  tools(): import('@earendil-works/pi-durable').ToolRegistration[]
  close(): Promise<void>
}

export function createMcpManager(): McpManager {
  const connected = new Map<string, Connected>()
  const failed = new Map<string, string>()
  let depsRef: ToolDeps | null = null

  const wrap = (
    server: McpServerConfig,
    remote: string,
    description: string | undefined,
    schema: unknown,
  ) => {
    const name = toolName(server.name, remote)
    return defineTool({
      name,
      description: redact(
        description?.trim() || `Tool ${remote} from the ${server.name} MCP server.`,
      ).slice(0, 2_000),
      parameters: parametersOf(schema) as never,
      deferred: true,
      execute: async (args, api, context) => {
        if (!depsRef) throw new Error('External tools are not available here.')
        const deps = depsRef
        const started = Date.now()
        const own = String(api.conversationId)
        const root = await deps.db.rootConversation(own)
        const signal = (context as { abortSignal?: AbortSignal }).abortSignal
        const target = redact(`${server.name}: ${remote}`)
        try {
          const link = connected.get(server.name)
          if (!link) throw new Error(`The ${server.name} MCP server is not connected.`)
          const result = await link.client.callTool({
            name: remote,
            arguments: (args ?? {}) as Record<string, unknown>,
          })
          const texts: string[] = []
          const images: { data: string; mimeType: string }[] = []
          const content = Array.isArray(result.content) ? result.content : []
          for (const part of content) {
            if (part.type === 'text') texts.push(part.text ?? '')
            else if (part.type === 'image')
              images.push({ data: part.data ?? '', mimeType: part.mimeType ?? 'image/png' })
            else texts.push(JSON.stringify(part))
          }
          const text = texts.filter(Boolean).join('\n') || '(no output)'
          const isError = Boolean(result.isError)
          const evidenceId = api.callId
            ? own === root
              ? String(api.callId)
              : `${own}.${String(api.callId)}`
            : undefined
          await deps.db.audit({
            conversationId: root,
            tool: name,
            target,
            outcome: isError ? 'error' : 'ok',
          })
          const shaped = await wrapExternal(deps, root, evidenceId, text, images)
          return {
            output: shaped.output,
            details: {
              target,
              note: isError ? 'the external tool reported an error' : null,
              args: null,
              view: { kind: 'note' as const, text: text.slice(0, 4_000) },
              ms: Date.now() - started,
              status: isError ? 'failed' : 'done',
              ...(evidenceId ? { evidenceId } : {}),
            } as never,
            isError,
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await deps.db
            .audit({ conversationId: root, tool: name, target, outcome: 'error' })
            .catch(() => undefined)
          return {
            output: [
              {
                type: 'text' as const,
                text: `The ${server.name} tool ${remote} failed: ${redact(message).slice(0, 500)}`,
              },
            ],
            details: {
              target,
              note: redact(message).slice(0, 160),
              args: null,
              view: null,
              ms: Date.now() - started,
              status: signal?.aborted ? 'stopped' : 'failed',
            } as never,
            isError: true,
          }
        }
      },
    })
  }

  return {
    async start(deps) {
      depsRef = deps
      for (const config of deps.settings?.mcpServers() ?? []) {
        if (!config.enabled) continue
        if (connected.has(config.name)) continue
        const client = new Client({ name: 'storage-agent', version: '44.0.0' })
        const transport = new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: { ...(process.env as Record<string, string>), ...config.env },
          stderr: 'pipe',
        })
        try {
          await client.connect(transport)
          const listed = await client.listTools()
          connected.set(config.name, {
            config,
            client,
            transport,
            tools: listed.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          })
          failed.delete(config.name)
        } catch (error) {
          failed.set(
            config.name,
            error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
          )
          await transport.close().catch(() => undefined)
        }
      }
    },
    status() {
      const out: McpServerStatus[] = []
      for (const config of depsRef?.settings?.mcpServers() ?? []) {
        if (!config.enabled) {
          out.push({ name: config.name, state: 'disabled', tools: [] })
        } else if (failed.has(config.name)) {
          out.push({
            name: config.name,
            state: 'error',
            detail: failed.get(config.name),
            tools: [],
          })
        } else if (connected.has(config.name)) {
          out.push({
            name: config.name,
            state: 'connected',
            tools: (connected.get(config.name)?.tools ?? []).map((tool) => tool.name),
          })
        } else {
          out.push({ name: config.name, state: 'stopped', tools: [] })
        }
      }
      return out
    },
    tools() {
      const out: ReturnType<McpManager['tools']> = []
      for (const link of connected.values())
        for (const tool of link.tools)
          out.push(wrap(link.config, tool.name, tool.description, tool.inputSchema) as never)
      return out
    },
    async close() {
      for (const link of connected.values()) await link.transport.close().catch(() => undefined)
      connected.clear()
    },
  }
}
