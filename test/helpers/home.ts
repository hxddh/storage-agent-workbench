import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearDriverCache, resetSandboxDriver } from '../../src/drivers/registry.js'
import { closeDb } from '../../src/state/db.js'

/** A fresh home directory and a fresh demo bucket. Returns how to remove them. */
export function freshHome(): { home: string; cleanup: () => void } {
  const before = process.env.SAGENT_HOME
  const home = mkdtempSync(join(tmpdir(), 'sagent-test-'))
  process.env.SAGENT_HOME = home
  resetSandboxDriver()
  clearDriverCache()
  return {
    home,
    cleanup: () => {
      closeDb()
      if (before === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = before
      rmSync(home, { recursive: true, force: true })
    },
  }
}
