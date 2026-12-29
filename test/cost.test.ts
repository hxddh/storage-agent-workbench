import { describe, expect, it } from 'vitest'
import { formatCostTerminal, simulateStorageTransition } from '../src/storage/cost.js'

const KIB = 1024
const MIB = 1024 * KIB

describe('moving objects to a colder tier', () => {
  it('warns that small objects cost more in STANDARD_IA', () => {
    const trap = simulateStorageTransition({
      objectCount: 1_000_000,
      avgObjectBytes: 20 * KIB,
      fromTier: 'STANDARD',
      toTier: 'STANDARD_IA',
    })
    expect(trap.verdict).toBe('TRAP_MORE_EXPENSIVE')
    expect(trap.monthlySavingsUsd).toBeLessThan(0)
    expect(trap.oneTimeTransitionFeeUsd).toBe(10)
    const text = formatCostTerminal(trap)
    expect(text).toContain('TRAP: MORE EXPENSIVE')
    expect(text).toContain('128 KiB')
  })

  it('warns when objects are deleted before the minimum storage time', () => {
    const early = simulateStorageTransition({
      objectCount: 10_000,
      avgObjectBytes: 5 * MIB,
      fromTier: 'STANDARD',
      toTier: 'GLACIER_IR',
      expectedRetentionDays: 10,
    })
    expect(early.verdict).toBe('EARLY_DELETION_RISK')
  })

  it('recommends a move that pays for itself within a month', () => {
    const good = simulateStorageTransition({
      objectCount: 50_000,
      avgObjectBytes: 20 * MIB,
      fromTier: 'STANDARD',
      toTier: 'STANDARD_IA',
      expectedRetentionDays: 180,
    })
    expect(good.verdict).toBe('RECOMMENDED')
    expect(good.monthlySavingsUsd).toBeGreaterThan(9)
    expect(good.breakevenMonths).toBeGreaterThan(0)
    expect(good.breakevenMonths).toBeLessThan(1)
  })
})
