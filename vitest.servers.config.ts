/** Tests against real S3 servers. They need the programs, so they are not a part of `pnpm test`. */
import { defineConfig } from 'vitest/config'
import base from './vitest.config.js'

export default defineConfig({
  test: { ...base.test, include: ['test/servers/*.test.ts'], testTimeout: 60_000 },
})
