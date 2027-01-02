/**
 * The exam with a real model: SAGENT_EXAM_MODEL=anthropic/<model> pnpm exam. The key is read as the
 * program reads it. SAGENT_EXAM_ONLY: names of tasks, by comma. SAGENT_EXAM_RUNS: how often each.
 */
import { appendFileSync } from 'node:fs'
import { afterAll, expect, it } from 'vitest'
import { resolveLanguageModel } from '../../src/agent/model.js'
import { type Result, sit } from './run.js'
import { TASKS } from './tasks.js'

const spec = process.env.SAGENT_EXAM_MODEL
if (!spec) throw new Error('Set SAGENT_EXAM_MODEL, for example anthropic/<model>.')
const only = process.env.SAGENT_EXAM_ONLY?.split(',')
const runs = Number(process.env.SAGENT_EXAM_RUNS ?? 1)
const model = resolveLanguageModel(spec)
const results: Result[] = []

for (const task of TASKS.filter((t) => !only || only.includes(t.id))) {
  it.each(Array.from({ length: runs }, (_, i) => i + 1))(`${task.id} %i`, async () => {
    const result = await sit(task, () => model)
    results.push(result)
    const out = process.env.SAGENT_EXAM_OUT
    if (out) appendFileSync(out, `${JSON.stringify(result)}\n`)
    expect(result.problems, result.told).toEqual([])
  })
}

afterAll(() => {
  const sum = (f: (r: Result) => number) => results.reduce((s, r) => s + f(r), 0)
  const passed = results.filter((r) => r.problems.length === 0).length
  console.log(
    `Passed ${passed} of ${results.length}. Tool calls: ${sum((r) => r.toolCalls)}, tokens: ${sum((r) => r.tokens)}, seconds: ${Math.round(sum((r) => r.seconds))}.`,
  )
})
