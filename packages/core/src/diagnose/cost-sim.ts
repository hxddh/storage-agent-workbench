/**
 * Deterministic Truth Engine #2: Storage Cost & Lifecycle ROI Simulator.
 *
 * Models real AWS S3 pricing mechanics — including the infamous traps that
 * naive cost recommendations miss:
 * 1. 128 KiB minimum billable object size in Standard-IA, OneZone-IA, and Glacier IR.
 * 2. Minimum storage duration early-deletion fees (30d IA, 90d Glacier IR/Flex, 180d Deep Archive).
 * 3. Lifecycle transition request charges ($0.01–$0.05 per 1,000 objects).
 * 4. Intelligent-Tiering monitoring fee ($0.0025 / 1,000 objects >= 128 KiB).
 * 5. Hidden costs of incomplete multipart uploads and noncurrent versions.
 */

export type StorageClass =
  | 'STANDARD'
  | 'STANDARD_IA'
  | 'ONEZONE_IA'
  | 'INTELLIGENT_TIERING'
  | 'GLACIER_IR'
  | 'GLACIER'
  | 'DEEP_ARCHIVE'

export interface StorageClassPricing {
  perGbMonthUsd: number
  minBillableBytes: number
  minDurationDays: number
  transitionPer1kUsd: number
  monitoringPer1kMonthUsd: number
}

/** Baseline AWS us-east-1 S3 pricing (transparently reported in simulator output). */
export const AWS_US_EAST_1_PRICING: Record<StorageClass, StorageClassPricing> = {
  STANDARD: {
    perGbMonthUsd: 0.023,
    minBillableBytes: 0,
    minDurationDays: 0,
    transitionPer1kUsd: 0,
    monitoringPer1kMonthUsd: 0,
  },
  INTELLIGENT_TIERING: {
    perGbMonthUsd: 0.0125, // Blended frequent/infrequent average; small objects stay at STANDARD
    minBillableBytes: 0,
    minDurationDays: 0,
    transitionPer1kUsd: 0.01,
    monitoringPer1kMonthUsd: 0.0025,
  },
  STANDARD_IA: {
    perGbMonthUsd: 0.0125,
    minBillableBytes: 128 * 1024,
    minDurationDays: 30,
    transitionPer1kUsd: 0.01,
    monitoringPer1kMonthUsd: 0,
  },
  ONEZONE_IA: {
    perGbMonthUsd: 0.01,
    minBillableBytes: 128 * 1024,
    minDurationDays: 30,
    transitionPer1kUsd: 0.01,
    monitoringPer1kMonthUsd: 0,
  },
  GLACIER_IR: {
    perGbMonthUsd: 0.004,
    minBillableBytes: 128 * 1024,
    minDurationDays: 90,
    transitionPer1kUsd: 0.02,
    monitoringPer1kMonthUsd: 0,
  },
  GLACIER: {
    perGbMonthUsd: 0.0036,
    minBillableBytes: 40 * 1024, // 8 KB metadata + 32 KB index overhead
    minDurationDays: 90,
    transitionPer1kUsd: 0.03,
    monitoringPer1kMonthUsd: 0,
  },
  DEEP_ARCHIVE: {
    perGbMonthUsd: 0.00099,
    minBillableBytes: 40 * 1024,
    minDurationDays: 180,
    transitionPer1kUsd: 0.05,
    monitoringPer1kMonthUsd: 0,
  },
}

export interface ObjectCohort {
  label: string
  objectCount: number
  avgObjectBytes: number
  currentClass: StorageClass
  /** Expected retention / age before deletion (days). Used to detect early-delete penalties. */
  expectedRetentionDays?: number
}

export interface LifecycleSimulationInput {
  cohorts: ObjectCohort[]
  targetClass: StorageClass
  /** Optional minimum object size filter in lifecycle rule (e.g. 131072 bytes = 128 KiB). */
  objectSizeGreaterThanBytes?: number
  /** Optional hidden waste metrics discovered during investigation. */
  incompleteMultipartBytes?: number
  noncurrentVersionBytes?: number
  pricing?: Record<StorageClass, StorageClassPricing>
}

export interface CohortSimulationResult {
  label: string
  objectCount: number
  actualGb: number
  billableGbBefore: number
  billableGbAfter: number
  monthlyBeforeUsd: number
  monthlyAfterUsd: number
  monthlyDeltaUsd: number
  oneTimeTransitionCostUsd: number
  skippedBySizeFilter: boolean
  warnings: string[]
}

