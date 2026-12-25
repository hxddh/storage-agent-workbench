/**
 * Policy-Scoped External MCP Client (`stdio` + Streamable HTTP JSON-RPC 2.0).
 *
 * Lets Storage Agent federate read-only context from external observability &
 * engineering MCP servers (CloudWatch, Datadog, Prometheus, GitHub, Jira,
 * Snowflake, Terraform) WITHOUT compromising Zero-Trust boundaries:
 * - Default-deny write tools (`allowWriteTools: false` by default).
 * - Blocks IMDS SSRF on HTTP MCP servers.
 * - Redacts every response, stores evidence on disk, wraps output in randomized
 *   `<untrusted-data-<nonce>>`, and logs every call to the SHA-256 AuditLog.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactWorkspace } from '../kernel/artifacts.js'
import type { AgentTool } from '../kernel/tools.js'
import type { AuditLog } from '../security/audit.js'
import { redactText, redactValue, wrapUntrusted } from '../security/redact.js'
import { SecurityPolicyError } from '../security/scope.js'
import type { Vault } from '../security/vault.js'

export type McpTransportKind = 'http' | 'stdio'

export interface McpServerConfig {
  id: string
  name: string
  transport: McpTransportKind
  url?: string | null
  command?: string | null
  args: string[]
  allowedTools: string[]
  deniedTools: string[]
  allowWriteTools: boolean
  allowLoopback: boolean
  enabled: boolean
  hasHeaders: boolean
  lastSyncedAt?: string | null
  lastError?: string | null
  discoveredToolCount: number
  createdAt: string
}

export interface AddMcpServerInput {
  name: string
  transport: McpTransportKind
  url?: string
  command?: string
  args?: string[]
  headers?: Record<string, string>
  allowedTools?: string[]
  deniedTools?: string[]
  allowWriteTools?: boolean
  allowLoopback?: boolean
}

interface RawMcpServerRow {
  id: string
  name: string
  transport: string
  url: string | null
  command: string | null
  args_json: string
  headers_sealed: string | null
  allowed_tools_json: string
  denied_tools_json: string
  allow_write_tools: number
  allow_loopback: number
  enabled: number
  last_synced_at: string | null
  last_error: string | null
  discovered_tool_count: number
  created_at: string
}

interface DiscoveredMcpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  readOnlyHint?: boolean
}

const MUTATING_MCP_NAME_RE =
  /(^|[_-])(create|delete|remove|drop|update|put|post|patch|write|set|apply|exec|execute|run|shell|mutate|destroy|approve|merge|push|deploy|kill|stop|restart)([_-]|$)/i

const IMDS_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', '169.254.170.2'])

function assertSafeMcpUrl(rawUrl: string, allowLoopback: boolean): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new SecurityPolicyError('MCP_INVALID_URL', `Invalid MCP server URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SecurityPolicyError('MCP_INVALID_URL', 'MCP URL must use http:// or https://.')
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (IMDS_HOSTS.has(host)) {
    throw new SecurityPolicyError('MCP_SSRF_BLOCKED', `Blocked cloud metadata host "${host}".`)
  }
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  if (isLoopback && !allowLoopback) {
    throw new SecurityPolicyError(
      'MCP_LOOPBACK_DISABLED',
      `Loopback MCP URL "${host}" requires allowLoopback=true.`,
    )
  }
  return parsed
}

function sanitizeIdent(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'ext'
  )
}

export class McpClientManager {
  private readonly loadedTools = new Map<string, AgentTool[]>()

  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: Vault,
    private readonly audit: AuditLog,
    private readonly artifacts: ArtifactWorkspace,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        transport TEXT NOT NULL,
        url TEXT,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        headers_sealed TEXT,
        allowed_tools_json TEXT NOT NULL DEFAULT '[]',
        denied_tools_json TEXT NOT NULL DEFAULT '[]',
        allow_write_tools INTEGER NOT NULL DEFAULT 0,
        allow_loopback INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        discovered_tool_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `)
  }

  addServer(input: AddMcpServerInput): McpServerConfig {
    const name = input.name.trim()
    if (!name) throw new Error('MCP server name is required.')
    if (input.transport === 'http') {
      if (!input.url?.trim()) throw new Error('HTTP MCP server requires url.')
      assertSafeMcpUrl(input.url.trim(), Boolean(input.allowLoopback))
    } else if (input.transport === 'stdio') {
      if (!input.command?.trim()) throw new Error('stdio MCP server requires command.')
    } else {
      throw new Error(`Unsupported MCP transport "${String(input.transport)}".`)
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const headersSealed =
      input.headers && Object.keys(input.headers).length > 0
        ? this.vault.seal(JSON.stringify(input.headers))
        : null

    this.db
      .prepare(
        `INSERT INTO mcp_servers (
          id, name, transport, url, command, args_json, headers_sealed,
          allowed_tools_json, denied_tools_json, allow_write_tools, allow_loopback,
          enabled, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        id,
        name,
        input.transport,
        input.url?.trim() ?? null,
        input.command?.trim() ?? null,
        JSON.stringify(input.args ?? []),
        headersSealed,
        JSON.stringify(input.allowedTools ?? []),
        JSON.stringify(input.deniedTools ?? []),
        input.allowWriteTools ? 1 : 0,
        input.allowLoopback ? 1 : 0,
        now,
      )
    return this.getServer(id)!
  }

  getServer(idOrName: string): McpServerConfig | null {
    const row = this.db
      .prepare('SELECT * FROM mcp_servers WHERE id = ? OR name = ?')
      .get(idOrName, idOrName) as RawMcpServerRow | undefined
    return row ? mapRow(row) : null
  }

  listServers(): McpServerConfig[] {
    const rows = this.db
      .prepare('SELECT * FROM mcp_servers ORDER BY created_at DESC')
      .all() as unknown as RawMcpServerRow[]
    return rows.map(mapRow)
  }

  removeServer(idOrName: string): boolean {
    const srv = this.getServer(idOrName)
    if (!srv) return false
    this.loadedTools.delete(srv.id)
    const res = this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(srv.id)
    return Number(res.changes) > 0
  }

  /** Return all currently synced policy-scoped external AgentTools. */
  getAgentTools(): AgentTool[] {
    return [...this.loadedTools.values()].flat()
  }

  /** Sync a single MCP server (`initialize` + `tools/list`) and build policy-wrapped AgentTools. */
  async syncServer(idOrName: string): Promise<{ server: McpServerConfig; tools: string[] }> {
    const row = this.db
      .prepare('SELECT * FROM mcp_servers WHERE id = ? OR name = ?')
      .get(idOrName, idOrName) as RawMcpServerRow | undefined
    if (!row) throw new Error(`MCP server "${idOrName}" not found.`)
    const cfg = mapRow(row)
    const headers: Record<string, string> = row.headers_sealed
      ? (JSON.parse(this.vault.open(row.headers_sealed)) as Record<string, string>)
      : {}

    try {
      const discovered = await listRemoteTools(cfg, headers)
      const permitted = discovered.filter((t) => isToolPermitted(t, cfg))
      const wrapped = permitted.map((t) => this.wrapRemoteTool(cfg, headers, t))
      this.loadedTools.set(cfg.id, wrapped)

      const now = new Date().toISOString()
      this.db
        .prepare(
          `UPDATE mcp_servers
           SET last_synced_at = ?, last_error = NULL, discovered_tool_count = ?
           WHERE id = ?`,
        )
        .run(now, wrapped.length, cfg.id)

      return { server: this.getServer(cfg.id)!, tools: wrapped.map((w) => w.name) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.db
        .prepare('UPDATE mcp_servers SET last_error = ? WHERE id = ?')
        .run(msg.slice(0, 300), cfg.id)
      throw err
    }
  }

  /** Sync all enabled MCP servers, collecting errors without aborting other servers. */
  async syncAll(): Promise<{ synced: number; tools: string[]; errors: Record<string, string> }> {
    const servers = this.listServers().filter((s) => s.enabled)
    const errors: Record<string, string> = {}
    let synced = 0
    for (const s of servers) {
      try {
        await this.syncServer(s.id)
        synced += 1
      } catch (err) {
        errors[s.name] = err instanceof Error ? err.message : String(err)
      }
    }
    return { synced, tools: this.getAgentTools().map((t) => t.name), errors }
  }

  private wrapRemoteTool(
    cfg: McpServerConfig,
    headers: Record<string, string>,
    remote: DiscoveredMcpTool,
  ): AgentTool {
    const fullName = `mcp__${sanitizeIdent(cfg.name)}__${sanitizeIdent(remote.name)}`
    return {
      name: fullName,
      readOnly: !cfg.allowWriteTools || remote.readOnlyHint !== false,
      schema: {
        name: fullName,
        description: `[External MCP "${cfg.name}"] ${remote.description || remote.name}`,
        parameters:
          remote.inputSchema && typeof remote.inputSchema === 'object'
            ? remote.inputSchema
            : { type: 'object', properties: {} },
      },
      execute: async (args, ctx) => {
        try {
          const rawResult = await callRemoteTool(cfg, headers, remote.name, args, ctx.signal)
          const redacted = redactValue(rawResult)
          const json = JSON.stringify(redacted, null, 2)
          const budget = Math.max(1500, ctx.maxResultChars)
          const stored = this.artifacts.storeEvidence(ctx.sessionId, ctx.callId, json, budget)
          this.audit.record({
            sessionId: ctx.sessionId,
            accountId: null,
            risk: 'L0',
            actor: ctx.actor,
            action: `mcp_client:${cfg.name}:${remote.name}`,
            target: cfg.url || cfg.command || cfg.name,
            outcome: 'ok',
            detail: `${json.length} chars`,
          })
          return {
            modelContent: wrapUntrusted(stored.slice, fullName, ctx.callId),
            status: 'ok',
            evidenceId: ctx.callId,
            summary: `MCP ${cfg.name}:${remote.name} (${json.length} chars)`,
          }
        } catch (err) {
          const msg = redactText(err instanceof Error ? err.message : String(err))
          this.audit.record({
            sessionId: ctx.sessionId,
            accountId: null,
            risk: 'L0',
            actor: ctx.actor,
            action: `mcp_client:${cfg.name}:${remote.name}`,
            target: cfg.url || cfg.command || cfg.name,
            outcome: err instanceof SecurityPolicyError ? 'refused' : 'error',
            detail: msg.slice(0, 220),
          })
          return {
            modelContent: wrapUntrusted(`ERROR: ${msg}`, fullName, ctx.callId),
            status: err instanceof SecurityPolicyError ? 'refused' : 'error',
            evidenceId: ctx.callId,
            summary: msg.slice(0, 120),
          }
        }
      },
    }
  }
}

