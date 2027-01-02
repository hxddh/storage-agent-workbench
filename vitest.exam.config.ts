/** Thirty tasks for a real model. They cost money, so they are not a part of `pnpm test`. */
import { defineConfig } from 'vitest/config'
import base from './vitest.config.js'

export default defineConfig({
  test: { ...base.test, include: ['test/exam/*.test.ts'], testTimeout: 600_000 },
})