export interface LifecycleSimulationResult {
  pricingBasis: string
  currentMonthlyUsd: number
  projectedMonthlyUsd: number
  monthlySavingsUsd: number
  oneTimeTransitionCostUsd: number
  breakEvenMonths: number | null
  hiddenWasteMonthlyUsd: {
    incompleteMultipartUsd: number
    noncurrentVersionsUsd: number
  }
  cohorts: CohortSimulationResult[]
  warnings: string[]
  recommendation: string
}

const GB = 1024 ** 3

export function simulateLifecycle(input: LifecycleSimulationInput): LifecycleSimulationResult {
  const pricing = input.pricing ?? AWS_US_EAST_1_PRICING
  const targetPricing = pricing[input.targetClass]
  const globalWarnings: string[] = []
  const cohortResults: CohortSimulationResult[] = []

  let currentTotal = 0
  let projectedTotal = 0
  let transitionTotal = 0

  for (const c of input.cohorts) {
    const curPricing = pricing[c.currentClass]
    const actualBytes = c.objectCount * c.avgObjectBytes
    const actualGb = actualBytes / GB

    const billableBytesBefore =
      c.objectCount * Math.max(c.avgObjectBytes, curPricing.minBillableBytes)
    const billableGbBefore = billableBytesBefore / GB
    const monitoringBefore =
      c.avgObjectBytes >= 128 * 1024
        ? (c.objectCount / 1000) * curPricing.monitoringPer1kMonthUsd
        : 0
    const monthlyBeforeUsd = billableGbBefore * curPricing.perGbMonthUsd + monitoringBefore

    const skippedBySizeFilter =
      input.objectSizeGreaterThanBytes !== undefined &&
      c.avgObjectBytes <= input.objectSizeGreaterThanBytes

    const warnings: string[] = []
    let billableGbAfter = billableGbBefore
    let monthlyAfterUsd = monthlyBeforeUsd
    let oneTimeTransitionCostUsd = 0

    if (!skippedBySizeFilter && c.currentClass !== input.targetClass) {
      const effectiveMinBytes = targetPricing.minBillableBytes
      const billableBytesAfter = c.objectCount * Math.max(c.avgObjectBytes, effectiveMinBytes)
      billableGbAfter = billableBytesAfter / GB

      // Intelligent-Tiering keeps <128KB objects in Frequent Access (STANDARD rate) with no monitoring fee
      if (input.targetClass === 'INTELLIGENT_TIERING' && c.avgObjectBytes < 128 * 1024) {
        monthlyAfterUsd = actualGb * pricing.STANDARD.perGbMonthUsd
        warnings.push(
          `Cohort "${c.label}" avg size ${(c.avgObjectBytes / 1024).toFixed(1)} KiB < 128 KiB: S3 Intelligent-Tiering will NOT tier these objects down (no savings).`,
        )
      } else {
        const monitoringAfter =
          c.avgObjectBytes >= 128 * 1024
            ? (c.objectCount / 1000) * targetPricing.monitoringPer1kMonthUsd
            : 0
        monthlyAfterUsd = billableGbAfter * targetPricing.perGbMonthUsd + monitoringAfter
      }

      oneTimeTransitionCostUsd = (c.objectCount / 1000) * targetPricing.transitionPer1kUsd

      // Trap 1: 128 KiB minimum billable size inflation
      if (effectiveMinBytes > 0 && c.avgObjectBytes < effectiveMinBytes) {
        const inflation = effectiveMinBytes / Math.max(1, c.avgObjectBytes)
        warnings.push(
          `128 KiB BILLING TRAP on "${c.label}": avg object is ${(c.avgObjectBytes / 1024).toFixed(1)} KiB, billed as ${(effectiveMinBytes / 1024).toFixed(0)} KiB (${inflation.toFixed(1)}x size inflation)! Add ObjectSizeGreaterThan: ${effectiveMinBytes} filter or compact small files first.`,
        )
      }

      // Trap 2: Early deletion penalty
      if (
        c.expectedRetentionDays !== undefined &&
        targetPricing.minDurationDays > 0 &&
        c.expectedRetentionDays < targetPricing.minDurationDays
      ) {
        warnings.push(
          `EARLY DELETION PENALTY on "${c.label}": expected retention ${c.expectedRetentionDays}d < ${input.targetClass} minimum ${targetPricing.minDurationDays}d. You will still be billed for the remaining ${targetPricing.minDurationDays - c.expectedRetentionDays} days.`,
        )
      }

      // Trap 3: Transition fee exceeds months of savings
      const monthlySave = monthlyBeforeUsd - monthlyAfterUsd
      if (monthlySave <= 0) {
        warnings.push(
          `NEGATIVE ROI on "${c.label}": transitioning to ${input.targetClass} INCREASES monthly cost by $${Math.abs(monthlySave).toFixed(2)}/mo.`,
        )
      } else if (oneTimeTransitionCostUsd / monthlySave > 12) {
        warnings.push(
          `LONG PAYBACK on "${c.label}": transition request fee ($${oneTimeTransitionCostUsd.toFixed(2)}) takes ${(oneTimeTransitionCostUsd / monthlySave).toFixed(1)} months to break even.`,
        )
      }
    }

    currentTotal += monthlyBeforeUsd
    projectedTotal += monthlyAfterUsd
    transitionTotal += oneTimeTransitionCostUsd
    globalWarnings.push(...warnings)

    cohortResults.push({
      label: c.label,
      objectCount: c.objectCount,
      actualGb: round(actualGb, 4),
      billableGbBefore: round(billableGbBefore, 4),
      billableGbAfter: round(billableGbAfter, 4),
      monthlyBeforeUsd: round(monthlyBeforeUsd, 2),
      monthlyAfterUsd: round(monthlyAfterUsd, 2),
      monthlyDeltaUsd: round(monthlyAfterUsd - monthlyBeforeUsd, 2),
      oneTimeTransitionCostUsd: round(oneTimeTransitionCostUsd, 2),
      skippedBySizeFilter,
      warnings,
    })
  }

  const monthlySavingsUsd = currentTotal - projectedTotal
  const breakEvenMonths =
    monthlySavingsUsd > 0 && transitionTotal > 0
      ? round(transitionTotal / monthlySavingsUsd, 2)
      : monthlySavingsUsd > 0
        ? 0
        : null

  const mpuMonthly = ((input.incompleteMultipartBytes ?? 0) / GB) * pricing.STANDARD.perGbMonthUsd
  const noncurrentMonthly =
    ((input.noncurrentVersionBytes ?? 0) / GB) * pricing.STANDARD.perGbMonthUsd

  let recommendation: string
  if (monthlySavingsUsd <= 0) {
    recommendation = `DO NOT transition blindly to ${input.targetClass}: monthly cost would increase by $${Math.abs(monthlySavingsUsd).toFixed(2)}/mo. Filter small objects (>= 128 KiB) or compact files first.`
  } else if (breakEvenMonths !== null && breakEvenMonths > 6) {
    recommendation = `Caution: saves $${monthlySavingsUsd.toFixed(2)}/mo, but one-time transition requests cost $${transitionTotal.toFixed(2)} (${breakEvenMonths} months payback). Consider applying only to objects >= 128 KiB or newly written data.`
  } else {
    recommendation = `Recommended: saves $${monthlySavingsUsd.toFixed(2)}/mo (payback ${breakEvenMonths ?? 0} months, transition fee $${transitionTotal.toFixed(2)}).`
  }

  return {
    pricingBasis: 'AWS S3 us-east-1 list rates (USD/month)',
    currentMonthlyUsd: round(currentTotal, 2),
    projectedMonthlyUsd: round(projectedTotal, 2),
    monthlySavingsUsd: round(monthlySavingsUsd, 2),
    oneTimeTransitionCostUsd: round(transitionTotal, 2),
    breakEvenMonths,
    hiddenWasteMonthlyUsd: {
      incompleteMultipartUsd: round(mpuMonthly, 2),
      noncurrentVersionsUsd: round(noncurrentMonthly, 2),
    },
    cohorts: cohortResults,
    warnings: globalWarnings,
    recommendation,
  }
}

