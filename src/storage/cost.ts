/**
 * Storage tier economics (`sagent cost`): minimum billable sizes, per-object archive overhead,
 * transition fees, minimum storage durations and payback time.
 */
import type { CloudProvider } from '../drivers/types.js'

export type StorageTier =
  | 'STANDARD'
  | 'STANDARD_IA'
  | 'ONEZONE_IA'
  | 'GLACIER_IR'
  | 'GLACIER_FLEXIBLE'
  | 'DEEP_ARCHIVE'
  | 'INTELLIGENT_TIERING'
  | 'R2_STANDARD'
  | 'R2_IA'
  | 'OSS_STANDARD'
  | 'OSS_IA'
  | 'OSS_ARCHIVE'
  | 'COS_STANDARD'
  | 'COS_IA'
  | 'COS_ARCHIVE'

export interface TierSpec {
  gbMonthUsd: number
  /** Smaller objects are billed as if they had this size. */
  minBillableBytes: number
  /** Added to every object and billed at this tier's rate. */
  overheadBytes: number
  /** Added to every object and billed at the STANDARD rate. */
  standardOverheadBytes: number
  minDays: number
  transitionPer1kUsd: number
  monitoringPer1kUsd: number
  /** Charged per GB read. Set only where it was checked. */
  retrievalPerGbUsd?: number
  /** `list-price` was checked against the provider's published price; `estimate` was not. */
  basis: 'list-price' | 'estimate'
  asOf: string
  source: string
}

const KIB = 1024
const AWS = {
  basis: 'list-price',
  asOf: '2026-12-14',
  source: 'AWS Price List, us-east-1, first 50 TB',
} as const
const R2 = {
  basis: 'list-price',
  asOf: '2026-12-29',
  source: 'Cloudflare R2 pricing page',
} as const
const ESTIMATE = {
  basis: 'estimate',
  asOf: '2026-12-29',
  source: 'Unverified; varies by region',
} as const

/** The one storage price table, in USD per GB-month before discounts and volume tiers. */
export const TIER_PRICING: Readonly<Record<StorageTier, TierSpec>> = {
  STANDARD: {
    gbMonthUsd: 0.023,
    minBillableBytes: 0,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 0,
    transitionPer1kUsd: 0,
    monitoringPer1kUsd: 0,
    ...AWS,
  },
  STANDARD_IA: {
    gbMonthUsd: 0.0125,
    minBillableBytes: 128 * KIB,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 30,
    transitionPer1kUsd: 0.01,
    monitoringPer1kUsd: 0,
    ...AWS,
  },
  ONEZONE_IA: {
    gbMonthUsd: 0.01,
    minBillableBytes: 128 * KIB,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 30,
    transitionPer1kUsd: 0.01,
    monitoringPer1kUsd: 0,
    ...AWS,
  },
  GLACIER_IR: {
    gbMonthUsd: 0.004,
    minBillableBytes: 128 * KIB,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 90,
    transitionPer1kUsd: 0.02,
    monitoringPer1kUsd: 0,
    ...AWS,
  },
  GLACIER_FLEXIBLE: {
    gbMonthUsd: 0.0036,
    minBillableBytes: 0,
    overheadBytes: 32 * KIB,
    standardOverheadBytes: 8 * KIB,
    minDays: 90,
    transitionPer1kUsd: 0.03,
    monitoringPer1kUsd: 0,
    ...AWS,
  },
  DEEP_ARCHIVE: {
    gbMonthUsd: 0.00099,
    minBillableBytes: 0,
    overheadBytes: 32 * KIB,
    standardOverheadBytes: 8 * KIB,
    minDays: 180,
    transitionPer1kUsd: 0.05,
    monitoringPer1kUsd: 0,
    ...AWS,
  },
  // Assumes the Infrequent Access tier. Objects under 128 KiB stay in the Frequent tier, unmonitored.
  INTELLIGENT_TIERING: {
    gbMonthUsd: 0.0125,
    minBillableBytes: 0,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 0,
    transitionPer1kUsd: 0.01,
    monitoringPer1kUsd: 0.0025,
    ...AWS,
  },
  // The rate for new subscriptions from 2027-01-01 and for all from 2027-03-15. It was 0.015.
  R2_STANDARD: {
    gbMonthUsd: 0.0185,
    minBillableBytes: 0,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 0,
    transitionPer1kUsd: 0,
    monitoringPer1kUsd: 0,
    ...R2,
  },
  R2_IA: {
    gbMonthUsd: 0.01,
    minBillableBytes: 0,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 30,
    // A transition is a Class A operation. This is the Infrequent Access rate; Standard's is 0.0045.
    transitionPer1kUsd: 0.009,
    monitoringPer1kUsd: 0,
    retrievalPerGbUsd: 0.01,
    ...R2,
  },
  OSS_STANDARD: {
    gbMonthUsd: 0.017,
    minBillableBytes: 0,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 0,
    transitionPer1kUsd: 0,
    monitoringPer1kUsd: 0,
    ...ESTIMATE,
  },
  OSS_IA: {
    gbMonthUsd: 0.011,
    minBillableBytes: 64 * KIB,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 30,
    transitionPer1kUsd: 0.01,
    monitoringPer1kUsd: 0,
    ...ESTIMATE,
  },
  OSS_ARCHIVE: {
    gbMonthUsd: 0.0045,
    minBillableBytes: 64 * KIB,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 60,
    transitionPer1kUsd: 0.01,
    monitoringPer1kUsd: 0,
    ...ESTIMATE,
  },
  COS_STANDARD: {
    gbMonthUsd: 0.0165,
    minBillableBytes: 0,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 0,
    transitionPer1kUsd: 0,
    monitoringPer1kUsd: 0,
    ...ESTIMATE,
  },
  COS_IA: {
    gbMonthUsd: 0.011,
    minBillableBytes: 64 * KIB,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 30,
    transitionPer1kUsd: 0.01,
    monitoringPer1kUsd: 0,
    ...ESTIMATE,
  },
  COS_ARCHIVE: {
    gbMonthUsd: 0.0045,
    minBillableBytes: 64 * KIB,
    overheadBytes: 0,
    standardOverheadBytes: 0,
    minDays: 90,
    transitionPer1kUsd: 0.01,
    monitoringPer1kUsd: 0,
    ...ESTIMATE,
  },
}

