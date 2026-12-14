import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { beforeEach, describe, expect, it } from 'vitest'
import { AppDb } from '../db'
import type { Providers } from '../providers'
import type { ToolDeps } from './policy'
import { shellTool } from './shell'

const dir = mkdtempSync(join(tmpdir(), 'sa-shell-'))
let db: AppDb
let deps: ToolDeps
let n = 0

beforeEach(async () => {
  db = await AppDb.open(await openNodeSqliteDatabase(join(dir, `db-${++n}.sqlite`)))
  deps = {
    db,
    providers: {
      resolve: async () => {
        throw new Error('no account in a shell test')
      },
      regional: () => undefined,
      client: () => ({ send: async () => ({}) }),
    } as unknown as Providers,
    taskDir: () => join(dir, `task-${n}`),
    userDatasetsDir: join(dir, `user-datasets-${n}`),
    datasetsDir: () => join(dir, `datasets-${n}`),
    uploadsDir: () => join(dir, `uploads-${n}`),
    lang: () => 'en',
  }
})

async function run(command: string, timeout_ms?: number) {
  const tool = shellTool(deps) as unknown as {
    execute: (args: never, api: never, context: never) => Promise<unknown>
  }
  return (await tool.execute(
    { command, ...(timeout_ms !== undefined ? { timeout_ms } : {}) } as never,
    {
      conversationId: 'c1',
      callId: `call-${++n}`,
      output: () => undefined,
      details: async () => undefined,
    } as never,
    { abortSignal: new AbortController().signal } as never,
  )) as { output: { text?: string }[]; details: { status: string; note?: string | null } }
}

describe('shell', () => {
  it('runs a command in the task sandbox and returns its output', async () => {
    const result = await run('echo hello-from-shell')
    expect(result.details.status).toBe('done')
    expect(result.output[0]?.text).toContain('hello-from-shell')
  })

  it('reports a failing command without throwing', async () => {
    const result = await run('echo oops >&2; exit 3')
    expect(result.details.note).toBe('exit 3')
  })

  it('stops a command that runs too long', async () => {
    const result = await run('sleep 30', 1_000)
    expect(result.details.note).toBe('timed out')
  })

  it('hands the command no account or model keys', async () => {
    process.env.STORAGE_AGENT_TEST_SECRET = 'should-not-leak'
    try {
      const result = await run('env | grep STORAGE_AGENT || echo clean')
      expect(result.output[0]?.text).toContain('clean')
    } finally {
      delete process.env.STORAGE_AGENT_TEST_SECRET
    }
  })
})