function round(n: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(n * factor) / factor
}

export interface LifecyclePrefixStat {
  prefix: string
  totalObjects: number
  smallObjectCount: number
  smallBytes: number
  largeObjectCount: number
  largeBytes: number
  avgAgeDays?: number
}

export interface SynthesizedLifecycleOutput {
  bucket: string
  estimatedMonthlySavingsUsd: number
  skippedSmallObjects: number
  rulesCount: number
  s3LifecycleJson: { Rules: Array<Record<string, unknown>> }
  terraformHcl: string
  rationale: string[]
}

/**
 * Synthesize an optimal, 128 KiB-trap-free S3 Lifecycle policy + Terraform HCL
 * from real prefix size & age statistics (e.g., collected via DuckDB).
 */
export function synthesizeLifecyclePolicy(params: {
  bucket: string
  prefixes: LifecyclePrefixStat[]
  abortMultipartDays?: number
  noncurrentExpireDays?: number
  transitionDays?: number
  targetClass?: 'STANDARD_IA' | 'GLACIER_IR' | 'INTELLIGENT_TIERING'
}): SynthesizedLifecycleOutput {
  const abortDays = Math.max(1, params.abortMultipartDays ?? 7)
  const transitionDays = Math.max(30, params.transitionDays ?? 30)
  const targetClass = params.targetClass ?? 'STANDARD_IA'
  const rules: Array<Record<string, unknown>> = []
  const hclBlocks: string[] = []
  const rationale: string[] = []
  let totalSavings = 0
  let skippedSmall = 0

  // Always include AbortIncompleteMultipartUpload hygiene rule
  rules.push({
    ID: 'sagent-abort-incomplete-mpu',
    Status: 'Enabled',
    Filter: {},
    AbortIncompleteMultipartUpload: { DaysAfterInitiation: abortDays },
  })
  hclBlocks.push(
    [
      '  rule {',
      '    id     = "sagent-abort-incomplete-mpu"',
      '    status = "Enabled"',
      '    filter {}',
      '    abort_incomplete_multipart_upload {',
      `      days_after_initiation = ${abortDays}`,
      '    }',
      '  }',
    ].join('\n'),
  )
  rationale.push(
    `Added ${abortDays}-day AbortIncompleteMultipartUpload rule to eliminate silent MPU waste.`,
  )

  if (params.noncurrentExpireDays && params.noncurrentExpireDays > 0) {
    rules.push({
      ID: 'sagent-expire-noncurrent-versions',
      Status: 'Enabled',
      Filter: {},
      NoncurrentVersionExpiration: { NoncurrentDays: params.noncurrentExpireDays },
    })
    hclBlocks.push(
      [
        '  rule {',
        '    id     = "sagent-expire-noncurrent-versions"',
        '    status = "Enabled"',
        '    filter {}',
        '    noncurrent_version_expiration {',
        `      noncurrent_days = ${params.noncurrentExpireDays}`,
        '    }',
        '  }',
      ].join('\n'),
    )
    rationale.push(`Added ${params.noncurrentExpireDays}-day NoncurrentVersionExpiration rule.`)
  }

  for (const p of params.prefixes) {
    skippedSmall += p.smallObjectCount
    const largeGb = p.largeBytes / GB
    if (p.largeObjectCount <= 0 || largeGb < 0.01) {
      rationale.push(
        `Skipped prefix "${p.prefix || '/'}" from ${targetClass} transition: ${p.smallObjectCount} small objects (<128 KiB) would incur negative ROI.`,
      )
      continue
    }
    const sim = simulateLifecycle({
      targetClass,
      cohorts: [
        {
          label: `${p.prefix || '/'} (>=128KiB)`,
          objectCount: p.largeObjectCount,
          avgObjectBytes: Math.round(p.largeBytes / Math.max(1, p.largeObjectCount)),
          currentClass: 'STANDARD',
          expectedRetentionDays: Math.max(90, p.avgAgeDays ?? 120),
        },
      ],
    })
    if (sim.monthlySavingsUsd <= 0) {
      rationale.push(
        `Skipped prefix "${p.prefix || '/'}" — positive ROI threshold not met (${sim.recommendation}).`,
      )
      continue
    }
    totalSavings += sim.monthlySavingsUsd
    const safeId = `sagent-tier-${(p.prefix || 'root').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32)}`
    rules.push({
      ID: safeId,
      Status: 'Enabled',
      Filter: {
        And: {
          ...(p.prefix ? { Prefix: p.prefix } : {}),
          ObjectSizeGreaterThan: 131_072,
        },
      },
      Transitions: [{ Days: transitionDays, StorageClass: targetClass }],
    })
    hclBlocks.push(
      [
        '  rule {',
        `    id     = "${safeId}"`,
        '    status = "Enabled"',
        '    filter {',
        '      and {',
        ...(p.prefix ? [`        prefix                   = "${p.prefix}"`] : []),
        '        object_size_greater_than = 131072',
        '      }',
        '    }',
        '    transition {',
        `      days          = ${transitionDays}`,
        `      storage_class = "${targetClass}"`,
        '    }',
        '  }',
      ].join('\n'),
    )
    rationale.push(
      `Prefix "${p.prefix || '/'}": transition ${p.largeObjectCount} objects >= 128 KiB (${largeGb.toFixed(2)} GB) to ${targetClass} after ${transitionDays}d (~$${sim.monthlySavingsUsd.toFixed(2)}/mo savings; protected ${p.smallObjectCount} small files).`,
    )
  }

  const tfName = params.bucket.replace(/[^a-zA-Z0-9_]/g, '_')
  const terraformHcl = [
    `resource "aws_s3_bucket_lifecycle_configuration" "${tfName}_lifecycle" {`,
    `  bucket = "${params.bucket}"`,
    '',
    hclBlocks.join('\n\n'),
    '}',
  ].join('\n')

  return {
    bucket: params.bucket,
    estimatedMonthlySavingsUsd: round(totalSavings, 2),
    skippedSmallObjects: skippedSmall,
    rulesCount: rules.length,
    s3LifecycleJson: { Rules: rules },
    terraformHcl,
    rationale,
  }
}
