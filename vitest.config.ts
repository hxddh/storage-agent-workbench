import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary'],
      include: [
        'src/contracts/**/*.ts',
        'src/agent/cards.ts',
        'src/safety/**/*.ts',
        'src/engine/analytics.ts',
        'src/engine/inventory.ts',
        'src/engine/sql.ts',
        'src/engine/lance.ts',
        'src/engine/lakehouse.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 85,
        statements: 80,
        branches: 70,
      },
    },
  },
})
