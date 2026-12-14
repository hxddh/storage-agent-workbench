/**
 * The durable base the engine and the task list share.
 *
 * pi owns the durable loop: storage, resume, steering, abort, compaction and
 * tool tasks. This opens it once, installs the one extension, and answers the
 * questions both sides ask: which conversation, which entries, which model.
 * Nothing that decides a run's behaviour is kept here in memory; the
 * extension rebuilds what it needs from the entries.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { NodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import type { createModels } from '@earendil-works/pi-ai'
import {
  type Conversation,
  type Cursor,
  createRegistry,
  defineExtension,
  type EntryRecord,
  Harness,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search'
import type { AppEvent, TaskModel, TaskSummary, UiEntry } from '@shared/contract'
import type { AppDb } from '../db'
import type { Providers } from '../providers'
import type { Vault } from '../security/vault'
import type { Settings } from '../settings'
import { formatSkill } from '../skills'
import { createTools } from '../tools'
import { createMcpManager, type McpManager } from '../tools/mcp-client'
import { pieceFor, type ToolDeps } from '../tools/policy'
import { Workspace } from '../workspace'
import { buildDigest, createAgent } from './agent'
import { mapEntries } from './project'
import { type ScheduleHost, scheduleTask } from './schedules'

export const CONTEXT = BACKGROUND_CONTEXT

export interface RuntimeDirs {
  task: (conversationId: string) => string
  datasets: (conversationId: string) => string
  userDatasets: string
  uploads: (conversationId: string) => string
  /** The agent's folder across tasks. */
  workspace: string
  /** Bundled skills written out at launch, so `more` reads them like any file. */
  bundledSkills: string
}

export type RunOutcome = 'answered' | 'failed' | 'stopped'

export interface RuntimeDeps {
  db: AppDb
  providers: Providers
  settings: Settings
  vault: Vault
  models: ReturnType<typeof createModels>
  dirs: RuntimeDirs
  emit: (event: AppEvent) => void
  /** A run settled; the shell decides whether to notify. */
  settled?: (task: TaskSummary, outcome: RunOutcome) => void
  /** How many tasks are running, for the dock and taskbar. */
  working?: (count: number) => void
}

export function runtimeDirs(dataDir: string): RuntimeDirs {
  return {
    task: (conversationId) => join(dataDir, 'tasks', conversationId),
    datasets: (conversationId) => join(dataDir, 'tasks', conversationId, 'datasets'),
    userDatasets: join(dataDir, 'workspace', 'data'),
    uploads: (conversationId) => join(dataDir, 'tasks', conversationId, 'uploads'),
    workspace: join(dataDir, 'workspace'),
    bundledSkills: join(dataDir, 'bundled-skills'),
  }
}

export function parseTaskModel(raw: string | null | undefined): TaskModel | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<TaskModel>
    if (
      typeof value.modelId !== 'string' ||
      !value.modelId.trim() ||
      !['anthropic', 'openai', 'compatible'].includes(String(value.provider)) ||
      !['off', 'low', 'medium', 'high'].includes(String(value.thinking))
    )
      return null
    return {
      provider: value.provider as TaskModel['provider'],
      modelId: value.modelId.slice(0, 160),
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl.slice(0, 300) : null,
      thinking: value.thinking as TaskModel['thinking'],
      ...(typeof value.contextWindow === 'number' && value.contextWindow > 0
        ? { contextWindow: Math.min(Math.round(value.contextWindow), 10_000_000) }
        : {}),
    }
  } catch {
    return null
  }
}

export class Runtime {
  /** Tasks whose last run failed; the sidebar marks them. */
  readonly failed = new Set<string>()
  /** The context window, in tokens, of the model each task last ran with. */
  readonly windows = new Map<string, number>()
  /** What runs a schedule when pi says it is due; wired once the engine exists. */
  scheduleHost: ScheduleHost | null = null
  /** The one registered definition of a schedule's durable timer. */
  scheduleTask!: ReturnType<typeof scheduleTask>
  /** External MCP servers and their discovered tools; null before connect. */
  mcp: McpManager | null = null
  private digest = ''

  private constructor(
    readonly deps: RuntimeDeps,
    readonly pi: Harness,
    readonly tools: ToolDeps,
    readonly registry: ToolRegistration[],
  ) {}

