/** Validates untrusted input (HTTP, agent, MCP) into an Intent. */
import { z } from 'zod'
import { configInput } from './config.js'
import { ChangeError } from './errors.js'
import { CONFIG_SECTIONS, FIX_IDS, type Intent } from './types.js'

const Key = z.string().min(1).max(1024)
const Keys = z.array(Key).min(1)
const Tags = z.record(z.string().min(1), z.string())
const destination = {
  destConnectionId: z.string().min(1).optional(),
  destBucket: z.string().min(1),
  destPrefix: z.string().optional(),
}
const storageClass = z.string().min(1).optional()
/** An empty list is no list. That something is chosen at all is checked where it is looked up. */
const selection = { keys: z.array(Key).optional(), prefixes: z.array(Key).optional() }
const naming = { base: z.string().optional(), destKey: Key.optional() }

const intentSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('config'),
    section: z.enum(CONFIG_SECTIONS),
    value: z.unknown(),
    baseVersion: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('fix'),
    fix: z.enum(FIX_IDS),
    corsRule: configInput.cors.element.optional(),
    days: z.number().int().min(1).max(3650).optional(),
  }),
  z.strictObject({
    type: z.literal('goal'),
    goal: z.string().min(1),
    section: z.enum(CONFIG_SECTIONS).optional(),
  }),
  z.strictObject({ type: z.literal('put_back'), section: z.enum(CONFIG_SECTIONS) }),
  z.strictObject({ type: z.literal('goal_leftovers'), change: z.string().min(1) }),
  z.strictObject({
    type: z.literal('delete'),
    items: z
      .array(z.strictObject({ key: Key, versionId: z.string().min(1).optional() }))
      .optional(),
    prefixes: z.array(Key).optional(),
  }),
  z.strictObject({ type: z.literal('undelete'), keys: Keys }),
  z.strictObject({
    type: z.literal('abort_multiparts'),
    olderThanHours: z.number().min(0).optional(),
  }),
  z.strictObject({
    type: z.literal('copy'),
    ...selection,
    ...destination,
    ...naming,
    storageClass,
  }),
  z.strictObject({ type: z.literal('move'), ...selection, ...destination, ...naming }),
  z.strictObject({ type: z.literal('sync'), prefix: z.string(), ...destination, storageClass }),
  z.strictObject({ type: z.literal('storage_class'), keys: Keys, storageClass: z.string().min(1) }),
  z.strictObject({
    type: z.literal('tags'),
    key: Key,
    tags: Tags,
    baseTags: Tags.optional(),
  }),
  z.strictObject({ type: z.literal('folder'), prefix: Key }),
  z.strictObject({ type: z.literal('create_bucket') }),
  z.strictObject({
    type: z.literal('share'),
    key: Key,
    expiresInSec: z.number().int(),
    method: z.enum(['GET', 'PUT']).optional(),
  }),
  z.strictObject({
    type: z.literal('put'),
    key: Key,
    size: z.number().int().min(0).optional(),
    contentType: z.string().min(1).optional(),
    storageClass: z.string().min(1).optional(),
    baseEtag: z.string().min(1).optional(),
  }),
])

export const INTENT_TYPES = intentSchema.options.map((o) => o.shape.type.value)

/** Says what a step of this type takes, because "expected array" does not. */
function fieldsOf(shape: Record<string, z.ZodType>): string {
  const names = Object.keys(shape).filter((k) => k !== 'type')
  const needed = names.filter((k) => !shape[k]!.isOptional())
  const others = names.filter((k) => shape[k]!.isOptional())
  const type = (shape.type as z.ZodLiteral<string>).value
  return `A step of type "${type}" needs ${needed.join(', ') || 'no fields'}${
    others.length > 0 ? ` and may have ${others.join(', ')}` : ''
  }`
}

export function parseIntent(input: unknown): Intent {
  const parsed = intentSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const type = (input as { type?: unknown } | null)?.type
    const step = intentSchema.options.find((o) => o.shape.type.value === type)
    throw new ChangeError(
      'invalid',
      `Invalid change: ${[...(issue?.path ?? [])].join('.') || 'request'}: ${issue?.message}${
        step ? `. ${fieldsOf(step.shape)}` : ''
      }`,
    )
  }
  return parsed.data as Intent
}
