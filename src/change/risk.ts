/** Which changes always need a person to confirm, whoever asked for them. */
import type { CorsRule, LifecycleRuleView, StorageDriver } from '../drivers/types.js'
import { lockoutStatements, publicStatements } from '../storage/policy-eval.js'
import { canonicalStatement, policyStatements, stable } from './config.js'
import type { ConfigValues, Risk, SingleOp } from './types.js'

const keyOf = (v: unknown) => JSON.stringify(stable(v))
const added = (before: unknown[], after: unknown[], key: (v: unknown) => string) => {
  const had = new Set(before.map(key))
  return after.filter((x) => !had.has(key(x)))
}
const statementKey = (s: unknown) => JSON.stringify(canonicalStatement(s))
const isDeny = (s: unknown) => /^deny$/i.test(String((s as { Effect?: unknown })?.Effect ?? ''))

function removesData(rule: LifecycleRuleView): boolean {
  if (rule.status !== 'Enabled') return false
  if (rule.expirationDays || rule.noncurrentExpirationDays) return true
  // Unknown provider fields: anything that mentions expiration by date, version count, etc.
  return /"[^"]*Expiration[^"]*"/i.test(JSON.stringify(rule.raw ?? ''))
}

const openWrites = (r: unknown) => (r as CorsRule).allowedOrigins.some((o) => o.includes('*'))

export function configRisks(op: Extract<SingleOp, { kind: 'config' }>): Risk[] {
  const risks: Risk[] = []
  if (op.section === 'policy') {
    const before = op.before as ConfigValues['policy']
    const after = op.after as ConfigValues['policy']
    if (added(publicStatements(before), publicStatements(after), statementKey).length > 0) {
      risks.push({
        code: 'public_access',
        message: 'The new policy lets anyone access this bucket.',
      })
    }
    const lost = added(
      policyStatements(after).filter(isDeny),
      policyStatements(before).filter(isDeny),
      statementKey,
    )
    if (lost.length > 0) {
      risks.push({
        code: 'public_access',
        message: `${lost.length} Deny statement(s) are removed or changed, which can widen access.`,
      })
    }
    if (added(lockoutStatements(before), lockoutStatements(after), statementKey).length > 0) {
      risks.push({
        code: 'lockout',
        message:
          'A new Deny statement could stop you from managing this bucket. On AWS, only the root user of the account can then repair the policy.',
      })
    }
  } else if (op.section === 'publicAccessBlock') {
    const before = op.before as ConfigValues['publicAccessBlock']
    const after = op.after as ConfigValues['publicAccessBlock']
    const off = Object.entries(before ?? {})
      .filter(([k, v]) => v && !after?.[k as keyof typeof after])
      .map(([k]) => k)
    if (off.length > 0) {
      risks.push({
        code: 'public_access',
        message: `Public access protection is turned off: ${off.join(', ')}.`,
      })
    }
  } else if (op.section === 'cors') {
    const before = op.before as CorsRule[]
    const after = op.after as CorsRule[]
    if (added(before.filter(openWrites), after.filter(openWrites), keyOf).length > 0) {
      risks.push({
        code: 'public_access',
        message:
          'A CORS rule with a wildcard origin lets pages from many or all websites use this bucket.',
      })
    }
  } else if (op.section === 'lifecycle') {
    const before = (op.before as ConfigValues['lifecycle']).rules
    const after = (op.after as ConfigValues['lifecycle']).rules
    const rules = added(before.filter(removesData), after.filter(removesData), keyOf)
    if (rules.length > 0) {
      risks.push({
        code: 'data_loss',
        message: rules
          .map((r) => {
            const rule = r as LifecycleRuleView
            const scope = rule.prefix ? `under "${rule.prefix}"` : 'in the WHOLE bucket'
            const what = [
              rule.expirationDays
                ? `objects ${scope} expire after ${rule.expirationDays} days`
                : undefined,
              rule.noncurrentExpirationDays
                ? `old versions ${scope} are deleted after ${rule.noncurrentExpirationDays} days`
                : undefined,
            ].filter(Boolean)
            return `Rule "${rule.id}": ${what.join(', and ') || `objects or versions ${scope} are deleted automatically`}.`
          })
          .join(' '),
      })
    }
  } else if (op.section === 'referer') {
    const before = op.before as ConfigValues['referer']
    const after = op.after as ConfigValues['referer']
    const wider =
      before &&
      before.referers.length > 0 &&
      (!after?.referers.length ||
        (after.allowEmpty && !before.allowEmpty) ||
        after.referers.some((r) => !before.referers.includes(r)))
    if (wider) {
      risks.push({
        code: 'public_access',
        message: 'The referer restriction becomes looser or is removed.',
      })
    }
  } else if (op.section === 'acl') {
    const open = (v: unknown) =>
      /public|authenticated/.test(String(v)) ? (/write/.test(String(v)) ? 2 : 1) : 0
    if (open(op.after) > open(op.before)) {
      risks.push({ code: 'public_access', message: `The bucket ACL becomes ${String(op.after)}.` })
    }
  } else if (op.section === 'encryption') {
    const before = op.before as ConfigValues['encryption']
    const after = op.after as ConfigValues['encryption']
    if (before && !after) {
      risks.push({
        code: 'public_access',
        message: 'Default encryption is removed for new objects.',
      })
    } else if (
      before &&
      after &&
      /^aws:kms/i.test(before.algorithm) &&
      !/^aws:kms/i.test(after.algorithm)
    ) {
      risks.push({
        code: 'public_access',
        message: `Default encryption changes from ${before.algorithm} to ${after.algorithm}.`,
      })
    }
  } else if (op.before && !op.after) {
    risks.push({ code: 'public_access', message: 'Default encryption is removed for new objects.' })
  }
  return risks
}

/** `keepsVersions`: the bucket that is written to has versioning Enabled (unknown counts as no). */
export function assessRisks(
  op: SingleOp,
  ctx: { driver: StorageDriver; keepsVersions: boolean },
): Risk[] {
  if (op.kind === 'config') return configRisks(op)
  if (op.kind === 'delete') {
    const permanent = !op.versioned || op.items.some((i) => i.versionId)
    return [
      {
        code: 'data_loss',
        message: permanent
          ? `${op.items.length} item(s) are deleted permanently. This cannot be undone.`
          : `${op.items.length} object(s) are deleted. The bucket keeps versions, so this can be undone.`,
      },
    ]
  }
  if (op.kind === 'abort_multiparts') {
    return [
      {
        code: 'data_loss',
        message: `${op.uploads.length} unfinished upload(s) and their stored parts are discarded.`,
      },
    ]
  }
  if (op.kind === 'copy' || op.kind === 'put') {
    const n =
      op.kind === 'put'
        ? Number(op.destEtag !== null)
        : op.items.filter((i) => i.destEtag !== null).length
    if (n > 0 && !ctx.keepsVersions) {
      return [
        {
          code: 'overwrite',
          message: `${n} existing object(s) are replaced and the bucket keeps no old versions.`,
        },
      ]
    }
  }
  if (op.kind === 'share') {
    if (op.method === 'PUT') {
      return [{ code: 'public_access', message: 'Anyone with this link can upload to this key.' }]
    }
    if (op.expiresInSec > 86_400) {
      return [
        {
          code: 'public_access',
          message: `Anyone with this link can download "${op.key}" for more than 24 hours (${Math.round(op.expiresInSec / 3600)} hours).`,
        },
      ]
    }
  }
  return []
}