  static async open(database: NodeSqliteDatabase, deps: RuntimeDeps): Promise<Runtime> {
    const storage = await SqliteStorage.open(database, { prefix: 'pi_' })
    const tools: ToolDeps = {
      db: deps.db,
      providers: deps.providers,
      taskDir: deps.dirs.task,
      datasetsDir: deps.dirs.datasets,
      userDatasetsDir: deps.dirs.userDatasets,
      uploadsDir: deps.dirs.uploads,
      workspace: new Workspace(deps.dirs.workspace),
      bundledSkillsDir: deps.dirs.bundledSkills,
      piece: (conversationId) =>
        pieceFor(runtime?.windows.get(conversationId) ?? deps.settings.get().model?.contextWindow),
      lang: () => deps.settings.get().language,
      settings: deps.settings,
    }
    // Bundled skills as files, so `more` reads any stretch of one like any other file.
    mkdirSync(deps.dirs.bundledSkills, { recursive: true })
    for (const skill of tools.workspace?.skills.bundled() ?? [])
      writeFileSync(join(deps.dirs.bundledSkills, `${skill.name}.md`), formatSkill(skill), 'utf8')
    const list = createTools(tools)
    let runtime: Runtime | null = null
    const timer = scheduleTask(() => runtime?.scheduleHost ?? null)
    const registry = createRegistry()
    registry.install(
      createAgent(
        tools,
        {
          digest: () => runtime?.digest ?? '',
          language: () => deps.settings.get().language,
        },
        list,
        [timer],
      ),
    )
    // Deferred tools (and any external ones servers add) are found through
    // `tool_search` instead of being described up front — a small window
    // spends its context on the work, not on the catalogue.
    registry.install(createToolSearchExtension() as never)
    const pi = await Harness.open(
      storage,
      {
        models: () => deps.models,
        registry,
        // Cache the stable prompt prefix where the provider supports it.
        settings: { stream: { cacheRetention: 'short' } },
      },
      CONTEXT,
    )
    runtime = new Runtime(deps, pi, tools, list)
    // External MCP servers: connect, discover, and install their tools as
    // deferred tools in this extension, so `tool_search` finds them like any
    // other. Connection is best-effort at launch; Settings reports failures.
    const mcp = createMcpManager()
    runtime.mcp = mcp
    void mcp
      .start(tools)
      .then(async () => {
        const discovered = mcp.tools()
        if (discovered.length === 0) return
        registry.install(
          defineExtension({
            name: 'external-mcp',
            tools: discovered,
          }) as never,
        )
        await runtime!.refreshDigest()
      })
      .catch(() => undefined)
    runtime.scheduleTask = timer
    tools.entries = (id) => runtime!.entries(id)
    // The vault stays closed at launch: on macOS it can prompt for Keychain
    // access, which belongs to the first model run. The digest is one query.
    await runtime.refreshDigest()
    return runtime
  }

  async refreshDigest(): Promise<void> {
    this.digest = await buildDigest(this.tools)
  }

  async conversation(id: string): Promise<Conversation | null> {
    try {
      return (await this.pi.conversation(id as never, CONTEXT)) ?? null
    } catch {
      return null
    }
  }

  async require(id: string): Promise<Conversation> {
    const conversation = await this.conversation(id)
    if (!conversation) throw new Error('Task not found.')
    return conversation
  }

  /** The conversation's durable entries; the source of every run's ledger. */
  async records(id: string): Promise<readonly EntryRecord[] | null> {
    const conversation = await this.conversation(id)
    if (!conversation) return null
    const out: EntryRecord[] = []
    let cursor: Cursor | undefined
    do {
      const page = await conversation.entries({ order: 'ascending' }, 1000, cursor, CONTEXT)
      out.push(...page.items)
      cursor = page.next
    } while (cursor)
    return out
  }

  async entries(id: string): Promise<UiEntry[]> {
    return mapEntries((await this.records(id)) ?? [])
  }

  /** The model this task runs with: its own choice, or the one in Settings. */
  async taskModel(id: string): Promise<TaskModel | null> {
    return parseTaskModel((await this.deps.db.getTaskMeta(id))?.model_json)
  }

  /** Append an entry the model does not answer: a notice. */
  async write(
    conversation: Conversation,
    kind: string,
    data: unknown,
    model?: { role: 'user'; content: string; timestamp: number }[],
  ): Promise<void> {
    await conversation.submit(
      {
        type: 'write',
        entry: { kind, data: data as never, ...(model ? { model: model as never } : {}) },
      },
      CONTEXT,
    )
  }

  async close(): Promise<void> {
    await this.pi.close(CONTEXT)
  }
}
