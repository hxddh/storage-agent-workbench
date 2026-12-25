/**
 * StorageAgentCore — Pure Agent-Native Headless Engine Facade (`v52.0.0`).
 *
 * Zero dead workbench daemons. Powers CLI/TUI, MCP Server, Policy-Scoped MCP Client,
 * minimal HTTP+SSE Agent Runtime, Generative Web Canvas, and ultra-thin NSH Desktop Shell.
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
  readonly tools: AgentTool[]
  readonly kernel: AgentKernel

  constructor(readonly options: CoreOptions) {
    mkdirSync(options.dataDir, { recursive: true })
    this.db = new DatabaseSync(join(options.dataDir, 'storage-agent.db'))
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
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
    // Only allow the shared workspace root globally; per-session evidence dirs are scoped per query.
    this.duckdb = new DuckDbEngine(this.broker, [this.artifacts.workspaceDir])
    this.plans = new ChangePlanEngine(this.db, this.broker, this.nativeAdmin)
    this.jobs = new BatchJobEngine(this.db, this.broker)
    this.tools = createToolRegistry({
      broker: this.broker,
      nativeAdmin: this.nativeAdmin,
      duckdb: this.duckdb,
      plans: this.plans,
      jobs: this.jobs,
      artifacts: this.artifacts,
      playbooks: this.playbooks,
      memory: this.memory,
      events: this.events,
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

  /** Atomically rotate the Vault master key and re-encrypt all sealed secrets. */
  rotateVaultKey(): {
    rotatedAt: string
    backend: string
    reencryptedCount: number
    keyFingerprint: string
  } {
    const result = this.vault.rotateKey((reencrypt, persistKey) => {
      let count = 0
      this.db.exec('BEGIN IMMEDIATE')
      try {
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

        try {
          const mcps = this.db
            .prepare('SELECT id, headers_sealed FROM mcp_servers WHERE headers_sealed IS NOT NULL')
            .all() as Array<{ id: string; headers_sealed: string }>
          for (const m of mcps) {
            this.db
              .prepare('UPDATE mcp_servers SET headers_sealed = ? WHERE id = ?')
              .run(reencrypt(m.headers_sealed), m.id)
            count++
          }
        } catch {
          // table optional
        }

        // Persist the rotated key atomically BEFORE committing SQLite so any key-write
        // failure triggers a clean DB rollback without losing secret decryptability.
        persistKey()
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
    this.kernel.cancelAllTurns()
    this.mcpClient.close()
    this.accounts.close()
    this.duckdb.close()
    this.db.close()
  }
}