export interface TransitionSimulationInput {
  objectCount: number
  avgObjectBytes: number
  /** A StorageTier, or GLACIER as S3 itself calls Flexible Retrieval. Default STANDARD. */
  fromTier?: string
  toTier: string
  expectedRetentionDays?: number
}

export interface TransitionSimulationResult {
  fromTier: StorageTier
  toTier: StorageTier
  objectCount: number
  avgObjectBytes: number
  actualTotalGiB: number
  billableGiBFrom: number
  billableGiBTo: number
  monthlyCostFromUsd: number
  monthlyCostToUsd: number
  monthlySavingsUsd: number
  oneTimeTransitionFeeUsd: number
  breakevenMonths: number | null
  /** Where the prices come from. `estimate` when either tier's price is unverified. */
  pricing: { basis: TierSpec['basis']; asOf: string; source: string }
  verdict: 'RECOMMENDED' | 'LONG_PAYBACK' | 'TRAP_MORE_EXPENSIVE' | 'EARLY_DELETION_RISK'
  warnings: string[]
}

/** Classes that bill a small object as if it had this size. Only clouds whose docs say so. */
export function minimumBillableBytes(provider: CloudProvider, storageClass = ''): number {
  const sc = storageClass.toUpperCase()
  if (provider === 'aws' || provider === 'sandbox') {
    return ['STANDARD_IA', 'ONEZONE_IA', 'GLACIER_IR'].includes(sc) ? 128 * KIB : 0
  }
  if (provider === 'oss') {
    return /^(IA|ARCHIVE|COLD_?ARCHIVE|DEEP_?COLD_?ARCHIVE)$/.test(sc) ? 64 * KIB : 0
  }
  if (provider === 'cos') return /^(STANDARD_IA|ARCHIVE|DEEP_ARCHIVE)$/.test(sc) ? 64 * KIB : 0
  // BOS bills its other classes by real size (cloud.baidu.com/doc/BOS/s/Bk24ffn89).
  if (provider === 'bos') return sc === 'ARCHIVE' ? 64 * KIB : 0
  return 0
}

