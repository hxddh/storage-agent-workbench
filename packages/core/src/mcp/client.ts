/**
 * Policy-Scoped External MCP Client (`stdio` + Streamable HTTP JSON-RPC 2.0).
 *
 * Zero-Trust Boundaries:
 * - Default-deny write tools (`allowWriteTools: false` by default).
 * - Full DNS-resolving SSRF guard reusing `isPublicIp` (`net-probe.ts`) — blocks IMDS,
 *   RFC1918, link-local, and IPv6 ULA/loopback unless `allowLoopback: true` for explicit loopback.
 * - Redacts every response, stores evidence on disk, wraps output in randomized
 *   `<untrusted-data-<nonce>>` (correct argument order: source, content, evidenceId),
 *   and logs every call to the SHA-256 AuditLog.
 * - Maintains proper MCP handshake (`initialize` -> `notifications/initialized`) +
 *   Streamable HTTP `Mcp-Session-Id` + pooled persistent `stdio` sessions.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { isPublicIp } from '../diagnose/net-probe.js'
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
const MCP_CLIENT_INFO = { name: 'storage-agent', version: '52.0.0' }

function parseAndValidateMcpUrlSync(rawUrl: string, allowLoopback: boolean): URL {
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
  if (isLoopback) {
    if (!allowLoopback) {
      throw new SecurityPolicyError(
        'MCP_LOOPBACK_DISABLED',
        `Loopback MCP URL "${host}" requires allowLoopback=true.`,
      )
    }
    return parsed
  }
  if (isIP(host) && !isPublicIp(host)) {
    throw new SecurityPolicyError('MCP_SSRF_BLOCKED', `Blocked non-public MCP IP "${host}".`)
  }
  return parsed
}

async function assertSafeMcpUrl(rawUrl: string, allowLoopback: boolean): Promise<URL> {
  const parsed = parseAndValidateMcpUrlSync(rawUrl, allowLoopback)
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  if (isLoopback) return parsed
  if (!isIP(host)) {
    const resolved = await lookup(host, { all: true })
    for (const r of resolved) {
      if (!isPublicIp(r.address)) {
        throw new SecurityPolicyError(
          'MCP_SSRF_BLOCKED',
          `Blocked MCP host "${host}" resolving to private IP ${r.address}.`,
        )
      }
    }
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

/** Persistent stdio JSON-RPC session with ordered handshake and per-request correlation. */
class StdioMcpSession {
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private buf = ''
  private stderr = ''
  private initialized = false
  private readonly pending = new Map<
    number,
    {
      resolve: (v: unknown) => void
      reject: (e: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(
    private readonly command: string,
    private readonly args: string[],
  ) {}

  private initPromise: Promise<void> | null = null

  private safeStdioEnv(): NodeJS.ProcessEnv {
    const allow = [
      'PATH',
      'HOME',
      'USERPROFILE',
      'TMPDIR',
      'TEMP',
      'TMP',
      'LANG',
      'LC_ALL',
      'SystemRoot',
      'WINDIR',
      'COMSPEC',
    ]
    const out: NodeJS.ProcessEnv = {}
    for (const k of allow) {
      if (process.env[k] !== undefined) out[k] = process.env[k]
    }
    return out
  }

  private ensureRunning(): void {
    if (this.child && !this.child.killed && this.child.exitCode === null) return
    this.initialized = false
    this.initPromise = null
    this.buf = ''
    this.stderr = ''
    const child = spawn(this.command, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.safeStdioEnv(),
    })
    this.child = child
    child.stdin.on('error', () => {})
    child.stderr.on('data', (c) => {
      this.stderr = (this.stderr + String(c)).slice(-1000)
    })
    child.stdout.on('data', (chunk) => {
      this.buf += String(chunk)
      if (this.buf.length > 4 * 1024 * 1024) {
        this.buf = ''
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        return
      }
      const lines = this.buf.split(/\r?\n/)
      this.buf = lines.pop() ?? ''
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
            const waiter = this.pending.get(msg.id)
            if (waiter) {
              clearTimeout(waiter.timer)
              this.pending.delete(msg.id)
              if (msg.error)
                waiter.reject(new Error(`stdio MCP error: ${msg.error.message ?? 'Unknown'}`))
              else waiter.resolve(msg.result)
            }
          }
        } catch {
          // ignore non-JSON log lines
        }
      }
    })
    const failAll = (reason: string) => {
      for (const [id, waiter] of this.pending.entries()) {
        clearTimeout(waiter.timer)
        this.pending.delete(id)
        waiter.reject(new Error(reason))
      }
      this.child = null
      this.initialized = false
      this.initPromise = null
    }
    child.on('error', (err) => failAll(err.message))
    child.on('close', (code) =>
      failAll(
        `stdio MCP "${this.command}" exited (code ${code ?? -1}): ${this.stderr.slice(0, 200)}`,
      ),
    )
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.ensureRunning()
    if (!this.initialized && method !== 'initialize') {
      if (!this.initPromise) {
        this.initPromise = (async () => {
          await this.rawRequest(
            'initialize',
            { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: MCP_CLIENT_INFO },
            signal,
          )
          this.child?.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
          )
          this.initialized = true
        })().catch((err) => {
          this.initPromise = null
          throw err
        })
      }
      await this.initPromise
    }
    return this.rawRequest(method, params, signal)
  }

  private rawRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new Error(
            `stdio MCP "${this.command}" timed out after 15s: ${this.stderr.slice(0, 200)}`,
          ),
        )
      }, 15_000)
      const onAbort = () => {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error('stdio MCP call aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(v)
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort)
          reject(e)
        },
        timer,
      })
      this.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  close(): void {
    const c = this.child
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer)
      this.pending.delete(id)
      waiter.reject(new Error('stdio MCP session closed'))
    }
    this.child = null
    this.initialized = false
    this.initPromise = null
    if (c) {
      try {
        c.kill('SIGTERM')
        const killer = setTimeout(() => {
          try {
            if (c.exitCode === null) c.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 1500)
        killer.unref?.()
      } catch {
        // ignore
      }
    }
  }
}

