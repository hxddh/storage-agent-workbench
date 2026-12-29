/** The one way the agent and MCP clients can ask for a cloud write. */
import { z } from 'zod'
import { INTENT_TYPES, parseIntent } from '../change/intent.js'
import { type ChangeView, changeView, proposeChange } from '../change/kernel.js'
import { type Actor, CONFIG_SECTIONS, FIX_IDS } from '../change/types.js'

export const PROPOSE_DESCRIPTION = `Propose one change to cloud storage. This reads the current state and prepares an exact diff; nothing is written until a person approves it. type:
- fix (fix, optional days, corsRule): enable_bpa, remove_public_policy, enable_encryption, add_abort_multipart_rule, add_noncurrent_expiration_rule, add_cors_rule
- config (section, value, baseVersion): replace one whole section. Read it first with bucket_config and pass versions[section] as baseVersion.
  policy: policy JSON or null | cors: rule[] | lifecycle: {rules:[{id,status,prefix,transitions,expirationDays,...}]}, always the complete list | publicAccessBlock: 4 booleans or null | encryption: {algorithm,kmsKeyId} or null | referer: {allowEmpty,referers} or null
- delete (keys, or items with versionId); undelete (keys); abort_multiparts (olderThanHours)
- copy (keys, destBucket, destPrefix, destConnection); sync (prefix, destBucket, destPrefix, destConnection): adds and updates, never deletes
- storage_class (keys, storageClass); tags (key, tags: the full new set); folder (prefix); create_bucket; share (key, expiresInSec, method): the link is shown to the person, not to you
If the target changed since you read it you get a conflict: read again and propose again.`

const TYPES = INTENT_TYPES.filter((t) => t !== 'put') as [string, ...string[]]

export const proposeShape = {
  type: z.enum(TYPES),
  connection: z.string().optional(),
  bucket: z.string().min(1),
  fix: z.enum(FIX_IDS).optional(),
  days: z.number().int().optional(),
  corsRule: z
    .object({
      allowedOrigins: z.array(z.string()),
      allowedMethods: z.array(z.string()),
      allowedHeaders: z.array(z.string()).optional(),
      exposeHeaders: z.array(z.string()).optional(),
      maxAgeSeconds: z.number().int().optional(),
    })
    .optional(),
  section: z.enum(CONFIG_SECTIONS).optional(),
  value: z.unknown().optional().describe('config: the complete new value of the section'),
  baseVersion: z.string().optional(),
  key: z.string().optional(),
  keys: z.array(z.string()).optional(),
  items: z.array(z.object({ key: z.string(), versionId: z.string().optional() })).optional(),
  prefix: z.string().optional(),
  olderThanHours: z.number().optional(),
  destConnection: z.string().optional(),
  destBucket: z.string().optional(),
  destPrefix: z.string().optional(),
  storageClass: z.string().optional(),
  tags: z.record(z.string(), z.string()).optional(),
  expiresInSec: z.number().int().optional(),
  method: z.enum(['GET', 'PUT']).optional(),
}

const proposeSchema = z.object(proposeShape)
export type ProposeInput = z.infer<typeof proposeSchema>

export async function propose(
  input: ProposeInput,
  actor: Actor,
  signal?: AbortSignal,
): Promise<ChangeView> {
  const { connection, bucket, destConnection, ...rest } = input
  const raw: Record<string, unknown> = { ...rest }
  if (destConnection) raw.destConnectionId = destConnection
  if (input.type === 'delete' && !input.items && input.keys) {
    raw.items = input.keys.map((key) => ({ key }))
    raw.keys = undefined
  }
  // Models often fill every field; an absent value is not an unknown field.
  for (const k of Object.keys(raw)) {
    if (raw[k] === undefined || (raw[k] === null && !(k === 'value' && input.type === 'config')))
      delete raw[k]
  }
  const change = await proposeChange({
    connectionId: connection,
    bucket,
    intent: parseIntent(raw),
    actor,
    signal,
  })
  return changeView(change)
}

/** The part of a change a model needs: no 1,000-item lists, no Terraform unless there is some. */
export function changeForModel(change: ChangeView) {
  const { op: _op, provider: _provider, updatedAt: _updated, receipt, ...rest } = change
  const { shareUrl, observed: _observed, ...safe } = receipt ?? ({} as NonNullable<typeof receipt>)
  const lines = rest.diff.split('\n')
  return {
    ...rest,
    diff:
      lines.length > 100
        ? `${lines.slice(0, 100).join('\n')}\n… ${lines.length - 100} more lines; the person sees all.`
        : rest.diff,
    ...(receipt ? { receipt: safe } : {}),
    ...(shareUrl ? { note: 'The link was created and shown to the person.' } : {}),
  }
}
