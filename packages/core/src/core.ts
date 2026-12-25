/**
 * StorageAgentCore — the headless, embeddable engine facade (`v48`).
 *
 * Powers CLI/TUI, MCP Server, Policy-Scoped MCP Client, local HTTP/SSE RPC daemon,
 * Web Workbench, and zero-dependency Native Shell (`longbridge/nsh`) desktop clients.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DuckDbEngine } from './analytics/duckdb.js'
import { AgentKernel } from './kernel/agent.js'
import { ArtifactWorkspace } from './kernel/artifacts.js'
import { LlmSettingsStore } from './kernel/llm-settings.js'
import { TopologyMemoryStore } from './kernel/memory.js'
import { PlaybookStore } from './kernel/playbooks.js'
import { TrajectoryRecorder } from './kernel/telemetry.js'
import { type AgentTool, createToolRegistry } from './kernel/tools.js'
import { McpClientManager } from './mcp/client.js'
import { ChangePlanEngine } from './plans/change-plan.js'
import { BatchJobEngine } from './plans/job-engine.js'
import { AuditLog } from './security/audit.js'
import { Vault } from './security/vault.js'
import { GlobalEventBus } from './server/event-bus.js'
import { NativeCloudAdmin } from './storage/admin-apis.js'
import { CapabilityBroker } from './storage/broker.js'
import { AccountRegistry } from './storage/registry.js'
import { WatchDaemon } from './watch/daemon.js'

export interface CoreOptions {
  dataDir: string
  masterKey?: Buffer
  useOsKeychain?: boolean
  playbooksDir?: string
}

export class StorageAgentCore {
  readonly db: DatabaseSync
  readonly vault: Vault
  readonly audit: AuditLog
  readonly events: GlobalEventBus
  readonly accounts: AccountRegistry
  readonly broker: CapabilityBroker
  readonly nativeAdmin: NativeCloudAdmin
  readonly artifacts: ArtifactWorkspace
  readonly playbooks: PlaybookStore
  readonly memory: TopologyMemoryStore
  readonly llmSettings: LlmSettingsStore
  readonly telemetry: TrajectoryRecorder
  readonly mcpClient: McpClientManager
  readonly duckdb: DuckDbEngine
  readonly plans: ChangePlanEngine
  readonly jobs: BatchJobEngine
  readonly watches: WatchDaemon
  readonly tools: AgentTool[]
  readonly kernel: AgentKernel

  constructor(readonly options: CoreOptions) {
    mkdirSync(options.dataDir, { recursive: true })
    this.db = new DatabaseSync(join(options.dataDir, 'storage-agent.db'))
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')

    this.vault = new Vault(options.dataDir, {
      masterKey: options.masterKey,
      useOsKeychain: options.useOsKeychain,
    })
    this.audit = new AuditLog(this.db)
    this.events = new GlobalEventBus()
    this.accounts = new AccountRegistry(this.db, this.vault)
    this.broker = new CapabilityBroker(this.accounts, this.audit)
    this.nativeAdmin = new NativeCloudAdmin(this.accounts, this.audit)
    this.artifacts = new ArtifactWorkspace(options.dataDir)
    this.playbooks = new PlaybookStore(options.playbooksDir, join(options.dataDir, 'skills'))
    this.memory = new TopologyMemoryStore(this.db)
    this.llmSettings = new LlmSettingsStore(this.db, this.vault)
    this.telemetry = new TrajectoryRecorder(this.db)
    this.mcpClient = new McpClientManager(this.db, this.vault, this.audit, this.artifacts)
    this.duckdb = new DuckDbEngine(this.broker, [
      this.artifacts.workspaceDir,
      this.artifacts.sessionsDir,
    ])
    this.plans = new ChangePlanEngine(this.db, this.broker, this.nativeAdmin)
    this.jobs = new BatchJobEngine(this.db, this.broker)
    this.watches = new WatchDaemon(this.db, this.broker, this.vault, this.memory, this.plans)
    this.tools = createToolRegistry({
      broker: this.broker,
      nativeAdmin: this.nativeAdmin,
      duckdb: this.duckdb,
      plans: this.plans,
      jobs: this.jobs,
      artifacts: this.artifacts,
      playbooks: this.playbooks,
    })
    this.kernel = new AgentKernel(
      this.db,
      this.tools,
      this.accounts,
      this.artifacts,
      this.playbooks,
      this.memory,
      this.telemetry,
    )

    // Wire WatchDaemon autonomous bounded read-only triage (zero mutations!)
    this.watches.setTriageHandler(async (alert) => {
      this.events.publish('watch_alert', {
        alertId: alert.id,
        watchName: alert.watchName,
        severity: alert.severity,
        title: alert.title,
        bucket: alert.bucket,
      })
      const clients = this.llmSettings.resolveClients()
      const llm = clients?.fast ?? clients?.primary
      if (!llm) return null
      const sess = this.kernel.createSession(`Auto-Triage: ${alert.title.slice(0, 70)}`)
      const res = await this.kernel.runTurn({
        sessionId: sess.id,
        prompt: [
          `Autonomous read-only incident triage for watch "${alert.watchName}".`,
          `Alert (${alert.severity.toUpperCase()}): ${alert.title}`,
          `Bucket: ${alert.bucket ?? '(multiple)'} | Account ID: ${alert.accountId}`,
          `Details: ${alert.body}`,
          'Run read-only diagnostics (e.g. access_live, change_forensics, bucket policies) and return a concise root-cause brief with recommended next steps. Do NOT call plan_change.',
        ].join('\n'),
        llm,
        maxSteps: 6,
        isChild: true,
      })
      return { brief: res.answer || 'No additional findings.', sessionId: sess.id }
    })
  }

  /** Sync all enabled Policy-Scoped external MCP servers and register their tools into the kernel. */
  async syncExternalMcpTools(): Promise<{
    synced: number
    tools: string[]
    errors: Record<string, string>
  }> {
    const res = await this.mcpClient.syncAll()
    this.kernel.setExternalTools(this.mcpClient.getAgentTools())
    this.events.publish('mcp_sync', { synced: res.synced, toolsCount: res.tools.length })
    return res
  }

  /**
   * Atomically rotate the Vault master key and re-encrypt all sealed secrets across
   * accounts, LLM settings (+ fallback keys), watch webhook channels, and external MCP servers.
   */
  rotateVaultKey(): {
    rotatedAt: string
    backend: string
    reencryptedCount: number
    keyFingerprint: string
  } {
    const result = this.vault.rotateKey((reencrypt) => {
      let count = 0
      this.db.exec('BEGIN IMMEDIATE')
      try {
        // 1. accounts (secret_ref, session_ref)
        const accts = this.db
          .prepare('SELECT id, secret_ref, session_ref FROM accounts')
          .all() as Array<{ id: string; secret_ref: string | null; session_ref: string | null }>
        for (const a of accts) {
          const nextSec = a.secret_ref ? reencrypt(a.secret_ref) : null
          const nextSes = a.session_ref ? reencrypt(a.session_ref) : null
          if (a.secret_ref) count++
          if (a.session_ref) count++
          if (a.secret_ref || a.session_ref) {
            this.db
              .prepare('UPDATE accounts SET secret_ref = ?, session_ref = ? WHERE id = ?')
              .run(nextSec, nextSes, a.id)
          }
        }

        // 2. llm_settings (api_key_ref, fallback_json)
        const llms = this.db
          .prepare('SELECT id, api_key_ref, fallback_json FROM llm_settings')
          .all() as Array<{ id: string; api_key_ref: string | null; fallback_json: string | null }>
        for (const l of llms) {
          const nextKey = l.api_key_ref ? reencrypt(l.api_key_ref) : null
          if (l.api_key_ref) count++
          let nextFb = l.fallback_json
          if (l.fallback_json) {
            const arr = JSON.parse(l.fallback_json) as Array<Record<string, unknown>>
            for (const item of arr) {
              if (typeof item.apiKeyRef === 'string' && item.apiKeyRef) {
                item.apiKeyRef = reencrypt(item.apiKeyRef)
                count++
              }
            }
            nextFb = JSON.stringify(arr)
          }
          this.db
            .prepare('UPDATE llm_settings SET api_key_ref = ?, fallback_json = ? WHERE id = ?')
            .run(nextKey, nextFb, l.id)
        }

        // 3. watch_channels (signing_secret_ref)
        try {
          const chs = this.db
            .prepare(
              'SELECT id, signing_secret_ref FROM watch_channels WHERE signing_secret_ref IS NOT NULL',
            )
            .all() as Array<{ id: string; signing_secret_ref: string }>
          for (const c of chs) {
            this.db
              .prepare('UPDATE watch_channels SET signing_secret_ref = ? WHERE id = ?')
              .run(reencrypt(c.signing_secret_ref), c.id)
            count++
          }
        } catch {
          // table optional
        }

        // 4. mcp_servers (headers_secret_ref)
        try {
          const mcps = this.db
            .prepare(
              'SELECT id, headers_secret_ref FROM mcp_servers WHERE headers_secret_ref IS NOT NULL',
            )
            .all() as Array<{ id: string; headers_secret_ref: string }>
          for (const m of mcps) {
            this.db
              .prepare('UPDATE mcp_servers SET headers_secret_ref = ? WHERE id = ?')
              .run(reencrypt(m.headers_secret_ref), m.id)
            count++
          }
        } catch {
          // table optional
        }

        this.db.exec('COMMIT')
        return count
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    })

    this.audit.record({
      sessionId: 'vault',
      accountId: null,
      risk: 'L2',
      actor: 'user',
      action: 'vault:rotate_key',
      target: result.keyFingerprint,
      outcome: 'ok',
      detail: `Rotated Vault master key (${result.backend}), re-encrypted ${result.reencryptedCount} secrets`,
    })
    this.events.publish('vault_rotated', result)
    return result
  }

  close(): void {
    this.watches.stopLoop()
    this.accounts.close()
    this.duckdb.close()
    this.db.close()
  }
}
