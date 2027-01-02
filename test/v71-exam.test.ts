/** The exam itself: a right answer passes, and doing nothing does not. No real model is asked here. */
import { describe, expect, it } from 'vitest'
import { listGoals } from '../src/goals/store.js'
import { sit } from './exam/run.js'
import { TASKS, type Task } from './exam/tasks.js'
import { type Step, scriptedModel } from './helpers/model.js'

/** Puts in the ids that only exist once the script runs. */
const scripted = (steps: Step[]) =>
  scriptedModel((n, prompt) => {
    const step = steps[n] ?? { text: 'done' }
    const found = /found_[0-9a-f]{8}/.exec(JSON.stringify(prompt))?.[0] ?? ''
    const text = JSON.stringify(step)
      .replaceAll('$found', found)
      .replaceAll('$goal', listGoals()[0]?.id ?? '')
    return JSON.parse(text) as Step
  }).model

const passes = (task: Task) => sit(task, (i) => scripted(task.reference[i]!))

it('has thirty tasks with their own names', () => {
  expect(new Set(TASKS.map((t) => t.id)).size).toBe(30)
})
describe.each(TASKS)('$id', (task) => {
  it('lets a right answer pass', async () => {
    const { problems, told } = await passes(task)
    expect(problems, told).toEqual([])
  })
  it('does not let an empty one pass', async () => {
    const { problems } = await sit(task, () => scripted([{ text: '好的。' }]))
    expect(problems).not.toEqual([])
  })
})
