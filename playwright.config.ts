import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from '@playwright/test'

const PORT = Number(process.env.SAGENT_E2E_PORT || '17488')
const TOKEN = process.env.SAGENT_E2E_TOKEN || 'sagent_pw_e2e'
const TEMP_HOME = mkdtempSync(join(tmpdir(), 'sagent-pw-e2e-'))

const SYSTEM_CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(
  (p) => existsSync(p),
)

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1440, height: 900 },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    launchOptions: !process.env.CI && SYSTEM_CHROME ? { executablePath: SYSTEM_CHROME } : undefined,
  },
  webServer: {
    command: `SAGENT_NO_UPDATE_CHECK=1 SAGENT_HOME=${TEMP_HOME} node dist/index.js --port ${PORT} --token ${TOKEN} --no-open`,
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 20_000,
  },
})
