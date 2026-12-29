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
        'src/agent/loop.ts',
        'src/safety/**/*.ts',
        'src/engine/analytics.ts',
        'src/engine/hcl.ts',
        'src/engine/inventory.ts',
        'src/engine/sql.ts',
        'src/engine/lance.ts',
        'src/engine/lakehouse.ts',
        'src/engine/ops.ts',
        'src/engine/preview.ts',
        'src/engine/search.ts',
        'src/mcp-server.ts',
        'src/tools/index.ts',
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