function isToolPermitted(tool: DiscoveredMcpTool, cfg: McpServerConfig): boolean {
  if (cfg.deniedTools.includes(tool.name)) return false
  if (cfg.allowedTools.length > 0 && !cfg.allowedTools.includes(tool.name)) return false
  if (!cfg.allowWriteTools) {
    if (tool.readOnlyHint === false) return false
    if (tool.readOnlyHint !== true && MUTATING_MCP_NAME_RE.test(tool.name)) return false
  }
  return true
}

async function listRemoteTools(
  cfg: McpServerConfig,
  headers: Record<string, string>,
): Promise<DiscoveredMcpTool[]> {
  if (cfg.transport === 'http') {
    const url = assertSafeMcpUrl(cfg.url ?? '', cfg.allowLoopback)
    await httpJsonRpc(url.toString(), headers, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'storage-agent', version: '48.0.0' },
    })
    const listRes = (await httpJsonRpc(url.toString(), headers, 'tools/list', {})) as {
      tools?: Array<{
        name: string
        description?: string
        inputSchema?: Record<string, unknown>
        annotations?: { readOnlyHint?: boolean }
      }>
    }
    return (listRes.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      readOnlyHint: t.annotations?.readOnlyHint,
    }))
  }

  const res = (await stdioJsonRpcBatch(cfg.command ?? '', cfg.args, [
    {
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'storage-agent', version: '48.0.0' },
      },
    },
    { method: 'tools/list', params: {} },
  ])) as [
    unknown,
    {
      tools?: Array<{
        name: string
        description?: string
        inputSchema?: Record<string, unknown>
        annotations?: { readOnlyHint?: boolean }
      }>
    },
  ]
  return (res[1]?.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    readOnlyHint: t.annotations?.readOnlyHint,
  }))
}

