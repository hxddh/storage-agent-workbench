/** The agent's tools. Reads run at once; the only cloud write is a proposal a person approves. */
import { type ToolSet, tool } from 'ai'
import { z } from 'zod'
import { applyChange, type ChangeView, changeView, rejectChange } from '../change/kernel.js'
import { getChange } from '../change/store.js'
import type { PermissionGate } from '../safety/policy.js'
import { listSkillSummaries, loadSkill } from '../state/skills.js'
import { allowLocalPath, readLocalFile } from './files.js'
import { INSPECT_DESCRIPTION, inspectShape, inspectStorage } from './inspect.js'
import { toolText } from './output.js'
import {
  changeForModel,
  PROPOSE_DESCRIPTION,
  PROPOSE_GOAL_DESCRIPTION,
  propose,
  proposeGoalFrom,
  proposeGoalShape,
  proposeShape,
} from './propose.js'

/** Long copies keep running; the model gets their progress instead of waiting for the end. */
const WAIT_FOR_RESULT_MS = 60_000

export interface ToolRuntimeContext {
  cwd: string
  gate: PermissionGate
  signal?: AbortSignal
  /** The connection that is meant when a call names none. */
  connection?: string
  /** The change as the person sees it, with a new share link if there is one. */
  onChange?: (change: ChangeView) => void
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

export function buildCoreTools(ctx: ToolRuntimeContext): ToolSet {
  const readOnly = !ctx.onSpawnSubagent
  const askRead = (folder: string, path: string) => ctx.gate.askRead(folder, path)
  const tools: ToolSet = {
    inspect_storage: tool({
      description: INSPECT_DESCRIPTION,
      inputSchema: z.object(inspectShape),
      execute: async (input, { abortSignal }) => {
        ctx.gate.assertAllowed('inspect_storage', input, ctx.cwd)
        return toolText(
          await inspectStorage(input, {
            cwd: ctx.cwd,
            connection: ctx.connection,
            signal: abortSignal ?? ctx.signal,
            askRead,
          }),
        )
      },
    }),
    read_file: tool({
      description: 'Read a local text file, or list a local directory.',
      inputSchema: z.object({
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
      inputSchema: z.object({ name: z.string().optional() }),
      execute: async ({ name }) => skillText(ctx.cwd, name),
    }),
  }
  if (readOnly) return tools

  /** Shows the proposal to the person and carries out what they decide. */
  const decide = async (proposed: ChangeView): Promise<string> => {
    ctx.onChange?.(proposed)
    const { answer, drop } = await ctx.gate.askChange(proposed)
    if (answer === 'later') {
      return toolText({
        ...changeForModel(proposed),
        next: 'Not applied. It waits in Changes for a person to review.',
      })
    }
    if (answer === 'no') {
      // It may have been decided elsewhere (another window, the CLI) while the question was open.
      if (getChange(proposed.id)?.status === 'pending') rejectChange(proposed.id)
      const now = changeView(getChange(proposed.id)!)
      ctx.onChange?.(now)
      return toolText({
        ...changeForModel(now),
        next:
          now.status === 'rejected'
            ? 'The person declined. Do not propose it again unless they ask.'
            : 'Decided elsewhere.',
      })
    }
    const current = getChange(proposed.id)!
    if (current.status !== 'pending') {
      return toolText({ ...changeForModel(changeView(current)), next: 'Decided elsewhere.' })
    }
    const work = applyChange(proposed.id, { confirmed: true, drop })
    let timer: NodeJS.Timeout | undefined
    const done = await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), WAIT_FOR_RESULT_MS)
      }),
    ]).finally(() => clearTimeout(timer))
    if (!done) {
      void work.then((c) => ctx.onChange?.(changeView(c))).catch(() => {})
      return toolText({
        ...changeForModel(changeView(getChange(proposed.id)!)),
        next: 'Still running. Check later with inspect_storage changes.',
      })
    }
    const view = changeView(done)
    ctx.onChange?.(view)
    return toolText(changeForModel(view))
  }

  tools.propose_change = tool({
    description: PROPOSE_DESCRIPTION,
    inputSchema: z.object(proposeShape),
    execute: async (input, { abortSignal }) => {
      ctx.gate.assertAllowed('propose_change', input)
      return decide(await propose(input, 'agent', abortSignal ?? ctx.signal, ctx.connection))
    },
  })
  tools.propose_goal = tool({
    description: PROPOSE_GOAL_DESCRIPTION,
    inputSchema: z.object(proposeGoalShape),
    execute: async (input) => {
      ctx.gate.assertAllowed('propose_goal', input)
      return decide(proposeGoalFrom(input, 'agent'))
    },
  })
  const spawn = ctx.onSpawnSubagent!
  tools.spawn_agent = tool({
    description:
      'Run an independent read-only investigation in its own context, e.g. one per bucket. Call several at once to run them in parallel. It cannot propose changes.',
    inputSchema: z.object({
      role: z.string().describe('Short label, e.g. "bucket-auditor"'),
      prompt: z.string().describe('Complete task and what to report back'),
    }),
    execute: async (input) => spawn(input),
  })
  return { ...ctx.extraTools, ...tools }
}
