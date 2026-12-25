/**
 * StorageAgentCore — the headless, embeddable engine facade.
 *
 * Powers CLI/TUI, MCP Server, local HTTP/SSE RPC daemon, Web Workbench,
 * and future native clients (e.g. NSH) through one unified API.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DuckDbEngine } from './analytics/duckdb'
import { AgentKernel } from './kernel/agent'
import { ArtifactWorkspace } from './kernel/artifacts'
import { PlaybookStore } from './kernel/playbooks'
import { type AgentTool, createToolRegistry } from './kernel/tools'
import { ChangePlanEngine } from './plans/change-plan'
import { BatchJobEngine } from './plans/job-engine'
import { AuditLog } from './security/audit'
import { Vault } from './security/vault'
import { NativeCloudAdmin } from './storage/admin-apis'
import { CapabilityBroker } from './storage/broker'
import { AccountRegistry } from './storage/registry'
import { WatchDaemon } from './watch/daemon'

export interface CoreOptions {
  dataDir: string
  masterKey?: Buffer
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

    this.vault = new Vault(options.dataDir, options.masterKey)
    this.audit = new AuditLog(this.db)
    this.accounts = new AccountRegistry(this.db, this.vault)
    this.broker = new CapabilityBroker(this.accounts, this.audit)
    this.nativeAdmin = new NativeCloudAdmin(this.accounts, this.audit)
    this.artifacts = new ArtifactWorkspace(options.dataDir)
    this.playbooks = new PlaybookStore(options.playbooksDir)
    this.duckdb = new DuckDbEngine(this.broker, [
      this.artifacts.workspaceDir,
      this.artifacts.sessionsDir,
    ])
    this.plans = new ChangePlanEngine(this.db, this.broker)
    this.jobs = new BatchJobEngine(this.db, this.broker)
    this.watches = new WatchDaemon(this.db, this.broker, this.vault)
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
    )
  }

  close(): void {
    this.watches.stopLoop()
    this.accounts.close()
    this.duckdb.close()
    this.db.close()
  }
}