/** Storage class names as each cloud reports them, without case and underscores. */
const AWS_TIERS: Record<string, StorageTier> = {
  STANDARD: 'STANDARD',
  STANDARDIA: 'STANDARD_IA',
  ONEZONEIA: 'ONEZONE_IA',
  GLACIERIR: 'GLACIER_IR',
  GLACIER: 'GLACIER_FLEXIBLE',
  DEEPARCHIVE: 'DEEP_ARCHIVE',
}
const CLASS_TIERS: Partial<Record<CloudProvider, Record<string, StorageTier>>> = {
  aws: AWS_TIERS,
  sandbox: AWS_TIERS,
  r2: { STANDARD: 'R2_STANDARD', STANDARDIA: 'R2_IA' },
  oss: { STANDARD: 'OSS_STANDARD', IA: 'OSS_IA', ARCHIVE: 'OSS_ARCHIVE' },
  cos: { STANDARD: 'COS_STANDARD', STANDARDIA: 'COS_IA', ARCHIVE: 'COS_ARCHIVE' },
}
const plainClass = (storageClass: string) =>
  (storageClass || 'STANDARD').toUpperCase().replaceAll('_', '')

/**
 * The price of a storage class, or undefined where this table has none. INTELLIGENT_TIERING has
 * none either: a listing does not show which of its tiers an object is in.
 */
export function classPricing(provider: CloudProvider, storageClass = ''): TierSpec | undefined {
  const tier = CLASS_TIERS[provider]?.[plainClass(storageClass)]
  return tier && TIER_PRICING[tier]
}

/** Classes whose objects must be restored before anyone can read them. */
export function needsRestore(provider: CloudProvider, storageClass = ''): boolean {
  const sc = plainClass(storageClass)
  if (provider === 'aws' || provider === 'sandbox') return /^(GLACIER|DEEPARCHIVE)$/.test(sc)
  if (provider === 'oss') return /^(ARCHIVE|COLDARCHIVE|DEEPCOLDARCHIVE)$/.test(sc)
  return (provider === 'cos' || provider === 'bos') && /^(ARCHIVE|DEEPARCHIVE)$/.test(sc)
}

/** The shortest time an object in this class is billed for. Undefined when not known here. */
export function minimumStorageDays(provider: CloudProvider, storageClass = ''): number | undefined {
  if (provider === 'bos') {
    const days: Record<string, number> = { STANDARD: 0, STANDARDIA: 30, COLD: 60, ARCHIVE: 180 }
    return days[plainClass(storageClass)]
  }
  return classPricing(provider, storageClass)?.minDays
}

/** Metadata that AWS archive classes add to every object: at the class's own rate, and at STANDARD's. */
export function archiveOverhead(provider: CloudProvider, storageClass = '') {
  const isAws = provider === 'aws' || provider === 'sandbox'
  if (!isAws || !/^(GLACIER|DEEP_ARCHIVE)$/i.test(storageClass)) return { own: 0, standard: 0 }
  const { overheadBytes, standardOverheadBytes } = TIER_PRICING.DEEP_ARCHIVE
  return { own: overheadBytes, standard: standardOverheadBytes }
}

const GIB = 1024 ** 3
const round2 = (n: number) => Math.round(n * 100) / 100

/** Throws with the list of names, because people type these by hand. */
/** Half a KiB must not read as one, or as none. */
const kib = (bytes: number) => String(Number((bytes / KIB).toFixed(bytes < 10 * KIB ? 2 : 0)))

/** A name of a class that has no price here. */
export class UnknownTierError extends Error {}

function parseTier(value: string): StorageTier {
  const name = value.trim().toUpperCase()
  const tier = name === 'GLACIER' ? 'GLACIER_FLEXIBLE' : name
  if (Object.hasOwn(TIER_PRICING, tier)) return tier as StorageTier
  throw new UnknownTierError(
    `Unknown storage tier "${value.slice(0, 40)}". Use one of: ${Object.keys(TIER_PRICING).join(', ')}.`,
  )
}