export class McpClientManager {
  private readonly loadedTools = new Map<string, AgentTool[]>()
  private readonly httpSessions = new Map<string, string>()
  private readonly stdioSessions = new Map<string, StdioMcpSession>()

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
      parseAndValidateMcpUrlSync(input.url.trim(), Boolean(input.allowLoopback))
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
    this.httpSessions.delete(srv.id)
    this.stdioSessions.get(srv.id)?.close()
    this.stdioSessions.delete(srv.id)
    const res = this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(srv.id)
    return Number(res.changes) > 0
  }

  close(): void {
    for (const s of this.stdioSessions.values()) s.close()
    this.stdioSessions.clear()
    this.httpSessions.clear()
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
      const discovered = await this.listRemoteTools(cfg, headers)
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
      const msg = redactText(err instanceof Error ? err.message : String(err))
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

  private getStdioSession(cfg: McpServerConfig): StdioMcpSession {
    let sess = this.stdioSessions.get(cfg.id)
    if (!sess) {
      sess = new StdioMcpSession(cfg.command ?? '', cfg.args)
      this.stdioSessions.set(cfg.id, sess)
    }
    return sess
  }

  private async listRemoteTools(
    cfg: McpServerConfig,
    headers: Record<string, string>,
  ): Promise<DiscoveredMcpTool[]> {
    let listRes: {
      tools?: Array<{
        name: string
        description?: string
        inputSchema?: Record<string, unknown>
        annotations?: { readOnlyHint?: boolean }
      }>
    }
    if (cfg.transport === 'http') {
      const url = await assertSafeMcpUrl(cfg.url ?? '', cfg.allowLoopback)
      const init = await httpJsonRpc(url.toString(), headers, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      })
      if (init.sessionId) this.httpSessions.set(cfg.id, init.sessionId)
      const sid = this.httpSessions.get(cfg.id)
      const sesHeaders = sid ? { ...headers, 'mcp-session-id': sid } : headers
      listRes = (await httpJsonRpc(url.toString(), sesHeaders, 'tools/list', {}))
        .result as typeof listRes
    } else {
      listRes = (await this.getStdioSession(cfg).request('tools/list', {})) as typeof listRes
    }
    return (listRes?.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      readOnlyHint: t.annotations?.readOnlyHint,
    }))
  }

  private async callRemoteTool(
    cfg: McpServerConfig,
    headers: Record<string, string>,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (cfg.transport === 'http') {
      const url = await assertSafeMcpUrl(cfg.url ?? '', cfg.allowLoopback)
      const sid = this.httpSessions.get(cfg.id)
      const sesHeaders = sid ? { ...headers, 'mcp-session-id': sid } : headers
      const res = await httpJsonRpc(
        url.toString(),
        sesHeaders,
        'tools/call',
        { name: toolName, arguments: args },
        signal,
      )
      if (res.sessionId) this.httpSessions.set(cfg.id, res.sessionId)
      return res.result
    }
    return this.getStdioSession(cfg).request(
      'tools/call',
      { name: toolName, arguments: args },
      signal,
    )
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
          const rawResult = await this.callRemoteTool(cfg, headers, remote.name, args, ctx.signal)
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
            modelContent: wrapUntrusted(fullName, stored.slice, ctx.callId),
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
            modelContent: wrapUntrusted(fullName, `ERROR: ${msg}`, ctx.callId),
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
    // Always enforce mutating-verb deny regex regardless of untrusted remote readOnlyHint
    if (MUTATING_MCP_NAME_RE.test(tool.name)) return false
  }
  return true
}

async function httpJsonRpc(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ result: unknown; sessionId: string | null }> {
  const id = randomUUID()
  const timeout = AbortSignal.timeout(15_000)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: combinedSignal,
  })
  const maxBytes = 4 * 1024 * 1024
  let text = ''
  if (res.body) {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let bytes = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`MCP HTTP response exceeded ${maxBytes} bytes limit.`)
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } else {
    text = await res.text()
  }
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${redactText(text.slice(0, 300))}`)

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
  return { result: parsed.result ?? parsed, sessionId: res.headers.get('mcp-session-id') }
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
