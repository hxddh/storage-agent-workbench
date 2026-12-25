/**
 * StorageAgentCore — the headless, embeddable engine facade.
 *
 * Powers CLI/TUI, MCP Server, local HTTP/SSE RPC daemon, Web Workbench,
 * and Native Shell (`longbridge/nsh`) desktop clients through one unified API.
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
import { type AgentTool, createToolRegistry } from './kernel/tools.js'
import { ChangePlanEngine } from './plans/change-plan.js'
import { BatchJobEngine } from './plans/job-engine.js'
import { AuditLog } from './security/audit.js'
import { Vault } from './security/vault.js'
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
  readonly accounts: AccountRegistry
  readonly broker: CapabilityBroker
  readonly nativeAdmin: NativeCloudAdmin
  readonly artifacts: ArtifactWorkspace
  readonly playbooks: PlaybookStore
  readonly memory: TopologyMemoryStore
  readonly llmSettings: LlmSettingsStore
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
    this.accounts = new AccountRegistry(this.db, this.vault)
    this.broker = new CapabilityBroker(this.accounts, this.audit)
    this.nativeAdmin = new NativeCloudAdmin(this.accounts, this.audit)
    this.artifacts = new ArtifactWorkspace(options.dataDir)
    this.playbooks = new PlaybookStore(options.playbooksDir)
    this.memory = new TopologyMemoryStore(this.db)
    this.llmSettings = new LlmSettingsStore(this.db, this.vault)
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
    )
  }

  close(): void {
    this.watches.stopLoop()
    this.accounts.close()
    this.duckdb.close()
    this.db.close()
  }
}