export function simulateStorageTransition(
  input: TransitionSimulationInput,
): TransitionSimulationResult {
  const fromTier = parseTier(input.fromTier || 'STANDARD')
  const toTier = parseTier(input.toTier)
  const fromSpec = TIER_PRICING[fromTier]
  const toSpec = TIER_PRICING[toTier]

  const count = Math.max(0, Math.floor(input.objectCount))
  const avgBytes = Math.max(0, input.avgObjectBytes)
  const actualTotalGiB = (count * avgBytes) / GIB

  const bill = (tier: StorageTier) => {
    const spec = TIER_PRICING[tier]
    const smallIntelligent = tier === 'INTELLIGENT_TIERING' && avgBytes < 128 * KIB
    const tierGiB = (count * (Math.max(avgBytes, spec.minBillableBytes) + spec.overheadBytes)) / GIB
    const standardGiB = (count * spec.standardOverheadBytes) / GIB
    const rate = smallIntelligent ? TIER_PRICING.STANDARD.gbMonthUsd : spec.gbMonthUsd
    const monitoring = smallIntelligent ? 0 : (count / 1000) * spec.monitoringPer1kUsd
    return {
      gib: tierGiB + standardGiB,
      usd: tierGiB * rate + standardGiB * TIER_PRICING.STANDARD.gbMonthUsd + monitoring,
    }
  }
  const { gib: billableGiBFrom, usd: monthlyCostFromUsd } = bill(fromTier)
  const { gib: billableGiBTo, usd: monthlyCostToUsd } = bill(toTier)
  const monthlySavingsUsd = monthlyCostFromUsd - monthlyCostToUsd
  const oneTimeTransitionFeeUsd = (count / 1000) * toSpec.transitionPer1kUsd
  const breakevenMonths = monthlySavingsUsd > 0 ? oneTimeTransitionFeeUsd / monthlySavingsUsd : null

  const warnings: string[] = []
  if (toSpec.minBillableBytes > 0 && avgBytes < toSpec.minBillableBytes) {
    const ratio = toSpec.minBillableBytes / Math.max(avgBytes, 1)
    warnings.push(
      `Minimum billable size trap: avg object (${kib(avgBytes)} KiB) < ${Math.round(toSpec.minBillableBytes / 1024)} KiB minimum on ${toTier} (${ratio.toFixed(1)}x storage billing amplification).`,
    )
  }
  const overhead = toSpec.overheadBytes + toSpec.standardOverheadBytes
  if (overhead > avgBytes / 10) {
    warnings.push(
      `${toTier} adds ${overhead / KIB} KiB of billed metadata to every object (average object: ${kib(avgBytes)} KiB).`,
    )
  }
  if (toSpec.retrievalPerGbUsd) {
    warnings.push(
      `Reading data back from ${toTier} costs $${toSpec.retrievalPerGbUsd} per GB, which is not in these numbers.`,
    )
  }
  const estimated = [fromSpec, toSpec].find((spec) => spec.basis === 'estimate')
  if (estimated) {
    warnings.push(`Prices are estimates as of ${estimated.asOf}. Check the provider's price list.`)
  }
  if (
    input.expectedRetentionDays !== undefined &&
    toSpec.minDays > 0 &&
    input.expectedRetentionDays < toSpec.minDays
  ) {
    warnings.push(
      `Early deletion penalty: expected retention (${input.expectedRetentionDays}d) < ${toTier} minimum duration (${toSpec.minDays}d).`,
    )
  }
  if (oneTimeTransitionFeeUsd > 0 && breakevenMonths !== null && breakevenMonths > 6) {
    warnings.push(
      `Transition PUT fee ($${round2(oneTimeTransitionFeeUsd)}) takes ${round2(breakevenMonths)} months to pay back.`,
    )
  }

  const neverPaysBack =
    input.expectedRetentionDays !== undefined &&
    breakevenMonths !== null &&
    breakevenMonths * 30 > input.expectedRetentionDays
  if (neverPaysBack) {
    warnings.push(
      `The objects are gone after ${input.expectedRetentionDays} days, before the transition fee is paid back (${round2(breakevenMonths)} months).`,
    )
  }

  let verdict: TransitionSimulationResult['verdict'] = 'RECOMMENDED'
  if (monthlySavingsUsd <= 0) {
    verdict = 'TRAP_MORE_EXPENSIVE'
    warnings.push(
      `Transitioning increases monthly bill by $${round2(-monthlySavingsUsd)}/mo PLUS $${round2(oneTimeTransitionFeeUsd)} transition fee. Add ObjectSizeGreaterThan >= ${toSpec.minBillableBytes || 131_072} or compact small files first.`,
    )
  } else if (
    input.expectedRetentionDays !== undefined &&
    toSpec.minDays > 0 &&
    input.expectedRetentionDays < toSpec.minDays
  ) {
    verdict = 'EARLY_DELETION_RISK'
  } else if (neverPaysBack || (breakevenMonths !== null && breakevenMonths > 6)) {
    verdict = 'LONG_PAYBACK'
  }

  return {
    fromTier,
    toTier,
    objectCount: count,
    avgObjectBytes: avgBytes,
    actualTotalGiB: round2(actualTotalGiB),
    billableGiBFrom: round2(billableGiBFrom),
    billableGiBTo: round2(billableGiBTo),
    monthlyCostFromUsd: round2(monthlyCostFromUsd),
    monthlyCostToUsd: round2(monthlyCostToUsd),
    monthlySavingsUsd: round2(monthlySavingsUsd),
    oneTimeTransitionFeeUsd: round2(oneTimeTransitionFeeUsd),
    breakevenMonths: breakevenMonths !== null ? round2(breakevenMonths) : null,
    pricing: (({ basis, asOf, source }) => ({ basis, asOf, source }))(estimated ?? toSpec),
    verdict,
    warnings,
  }
}

