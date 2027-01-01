/** Turns a resolved op into what the approver reads and what is stored: the frozen form. */
import { randomUUID } from 'node:crypto'
import { connectionTarget } from '../drivers/registry.js'
import type { StorageDriver } from '../drivers/types.js'
import { renderTerraform } from '../engine/hcl.js'
import { unifiedDiff } from './diff.js'
import { ChangeError } from './errors.js'
import { MAX_ITEMS, type Resolved } from './resolve.js'
import { assessRisks } from './risk.js'
import type { ConfigValues, ConnectionTarget, PlanStep, SingleOp } from './types.js'

/** Everything but a large sync fits. */
const DIFF_LINES = MAX_ITEMS

/**
 * Keys come from the cloud. Line breaks, control and text-direction characters in them could forge
 * what the approver reads, so they are shown as codes.
 */
export const visible = (text: string) =>
  text.replace(
    /[\p{Cc}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu,
    (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`,
  )
const visibleLines = (text: string) => text.split('\n').map(visible).join('\n')

function describeOp(op: SingleOp): string {
  if (op.kind === 'config') return unifiedDiff(op.before, op.after)
  if (op.kind === 'tags') return unifiedDiff(op.before, op.after)
  if (op.kind === 'put') return `${op.destEtag === null ? '+' : '~'} ${visible(op.key)}`
  if (op.kind === 'folder') return `+ ${visible(op.prefix)}`
  if (op.kind === 'create_bucket') return '+ (new bucket)'
  if (op.kind === 'share')
    return `+ ${op.method} link for ${visible(op.key)}, valid ${op.expiresInSec} seconds`
  const lines =
    op.kind === 'delete'
      ? op.items.map((i) => `- ${i.key}${i.versionId ? ` (version ${i.versionId})` : ''}`)
      : op.kind === 'undelete'
        ? op.items.map((i) => `+ ${i.key}`)
        : op.kind === 'abort_multiparts'
          ? op.uploads.map((u) => `- ${u.key} (started ${u.initiated ?? 'at an unknown time'})`)
          : op.kind === 'move'
            ? op.items.map((i) => `${i.key} -> ${i.destKey}`)
            : op.kind === 'copy'
              ? // Replaced objects first, so that a cut list never hides them.
                [...op.items]
                  .sort((a, b) => Number(a.destEtag === null) - Number(b.destEtag === null))
                  .map((i) => `${i.destEtag === null ? '+' : '~'} ${i.destKey}`)
              : op.items.map((i) => `~ ${i.key} -> ${op.storageClass}`)
  const shown = lines.slice(0, DIFF_LINES).map(visible)
  if (lines.length > shown.length) {
    shown.push(
      `… and ${lines.length - shown.length} more. "sagent changes <id> --json" lists every item.`,
    )
  }
  return shown.join('\n')
}

/** Demo data lives in the memory of one program, so a change to it means nothing in another one. */
const DEMO_DATA = `demo data of ${randomUUID()}`

const targetsOf = (connectionId: string, op: SingleOp): ConnectionTarget[] =>
  [connectionId, ...(op.kind === 'copy' || op.kind === 'move' ? [op.destConnectionId] : [])].map(
    (id) => (id === 'sandbox' ? { place: DEMO_DATA, account: '' } : connectionTarget(id)),
  )

/** `keyRotated`: a new access key for the same place is fine. */
export function assertSameTarget(
  unit: { connectionId: string; op: SingleOp; targets: ConnectionTarget[] },
  keyRotated = false,
): void {
  const facts = (list: ConnectionTarget[]) =>
    JSON.stringify(list.map((t) => [t.place, keyRotated || t.account]))
  const now = targetsOf(unit.connectionId, unit.op)
  if (facts(now) === facts(unit.targets)) return
  const demo = now.some((t, i) => t.place === DEMO_DATA && unit.targets[i]?.place !== DEMO_DATA)
  throw new ChangeError(
    'conflict',
    demo
      ? 'Demo data exists only inside the program that proposed this, so it can only be applied there. Nothing was written.'
      : `The connection "${unit.connectionId}" was edited and now points to a different account or endpoint than this change was made for. Nothing was written.`,
  )
}

/** Why an op can never be undone automatically, or undefined if it can once it was applied. */
export function permanent(op: SingleOp): string | undefined {
  if (op.kind === 'config' || op.kind === 'tags' || op.kind === 'move') return undefined
  if (op.kind === 'delete') {
    return op.versioned && op.items.some((i) => !i.versionId)
      ? undefined
      : 'The objects are deleted permanently.'
  }
  return 'This kind of change has no automatic undo.'
}

export function freeze(
  resolved: Resolved,
  { driver, bucket, solves }: { driver: StorageDriver; bucket: string; solves?: string[] },
): PlanStep {
  const { op, title, notes, keepsVersions, impact } = resolved
  const risks = [...assessRisks(op, { driver, keepsVersions }), ...(resolved.risks ?? [])]
  const why = permanent(op)
  return {
    connectionId: driver.id,
    provider: driver.provider,
    bucket,
    title: visible(title),
    op,
    targets: targetsOf(driver.id, op),
    notes: notes.map(visible),
    risks: risks.map((r) => ({ ...r, message: visible(r.message) })),
    diff: visibleLines(describeOp(op)),
    ...(op.kind === 'config'
      ? {
          terraformHcl: renderTerraform({
            provider: driver.provider,
            bucket,
            section: op.section,
            value: op.after as ConfigValues[typeof op.section],
          }),
        }
      : {}),
    status: 'pending',
    ...(solves?.length ? { solves } : {}),
    ...(impact ? { impact } : {}),
    ...(why ? { permanent: why } : {}),
  }
}
