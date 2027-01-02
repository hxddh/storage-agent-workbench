/** Runs one task of the exam with a model and says what came of it. */
import { vi } from 'vitest'
import { runAgentTurn } from '../../src/agent/loop.js'
import type { ResolvedModel } from '../../src/agent/model.js'
import { getChange } from '../../src/change/store.js'
import { refreshOverview } from '../../src/goals/overview.js'
import { PermissionGate } from '../../src/safety/policy.js'
import { createSession } from '../../src/state/files.js'
import { Account } from '../helpers/account.js'
import { freshHome } from '../helpers/home.js'
import { fill, type Outcome, type Task } from './tasks.js'

export interface Result {
  id: string
  problems: string[]
  toolCalls: number
  tokens: number
  seconds: number
  asked: number
  told: string
}

export async function sit(
  task: Task,
  modelFor: (message: number) => ResolvedModel,
  timeoutMs = 300_000,
): Promise<Result> {
  const env = freshHome()
  const cloud = new Account()
  const asked: string[] = []
  const told: string[] = []
  const spent = { toolCalls: 0, tokens: 0 }
  const start = performance.now()
  const result = (problems: string[]): Result => ({
    id: task.id,
    problems,
    ...spent,
    seconds: Math.round((performance.now() - start) / 100) / 10,
    asked: asked.length,
    told: told.join('\n'),
  })
  try {
    cloud.connect('prod')
    fill(cloud)
    await task.prepare?.(cloud)
    cloud.writes.length = 0
    // As after the first page was open for a moment.
    await refreshOverview({ everything: true })
    const session = createSession(env.home)
    const gate = new PermissionGate('default', async (req) => {
      if (!req.change) return 'deny'
      asked.push(req.change.id)
      return task.decides === 'no' ? 'deny' : 'allow-once'
    })
    for (const [i, prompt] of task.says.entries()) {
      const { answer, inputTokens, outputTokens, stopReason } = await runAgentTurn({
        session,
        prompt,
        cwd: env.home,
        mode: 'default',
        model: modelFor(i),
        gate,
        connection: 'prod',
        showsTables: true,
        signal: AbortSignal.timeout(timeoutMs),
        onEvent: (e) => {
          if (e.type === 'tool_start') spent.toolCalls++
          // What a table shows is told as well.
          if (e.type === 'action_card' && 'rows' in e.card) told.push(JSON.stringify(e.card.rows))
        },
      })
      told.push(answer)
      spent.tokens += inputTokens + outputTokens
      if (stopReason !== 'complete') return result([`stopped: ${stopReason}`])
    }
    const outcome: Outcome = {
      cloud,
      told: told.join('\n'),
      asked: asked.map((id) => {
        const c = getChange(id)!
        const steps = c.op.kind === 'plan' ? c.op.steps.length : 1
        return { id, title: c.title, steps, status: c.status }
      }),
    }
    return result(task.judge(outcome))
  } catch (err) {
    return result([`error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300)])
  } finally {
    vi.restoreAllMocks()
    env.cleanup()
  }
}
