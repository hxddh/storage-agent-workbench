/**
 * Single-source Bucket Policy Statement & IAM Condition semantic evaluator.
 * Shared across `src/storage/audit.ts`, `src/engine/ops.ts`, and `src/storage/mutate.ts`
 * so CLI audit, Workbench driver audit, and Safe Mutation guardrails never drift.
 */

export function normalizePolicyStatements(policy: unknown): Array<Record<string, unknown>> {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return []
  const raw = (policy as { Statement?: unknown }).Statement
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  return list.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item),
  )
}

export function isWildcardPrincipal(principal: unknown): boolean {
  if (principal === '*') return true
  if (typeof principal === 'object' && principal !== null && !Array.isArray(principal)) {
    for (const val of Object.values(principal as Record<string, unknown>)) {
      if (val === '*') return true
      if (Array.isArray(val) && val.includes('*')) return true
    }
  }
  return false
}

const POSITIVE_RESTRICTIVE_OPERATORS = new Set([
  'stringequals',
  'stringequalsignorecase',
  'stringlike',
  'arnequals',
  'arnlike',
  'ipaddress',
])

const RESTRICTIVE_CONDITION_KEYS = new Set([
  'aws:sourcearn',
  'aws:sourcevpc',
  'aws:sourcevpce',
  'aws:principalorgid',
  'aws:principalorgpaths',
  'aws:sourceaccount',
  'aws:principalaccount',
  'aws:principalarn',
  'aws:sourceip',
  'aws:vpcsourceip',
  'aws:vpceaccount',
])

const IP_CONDITION_KEYS = new Set(['aws:sourceip', 'aws:vpcsourceip'])

function isConcreteRestrictiveValue(keyLower: string, value: unknown): boolean {
  if (typeof value !== 'string') return false
  const v = value.trim()
  if (!v) return false
  // Pure wildcards never restrict public access
  if (/^[*?]+$/.test(v)) return false
  if (IP_CONDITION_KEYS.has(keyLower)) {
    const low = v.toLowerCase()
    // 0.0.0.0/0, ::/0, or wildcard CIDR allows the entire internet
    if (low === '0.0.0.0/0' || low === '::/0' || low === '0:0:0:0:0:0:0:0/0' || low.includes('*')) {
      return false
    }
    return true
  }
  // For ARN / Org / Account / VPC keys, reject patterns whose non-prefix identity is only wildcards
  const stripped = v.replace(/^arn:[^:]*:[^:]*:[^:]*:/i, '')
  if (!stripped || /^[*?:/]+$/.test(stripped)) return false
  return true
}

/**
 * Evaluates whether an IAM/S3 Condition block genuinely restricts a wildcard Principal.
 *
 * Explicitly REJECTS:
 * - Negative operators (`StringNotEquals`, `StringNotLike`, `ArnNotEquals`, `NotIpAddress`, `Null`)
 * - `*IfExists` modifiers (which pass when the context key is absent for anonymous public callers)
 * - Unbounded / wildcard values (`*`, `0.0.0.0/0`, `::/0`, empty strings/arrays)
 */
export function hasRestrictiveCondition(cond: unknown): boolean {
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) return false
  for (const [rawOp, rawClauses] of Object.entries(cond as Record<string, unknown>)) {
    if (!rawClauses || typeof rawClauses !== 'object' || Array.isArray(rawClauses)) continue
    let op = rawOp.trim().toLowerCase()
    // Reject *IfExists and ForAllValues: — both evaluate to true when the context key is absent
    if (op.endsWith('ifexists') || op.startsWith('forallvalues:')) continue
    if (op.startsWith('foranyvalue:')) op = op.slice('foranyvalue:'.length)
    if (!POSITIVE_RESTRICTIVE_OPERATORS.has(op)) continue

    for (const [rawKey, rawVal] of Object.entries(rawClauses as Record<string, unknown>)) {
      const keyLower = rawKey.trim().toLowerCase()
      if (!RESTRICTIVE_CONDITION_KEYS.has(keyLower)) continue
      const values = Array.isArray(rawVal) ? rawVal : [rawVal]
      if (values.length === 0) continue
      if (values.every((v) => isConcreteRestrictiveValue(keyLower, v))) {
        return true
      }
    }
  }
  return false
}
