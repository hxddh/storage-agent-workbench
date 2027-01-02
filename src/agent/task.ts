/**
 * One matter, one task: what is to be reached, its steps, and the change it waits for. It is kept with
 * the conversation, so the agent goes on where it was after a long change or after the window was closed.
 */
import { z } from 'zod'
import { getChange } from '../change/store.js'
import type { SessionData } from '../state/files.js'
import { toolArgs } from '../tools/args.js'

export const taskArgs = toolArgs({
  goal: z.string().min(1).max(500).describe('What the person wants in the end, in their language'),
  steps: z
    .array(
      toolArgs({
        what: z.string().min(1).max(300),
        state: z.enum(['todo', 'doing', 'done', 'blocked']),
      }),
    )
    .min(1)
    .max(30),
  result: z
    .string()
    .max(2000)
    .optional()
    .describe('Only when the task is over: what was reached and what was not'),
})
export type AgentTask = z.infer<typeof taskArgs>

export const TASK_DESCRIPTION = `Keep the steps of work that takes more than one change or more than a few reads. The person sees them, and you find them again after a long wait or a restart. Send the whole list each time something in it changes: one step "doing", finished ones "done", and "blocked" with the reason in its text when it cannot go on. The last steps are always to check that the change had its effect and to report. Do not use it for a question that one or two reads answer.`

const RUNNING = ['pending', 'applying']

/** The change this conversation waits for, and whether it is over. */
function awaited(session: SessionData) {
  const change = session.waiting ? getChange(session.waiting) : null
  return change ? { change, over: !RUNNING.includes(change.status) } : null
}

const isOpen = (task?: AgentTask) =>
  Boolean(task && !task.result && task.steps.some((s) => s.state !== 'done'))

export interface Resume {
  /** There is something to go on with now. */
  ready: boolean
  changeId?: string
}

/** Whether an idle conversation has unfinished work. */
export function resumeOf(session: SessionData): Resume | undefined {
  const wait = awaited(session)
  if (wait) return { ready: wait.over, changeId: wait.change.id }
  return isOpen(session.task) ? { ready: true } : undefined
}

/** How a message starts that no person typed. */
export const GOES_ON = '[The task goes on]'

export function resumePrompt(session: SessionData): string {
  const wait = awaited(session)
  return [
    GOES_ON,
    ...(wait
      ? [
          `Change ${wait.change.id} (${JSON.stringify(wait.change.title)}) is now ${wait.change.status}. Read its result with inspect_storage changes.`,
        ]
      : []),
    wait?.change.status === 'rejected' || wait?.change.status === 'expired'
      ? 'It was not applied. Say what stays open. Do not propose the same again unless the person asks.'
      : 'Go on from where you were: check what was done, do the next step and report. Do not repeat what is done.',
  ].join('\n')
}

/** For the system prompt: the model must not lose it when older messages are summarised. */
export function taskText(session: SessionData): string {
  const { task } = session
  const wait = awaited(session)
  return [
    ...(task && isOpen(task)
      ? [
          '## The task you are working on',
          `Goal: ${task.goal}`,
          ...task.steps.map((s, i) => `${i + 1}. [${s.state}] ${s.what}`),
          'If the person now asks for something else, do that.',
        ]
      : []),
    ...(wait
      ? [
          `Change ${wait.change.id}, which you proposed in this conversation, is now ${wait.change.status}.`,
        ]
      : []),
  ].join('\n')
}
