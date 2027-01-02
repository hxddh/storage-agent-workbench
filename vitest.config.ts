import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary'],
      include: [
        'src/change/**/*.ts',
        'src/state/**/*.ts',
        'src/engine/**/*.ts',
        'src/agent/**/*.ts',
        'src/safety/**/*.ts',
        'src/tools/**/*.ts',
        'src/goals/**/*.ts',
        'src/storage/**/*.ts',
        'src/drivers/**/*.ts',
        'src/web/**/*.ts',
        'src/cli/**/*.ts',
        'src/mcp-server.ts',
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
