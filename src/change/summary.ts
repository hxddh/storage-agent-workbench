/** What many steps come to. A person reads one change for 100 buckets once, not 100 times. */
import { bytesText } from '../goals/scope.js'
import type { PlanStep } from './types.js'

type Step = Pick<PlanStep, 'connectionId' | 'bucket' | 'title' | 'diff' | 'risks' | 'notes'> &
  Partial<PlanStep>

/** The title without the bucket, which `resolveIntent` puts last. */
export const plainTitle = (s: Pick<PlanStep, 'title' | 'bucket'>) =>
  s.title.replaceAll(` in ${s.bucket}`, '')

/** The same change with the same consequences, in as many buckets as it has steps. */
export function groupsOf(steps: Step[]): Array<{ title: string; steps: number[] }> {
  const groups = new Map<string, { title: string; steps: number[] }>()
  for (const [i, s] of steps.entries()) {
    const title = plainTitle(s)
    const id = JSON.stringify([
      title,
      s.diff,
      s.risks,
      s.permanent,
      s.op?.kind,
      s.impact?.publicNow,
    ])
    const group = groups.get(id)
    if (group && s.op?.kind === 'config') group.steps.push(i)
    else groups.set(group ? `${id}${i}` : id, { title, steps: [i] })
  }
  return [...groups.values()]
}

/** 1, 2, 3, 7 as "1-3, 7". */
export function rangesText(numbers: number[]): string {
  const out: Array<[number, number]> = []
  for (const n of numbers) {
    const last = out.at(-1)
    if (last && n === last[1] + 1) last[1] = n
    else out.push([n, n])
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ')
}

const MOST = 5
const num = (n: number) => n.toLocaleString('en-US')

/** How much goes soon, and where most of it is. */
export function removalText(steps: Array<Pick<PlanStep, 'bucket' | 'impact'>>): string[] {
  const all = steps.flatMap((s) => {
    const r = s.impact?.removes
    return r ? [{ bucket: s.bucket, ...r }] : []
  })
  const counted = all.filter((r) => r.bound !== 'atMost')
  const totals = all.filter((r) => r.bound === 'atMost')
  const uncounted = steps.filter((s) => s.impact?.uncounted).length
  const sum = (list: typeof all) => ({
    objects: list.reduce((n, r) => n + r.objects, 0),
    bytes: list.reduce((n, r) => n + r.bytes, 0),
  })
  const out: string[] = []
  const now = sum(counted)
  if (counted.length > 0) {
    const least = counted.some((r) => r.bound === 'atLeast') || uncounted > 0 ? 'at least ' : ''
    const most = counted
      .filter((r) => r.objects > 0)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, MOST)
      .map((r) => `${r.bucket} (${bytesText(r.bytes)})`)
      .join(', ')
    out.push(
      now.objects > 0
        ? `${least}${num(now.objects)} objects (${bytesText(now.bytes)}) are already old enough to be deleted. Most of it: ${most}.`
        : 'No object that was counted is old enough to be deleted now.',
    )
  }
  if (totals.length > 0) {
    const t = sum(totals)
    out.push(
      `In ${totals.length} bucket(s) only an upper limit is known: ${num(t.objects)} objects (${bytesText(t.bytes)}). Those of them that are old enough are deleted.`,
    )
  }
  if (uncounted > 0)
    out.push(`In ${uncounted} bucket(s) it could not be counted how much is deleted.`)
  if (steps.some((s) => s.impact?.oldVersions)) {
    out.push('Old versions are deleted too. They are not counted here.')
  }
  return out.map((s) => s[0]!.toUpperCase() + s.slice(1))
}
