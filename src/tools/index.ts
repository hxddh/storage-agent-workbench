/** The agent's tools. Reads run at once; the only cloud write is a proposal a person approves. */
import { type ToolSet, tool } from 'ai'
import { z } from 'zod'
import { type AgentTask, TASK_DESCRIPTION, taskArgs } from '../agent/task.js'
import { applyChange, type ChangeView, changeView, rejectChange } from '../change/kernel.js'
import { getChange } from '../change/store.js'
import { type PermissionGate, WIDE } from '../safety/policy.js'
import { redactSecrets } from '../safety/redact.js'
import { listSkillSummaries, loadSkill } from '../state/skills.js'
import { toolArgs } from './args.js'
import { allowLocalPath, readLocalFile } from './files.js'
import { INSPECT_DESCRIPTION, inspectArgs, inspectStorage } from './inspect.js'
import { toolText } from './output.js'
import {
  changeForModel,
  draftForModel,
  PROPOSE_DESCRIPTION,
  PROPOSE_GOAL_DESCRIPTION,
  propose,
  proposeArgs,
  proposeGoalArgs,
  proposeGoalFrom,
} from './propose.js'

/** How often it is checked whether the person wrote something while a change runs. */
const LOOK_EVERY_MS = 500

export interface ToolRuntimeContext {
  cwd: string
  gate: PermissionGate
  signal?: AbortSignal
  /** The connection that is meant when a call names none. */
  connection?: string
  /** The change as the person sees it, with a new share link if there is one. */
  onChange?: (change: ChangeView) => void
  /** The steps of the task, whenever the model changes them. */
  onTask?: (task: AgentTask) => void
  /** Names a change whose end this conversation waits for, and takes that back once it is known. */
  onWaiting?: (changeId: string | undefined) => void
  /** Whether the person wrote something that the model has not seen. */
  hasSteer?: () => boolean
  /** Absent for subagents: they only read. */
  onSpawnSubagent?: (task: { role: string; prompt: string }) => Promise<string>
  extraTools?: ToolSet
}

export function skillText(cwd: string, name?: string): string {
  if (!name?.trim()) {
    return toolText(listSkillSummaries(cwd).map(({ name, description }) => ({ name, description })))
  }
  const skill = loadSkill(cwd, name.trim())
  if (!skill) throw new Error(`Skill "${name}" not found.`)
  return `# Skill: ${skill.name}\n${skill.description}\n\n${skill.body}`
}

/** The words of an error go to the model and into the saved session, as results do. */
function withoutSecrets(tools: ToolSet): ToolSet {
  const safe = (t: ToolSet[string]): ToolSet[string] => {
    const run = t.execute
    if (!run) return t
    return {
      ...t,
      execute: async (...args: Parameters<typeof run>) => {
        try {
          return await run(...args)
        } catch (err) {
          const words = err instanceof Error ? err.message : String(err)
          const clean = redactSecrets(words)
          throw clean === words ? err : new Error(clean)
        }
      },
    }
  }
  return Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, safe(t)]))
}