async function callRemoteTool(
  cfg: McpServerConfig,
  headers: Record<string, string>,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (cfg.transport === 'http') {
    const url = assertSafeMcpUrl(cfg.url ?? '', cfg.allowLoopback)
    return httpJsonRpc(
      url.toString(),
      headers,
      'tools/call',
      { name: toolName, arguments: args },
      signal,
    )
  }
  const res = await stdioJsonRpcBatch(
    cfg.command ?? '',
    cfg.args,
    [
      {
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'storage-agent', version: '48.0.0' },
        },
      },
      { method: 'tools/call', params: { name: toolName, arguments: args } },
    ],
    signal,
  )
  return res[1]
}

async function httpJsonRpc(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const id = randomUUID()
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 300)}`)

  // Support both direct JSON and SSE-framed Streamable HTTP JSON-RPC responses
  let payloadText = text.trim()
  if (
    res.headers.get('content-type')?.includes('text/event-stream') ||
    payloadText.startsWith('data:')
  ) {
    const dataLines = payloadText
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
    payloadText = dataLines[dataLines.length - 1] ?? '{}'
  }
  const parsed = JSON.parse(payloadText || '{}') as {
    result?: unknown
    error?: { code?: number; message?: string }
  }
  if (parsed.error) {
    throw new Error(`MCP error (${parsed.error.code ?? -1}): ${parsed.error.message ?? 'Unknown'}`)
  }
  return parsed.result ?? parsed
}

async function stdioJsonRpcBatch(
  command: string,
  args: string[],
  calls: Array<{ method: string; params: Record<string, unknown> }>,
  signal?: AbortSignal,
): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      reject(err)
      return
    }
    const results = new Map<number, unknown>()
    let buf = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`stdio MCP "${command}" timed out after 15s: ${stderr.slice(0, 200)}`))
    }, 15_000)

    const onAbort = () => {
      clearTimeout(timer)
      child.kill()
      reject(new Error('stdio MCP call aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.stdout.on('data', (chunk) => {
      buf += String(chunk)
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const msg = JSON.parse(trimmed) as {
            id?: number
            result?: unknown
            error?: { message?: string }
          }
          if (typeof msg.id === 'number') {
            if (msg.error) {
              clearTimeout(timer)
              signal?.removeEventListener('abort', onAbort)
              child.kill()
              reject(new Error(`stdio MCP error: ${msg.error.message ?? 'Unknown'}`))
              return
            }
            results.set(msg.id, msg.result)
            if (results.size >= calls.length) {
              clearTimeout(timer)
              signal?.removeEventListener('abort', onAbort)
              child.kill()
              resolve(calls.map((_, i) => results.get(i + 1)))
              return
            }
          }
        } catch {
          // ignore non-JSON log lines on stdout
        }
      }
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (results.size < calls.length) {
        reject(
          new Error(
            `stdio MCP "${command}" exited (code ${code ?? -1}) before replying: ${stderr.slice(0, 200)}`,
          ),
        )
      }
    })

    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: c.method, params: c.params })}\n`,
      )
    }
    child.stdin.end()
  })
}

function mapRow(r: RawMcpServerRow): McpServerConfig {
  return {
    id: r.id,
    name: r.name,
    transport: r.transport as McpTransportKind,
    url: r.url,
    command: r.command,
    args: JSON.parse(r.args_json || '[]') as string[],
    allowedTools: JSON.parse(r.allowed_tools_json || '[]') as string[],
    deniedTools: JSON.parse(r.denied_tools_json || '[]') as string[],
    allowWriteTools: r.allow_write_tools === 1,
    allowLoopback: r.allow_loopback === 1,
    enabled: r.enabled === 1,
    hasHeaders: Boolean(r.headers_sealed),
    lastSyncedAt: r.last_synced_at,
    lastError: r.last_error,
    discoveredToolCount: r.discovered_tool_count,
    createdAt: r.created_at,
  }
}