export function formatCostTerminal(sim: TransitionSimulationResult): string {
  const b = (s: string) => `\x1b[1m${s}\x1b[0m`
  const red = (s: string) => `\x1b[31m${s}\x1b[0m`
  const yel = (s: string) => `\x1b[33m${s}\x1b[0m`
  const grn = (s: string) => `\x1b[32m${s}\x1b[0m`
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`

  const verdictBadge =
    sim.verdict === 'RECOMMENDED'
      ? grn('✓ RECOMMENDED')
      : sim.verdict === 'TRAP_MORE_EXPENSIVE'
        ? red('✗ TRAP: MORE EXPENSIVE')
        : yel(`! ${sim.verdict.replace(/_/g, ' ')}`)

  const avgKiB = Math.round((sim.avgObjectBytes / 1024) * 10) / 10
  const deltaStr =
    sim.monthlySavingsUsd >= 0
      ? grn(`-$${sim.monthlySavingsUsd}/mo saved`)
      : red(`+$${round2(-sim.monthlySavingsUsd)}/mo MORE expensive`)

  const lines = [
    '',
    `${b('Storage Cost Simulation')}   ${verdictBadge}`,
    dim(
      `  ${sim.objectCount.toLocaleString()} objects × ${avgKiB} KiB (${sim.actualTotalGiB} GiB actual) · ${sim.fromTier} → ${sim.toTier}`,
    ),
    '',
    `  Actual size        : ${sim.actualTotalGiB} GiB`,
    `  Billable (${sim.fromTier.padEnd(11)}): ${sim.billableGiBFrom} GiB   →  $${sim.monthlyCostFromUsd}/mo`,
    `  Billable (${sim.toTier.padEnd(11)}): ${sim.billableGiBTo} GiB   →  $${sim.monthlyCostToUsd}/mo`,
    `  Monthly impact     : ${deltaStr}`,
    `  Transition PUT fee : $${sim.oneTimeTransitionFeeUsd} one-time${sim.breakevenMonths !== null ? ` (payback: ${sim.breakevenMonths} months)` : ' (never pays back)'}`,
    dim(`  Prices: ${sim.pricing.basis}, ${sim.pricing.source}, as of ${sim.pricing.asOf}`),
  ]

  if (sim.warnings.length > 0) {
    lines.push('')
    for (const w of sim.warnings) {
      lines.push(`  ${sim.verdict === 'TRAP_MORE_EXPENSIVE' ? red('!') : yel('!')} ${w}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}
