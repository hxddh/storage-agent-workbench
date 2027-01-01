/** Checks a goal from a form, the agent, an MCP client or a file. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ChangeError } from '../change/errors.js'
import type { Goal, GoalSpec } from './types.js'

const Days = z.number().int().min(1).max(36_500)
/** More than that is not one rule with exceptions any more. */
export const MAX_EXCEPTIONS = 200
const Bytes = z.number().int().min(1)
/** People write "logs/*" for a folder. A `*` elsewhere would be a pattern, which rules cannot have. */
const Prefix = z
  .string()
  .transform((p) => p.replace(/\*+$/, ''))
  .refine((p) => p.length > 0 && !p.includes('*'), 'A folder cannot contain "*".')

/** Flat, because models fill a flat shape more reliably. */
export const goalShape = {
  kind: z.enum(['private', 'retention', 'tiering', 'cleanup', 'capacity']),
  deleteAfterDays: Days.optional().describe('retention: objects are deleted after this'),
  keepDays: Days.optional().describe('retention: nothing deletes them earlier'),
  afterDays: Days.optional().describe('tiering'),
  to: z.enum(['infrequent', 'archive']).optional().describe('tiering'),
  uploadsDays: Days.optional().describe('cleanup: unfinished uploads'),
  oldVersionsDays: Days.optional().describe('cleanup: old versions'),
  maxBytes: Bytes.optional().describe('capacity: size of one bucket'),
  maxGrowthBytes: Bytes.optional().describe('capacity: growth of one bucket in 30 days'),
  connections: z.array(z.string().min(1)).optional().describe('Empty: all connections'),
  buckets: z
    .array(z.string().min(1))
    .optional()
    .describe('Names; * stands for any text. Empty: all'),
  prefixes: z.array(Prefix).optional().describe('Folders such as "logs/". Empty: all'),
  exceptions: z
    .array(
      z.object({
        connection: z.string().min(1).optional(),
        bucket: z.string().min(1).describe('A name; * stands for any text'),
        prefix: Prefix.optional(),
        reason: z.string().trim().min(1).max(200),
      }),
    )
    .max(MAX_EXCEPTIONS)
    .optional(),
}
const schema = z.strictObject(goalShape)
export type GoalInput = z.infer<typeof schema>

const FIELDS = {
  private: [],
  retention: ['deleteAfterDays', 'keepDays'],
  tiering: ['afterDays', 'to'],
  cleanup: ['uploadsDays', 'oldVersionsDays'],
  capacity: ['maxBytes', 'maxGrowthBytes'],
} as const satisfies Record<GoalInput['kind'], readonly (keyof GoalInput)[]>

const invalid = (message: string) => new ChangeError('invalid', message)

export function parseGoal(input: unknown): GoalSpec {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw invalid(`Invalid goal: ${issue?.path.join('.') || 'goal'}: ${issue?.message}`)
  }
  const g = parsed.data
  const own: readonly string[] = FIELDS[g.kind]
  const given = Object.values(FIELDS)
    .flat()
    .filter((f) => g[f] !== undefined)
  const foreign = given.find((f) => !own.includes(f))
  if (foreign) throw invalid(`"${foreign}" does not belong to a ${g.kind} goal.`)
  if (g.kind === 'tiering' && (!g.afterDays || !g.to)) {
    throw invalid('A tiering goal needs the days and where the objects go.')
  }
  if (own.length > 0 && given.length === 0) throw invalid('The goal has no number.')
  if (g.keepDays && g.deleteAfterDays && g.keepDays > g.deleteAfterDays) {
    throw invalid('Objects cannot be kept for longer than the time after which they are deleted.')
  }
  const prefixes = [...new Set(g.prefixes ?? [])]
  if (g.kind === 'capacity' && prefixes.length > 0) {
    throw invalid(
      'The provider reports the size of whole buckets, so this goal cannot have folders.',
    )
  }
  const exceptions = g.exceptions ?? []
  if (
    exceptions.some((e) => e.prefix) &&
    !(g.kind === 'private' || (g.keepDays && !g.deleteAfterDays))
  ) {
    throw invalid(
      'A lifecycle rule cannot leave out one folder. Limit the goal to the folders it is about instead.',
    )
  }
  const rule = { kind: g.kind, ...Object.fromEntries(given.map((f) => [f, g[f]])) }
  return {
    rule: rule as GoalSpec['rule'],
    scope: {
      connections: [...new Set(g.connections ?? [])],
      buckets: [...new Set(g.buckets ?? [])],
      prefixes,
    },
    exceptions,
  }
}

/** The flat form again, for the form, an export and the model. */
export function goalInput({ rule, scope, exceptions }: GoalSpec): GoalInput {
  return {
    ...rule,
    ...(scope.connections.length > 0 ? { connections: scope.connections } : {}),
    ...(scope.buckets.length > 0 ? { buckets: scope.buckets } : {}),
    ...(scope.prefixes.length > 0 ? { prefixes: scope.prefixes } : {}),
    ...(exceptions.length > 0 ? { exceptions } : {}),
  }
}

export const newGoal = (spec: GoalSpec): Goal => ({
  id: `goal_${randomUUID().replaceAll('-', '').slice(0, 10)}`,
  createdAt: new Date().toISOString(),
  ...spec,
})