export function buildCoreTools(ctx: ToolRuntimeContext): ToolSet {
  const readOnly = !ctx.onSpawnSubagent
  const askRead = (folder: string, path: string) => ctx.gate.askRead(folder, path)
  const tools: ToolSet = {
    inspect_storage: tool({
      description: INSPECT_DESCRIPTION,
      inputSchema: inspectArgs,
      execute: async (input, { abortSignal }) => {
        // These are about every connection when they name none.
        const asked =
          WIDE.includes(input.operation) || !ctx.connection ? {} : { connection: ctx.connection }
        await ctx.gate.learnAccounts()
        ctx.gate.assertAllowed(
          'inspect_storage',
          input.connection ? input : { ...input, ...asked },
          ctx.cwd,
        )
        return toolText(
          await inspectStorage(input, {
            cwd: ctx.cwd,
            connection: ctx.connection,
            signal: abortSignal ?? ctx.signal,
            askRead,
            filter: ctx.gate.bucketFilter,
          }),
          input.offset,
        )
      },
    }),
    read_file: tool({
      description: 'Read a local text file, or list a local directory.',
      inputSchema: toolArgs({
        path: z.string(),
        offset: z.number().int().min(1).optional().describe('First line, 1-based'),
        limit: z.number().int().min(1).max(1000).optional().describe('Default 250 lines'),
      }),
      execute: async (input) => {
        ctx.gate.assertAllowed('read_file', input, ctx.cwd)
        await allowLocalPath(ctx.cwd, input.path, askRead)
        return toolText(readLocalFile({ cwd: ctx.cwd, ...input }))
      },
    }),
    load_skill: tool({
      description: 'Load expert instructions for a storage topic. Without a name, lists them.',
      inputSchema: toolArgs({ name: z.string().optional() }),
      execute: async ({ name }) => skillText(ctx.cwd, name),
    }),
  }
  if (readOnly) return withoutSecrets(tools)

  /** Shows the proposal to the person and carries out what they decide. */
  const decide = async (proposed: ChangeView, leftOut = {}): Promise<string> => {
    ctx.onChange?.(proposed)
    ctx.onWaiting?.(proposed.id)
    const { answer, drop } = await ctx.gate.askChange(proposed)
    // Nobody reads an answer that comes after the turn was stopped.
    const known = () => {
      if (!ctx.signal?.aborted) ctx.onWaiting?.(undefined)
    }
    if (answer === 'later') {
      return toolText({
        ...leftOut,
        ...changeForModel(proposed),
        next: 'Not applied. It waits in Changes for a person to review. Say so and stop here: you are called again when it is decided.',
      })
    }
    if (answer === 'no') {
      known()
      // It may have been decided elsewhere (another window, the CLI) while the question was open.
      if (getChange(proposed.id)?.status === 'pending') rejectChange(proposed.id)
      const now = changeView(getChange(proposed.id)!)
      ctx.onChange?.(now)
      return toolText({
        ...leftOut,
        ...changeForModel(now),
        next:
          now.status === 'rejected'
            ? 'The person declined. Do not propose it again unless they ask.'
            : 'Decided elsewhere.',
      })
    }
    const current = getChange(proposed.id)!
    if (current.status !== 'pending') {
      known()
      return toolText({
        ...leftOut,
        ...changeForModel(changeView(current)),
        next: 'Decided elsewhere.',
      })
    }
    const work = applyChange(proposed.id, { confirmed: true, drop })
    ctx.onChange?.(changeView(getChange(proposed.id)!))
    let timer: NodeJS.Timeout | undefined
    const done = await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setInterval(() => {
          if (ctx.hasSteer?.() || ctx.signal?.aborted) resolve(null)
        }, LOOK_EVERY_MS)
      }),
    ]).finally(() => clearInterval(timer))
    if (!done) {
      void work.then((c) => ctx.onChange?.(changeView(c))).catch(() => {})
      return toolText({
        ...leftOut,
        ...changeForModel(changeView(getChange(proposed.id)!)),
        next: 'Still running. The person wrote something meanwhile: answer that. You are called again when the change is done.',
      })
    }
    known()
    const view = changeView(done)
    ctx.onChange?.(view)
    return toolText({ ...leftOut, ...changeForModel(view) })
  }

  tools.propose_change = tool({
    description: PROPOSE_DESCRIPTION,
    inputSchema: proposeArgs,
    execute: async (input, { abortSignal }) => {
      await ctx.gate.learnAccounts()
      const { change, leftOut } = await propose(input, 'agent', {
        signal: abortSignal ?? ctx.signal,
        current: ctx.connection,
        allow: (steps) => ctx.gate.assertAllowed('propose_change', steps),
        filter: ctx.gate.bucketFilter('query'),
      })
      if (input.draft) return toolText({ ...leftOut, ...draftForModel(change) })
      return decide(change, leftOut)
    },
  })
  tools.propose_goal = tool({
    description: PROPOSE_GOAL_DESCRIPTION,
    inputSchema: proposeGoalArgs,
    execute: async (input) => {
      ctx.gate.assertAllowed('propose_goal', input)
      const change = proposeGoalFrom(input, 'agent')
      return input.draft ? toolText(draftForModel(change)) : decide(change)
    },
  })
  if (ctx.onTask) {
    tools.task = tool({
      description: TASK_DESCRIPTION,
      inputSchema: taskArgs,
      execute: async (task) => {
        ctx.onTask!(task)
        return toolText({ saved: true })
      },
    })
  }
  const spawn = ctx.onSpawnSubagent!
  tools.spawn_agent = tool({
    description:
      'Run an independent read-only investigation in its own context, e.g. one per bucket. Call several at once to run them in parallel. It cannot propose changes.',
    inputSchema: toolArgs({
      role: z.string().describe('Short label, e.g. "bucket-auditor"'),
      prompt: z.string().describe('Complete task and what to report back'),
    }),
    execute: async (input) => spawn(input),
  })
  return withoutSecrets({ ...ctx.extraTools, ...tools })
}
