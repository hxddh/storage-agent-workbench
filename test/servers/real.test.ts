/**
 * The same work a person does, against S3 servers that are not ours: MinIO and Versity Gateway.
 * S3_SERVERS names the folder that holds the programs `minio` and `versitygw`.
 */

import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { PutBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readBucket } from '../../src/change/config.js'
import {
  applyChange,
  proposeChange,
  proposeGoal,
  proposePlan,
  proposeUndo,
} from '../../src/change/kernel.js'
import type { Intent } from '../../src/change/types.js'
import { getDriver } from '../../src/drivers/registry.js'
import type { StorageDriver } from '../../src/drivers/types.js'
import { runAudit } from '../../src/engine/audit.js'
import { checkConnection } from '../../src/engine/checkup.js'
import { parseGoal } from '../../src/goals/input.js'
import { overview, refreshOverview } from '../../src/goals/overview.js'
import { listGoals } from '../../src/goals/store.js'
import { findUnmanaged, unmanaged } from '../../src/goals/unmanaged.js'
import { resolveStorageProfile, upsertStorageProfile } from '../../src/state/files.js'

const programs = process.env.S3_SERVERS
if (!programs) throw new Error('S3_SERVERS must name the folder with minio and versitygw.')

const USER = 'admin1234'
const SECRET = 'admin12345678'
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })

const SERVERS = {
  minio: (dir: string, port: number, extra: number) => ({
    args: ['server', join(dir, 'data'), '--address', `127.0.0.1:${port}`].concat([
      '--console-address',
      `127.0.0.1:${extra}`,
    ]),
    env: { MINIO_ROOT_USER: USER, MINIO_ROOT_PASSWORD: SECRET },
  }),
  versitygw: (dir: string, port: number) => ({
    args: ['--port', `127.0.0.1:${port}`, 'posix', '--versioning-dir'].concat([
      join(dir, 'versions'),
      join(dir, 'data'),
    ]),
    env: { ROOT_ACCESS_KEY: USER, ROOT_SECRET_KEY: SECRET },
  }),
}

describe.each(['minio', 'versitygw'] as const)('%s', (name) => {
  const minio = name === 'minio'
  const dir = mkdtempSync(join(tmpdir(), `${name}-`))
  const bucket = 'team-data'
  const other = 'team-logs'
  let server: ChildProcess
  let driver: StorageDriver
  let said = ''

  beforeAll(async () => {
    for (const d of ['data', 'versions']) mkdirSync(join(dir, d))
    const port = await freePort()
    const { args, env } = SERVERS[name](dir, port, await freePort())
    server = spawn(join(programs, name), args, { env: { ...process.env, ...env, HOME: dir } })
    for (const out of [server.stdout, server.stderr]) out?.on('data', (d) => (said += d))
    upsertStorageProfile({
      name,
      provider: minio ? 'minio' : 's3-compatible',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: USER,
      secretAccessKey: SECRET,
      forcePathStyle: true,
    })
    driver = getDriver(name)
    for (let n = 0; ; n++) {
      try {
        await driver.listBuckets()
        break
      } catch (err) {
        if (n > 100 || server.exitCode !== null) throw new Error(`${name}: ${err}\n${said}`)
        await new Promise((r) => setTimeout(r, 200))
      }
    }
    for (const b of [bucket, other]) await run(b, { type: 'create_bucket' })
    const days = ['2023-12-27', '2024-06-01', '2026-01-01', '2026-06-01']
    for (const b of [bucket, other]) {
      for (const d of days) await driver.putObject(b, `logs/dt=${d}/a.log`, Buffer.from(d))
    }
    await driver.putObject(bucket, 'notes/a b.txt', Buffer.from('one\n'), {
      contentType: 'text/plain',
    })
  }, 60_000)
  afterAll(() => {
    server?.kill()
    rmSync(dir, { recursive: true, force: true })
  })

  const run = async (b: string, intent: Intent) => {
    const change = await proposeChange({ connectionId: name, bucket: b, intent, actor: 'human' })
    const done = await applyChange(change.id, { confirmed: true })
    expect(done.receipt?.error).toBeUndefined()
    expect(done.status).toBe('applied')
    return done
  }
  const text = async (key: string) =>
    Buffer.from(await driver.getObjectRange(bucket, key, 0, 99)).toString()

  it('never moves an object onto itself through a second connection', async () => {
    const profile = resolveStorageProfile(name)
    const endpoint = profile.endpoint!.replace('127.0.0.1', 'localhost')
    upsertStorageProfile({ ...profile, name: `${name}-alias`, endpoint })
    const steps = [
      {
        type: 'copy',
        keys: ['notes/a b.txt'],
        destConnectionId: `${name}-alias`,
        destBucket: bucket,
      },
      { type: 'delete', items: [{ key: 'notes/a b.txt' }] },
    ] as Intent[]
    const plan = proposePlan({
      goal: 'move',
      steps: steps.map((intent) => ({ connectionId: name, bucket, intent })),
      actor: 'human',
    })
    await expect(plan).rejects.toThrow(/only copy/)
  })

  it('answers every read of the connection check', async () => {
    const { items } = await checkConnection(driver, bucket)
    expect(items.filter((i) => i.result === 'failed')).toEqual([])
    const audit = await runAudit(driver, { bucket })
    expect(audit.incompleteReasons).toEqual([])
  })

  it('saves an edited object only when nobody else changed it', async () => {
    const { etag } = await driver.statObject(bucket, 'notes/a b.txt')
    await driver.putObject(bucket, 'notes/a b.txt', Buffer.from('two\n'), { ifMatch: etag })
    expect(await text('notes/a b.txt')).toBe('two\n')
    if (minio) {
      await expect(
        driver.putObject(bucket, 'notes/a b.txt', Buffer.from('three\n'), { ifMatch: etag }),
      ).rejects.toThrow()
      expect(await text('notes/a b.txt')).toBe('two\n')
    }
  })

  it('copies, tags, deletes and restores', async () => {
    await run(bucket, {
      type: 'copy',
      keys: ['notes/a b.txt'],
      destBucket: other,
      destPrefix: 'c/',
    })
    expect((await driver.listObjects(other, { prefix: 'c/', delimiter: '' })).objects).toHaveLength(
      1,
    )
    await run(bucket, { type: 'tags', key: 'notes/a b.txt', tags: { team: 'ops' } })
    expect((await driver.statObject(bucket, 'notes/a b.txt')).tags).toEqual({ team: 'ops' })
    const admin = new S3Client({
      endpoint: driver.endpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: USER, secretAccessKey: SECRET },
    })
    await admin.send(
      new PutBucketVersioningCommand({
        Bucket: bucket,
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    )
    expect(await driver.getVersioning(bucket)).toBe('Enabled')
    await driver.putObject(bucket, 'gone.txt', Buffer.from('x'))
    await run(bucket, { type: 'delete', items: [{ key: 'gone.txt' }] })
    await run(bucket, { type: 'undelete', keys: ['gone.txt'] })
    expect(await text('gone.txt')).toBe('x')
  })

  it('moves, renames and deletes whole folders', async () => {
    const files = {
      'work/a b.txt': 'a',
      'work/deep/é+1.txt': 'bb',
      'work/deep/': '',
      'works.txt': 'c',
    }
    for (const [key, body] of Object.entries(files)) {
      await driver.putObject(other, key, Buffer.from(body))
    }
    const keys = async (b: string, prefix: string) =>
      (await driver.listObjects(b, { prefix, delimiter: '' })).objects.map((o) => o.key).sort()

    const renamed = await run(other, {
      type: 'move',
      prefixes: ['work/'],
      base: 'work/',
      destBucket: other,
      destPrefix: 'done/',
    })
    expect(await keys(other, 'work')).toEqual(['works.txt'])
    expect(await keys(other, 'done/')).toEqual(['done/a b.txt', 'done/deep/', 'done/deep/é+1.txt'])
    const back = await proposeUndo(renamed.id, { actor: 'human' })
    expect((await applyChange(back.id, { confirmed: true })).status).toBe('applied')
    expect(await keys(other, 'done/')).toEqual([])
    expect(await keys(other, 'work/')).toHaveLength(3)

    await run(other, {
      type: 'move',
      prefixes: ['work/'],
      destBucket: bucket,
      destPrefix: 'from other/',
    })
    expect(await keys(other, 'work/')).toEqual([])
    const there = await keys(bucket, 'from other/')
    expect(there).toHaveLength(3)
    expect(await text(there.find((k) => k.endsWith('1.txt'))!)).toBe('bb')
    await run(bucket, { type: 'delete', items: [], prefixes: ['from other/'] })
    expect(await keys(bucket, 'from other/')).toEqual([])
    await run(other, { type: 'delete', items: [{ key: 'works.txt' }] })
  })

  it.runIf(minio)('changes the storage class of an object', async () => {
    await run(bucket, {
      type: 'storage_class',
      keys: ['notes/a b.txt'],
      storageClass: 'REDUCED_REDUNDANCY',
    })
    const { storageClass } = await driver.statObject(bucket, 'notes/a b.txt')
    expect(storageClass).toBe('REDUCED_REDUNDANCY')
  })

  it.runIf(minio)(
    'finds data without a rule in every bucket and manages it with one plan',
    async () => {
      const which = { connection: name }
      await findUnmanaged(which)
      expect(unmanaged(which).notRead).toEqual([])
      const folders = () => unmanaged(which).folders.map((f) => `${f.bucket}/${f.prefix}`)
      expect(folders().sort()).toEqual(['team-data/logs/', 'team-logs/logs/'])

      const goal = proposeGoal({
        spec: parseGoal({
          kind: 'retention',
          deleteAfterDays: 90,
          connections: [name],
          prefixes: ['logs/'],
        }),
        actor: 'human',
      })
      await applyChange(goal.id, { confirmed: true })
      const { id } = listGoals().find((g) => g.scope.connections.includes(name))!
      const plan = await proposePlan({
        goal: 'logs go after 90 days',
        steps: [bucket, other].map((b) => ({
          connectionId: name,
          bucket: b,
          intent: { type: 'goal', goal: id },
        })),
        actor: 'human',
      })
      const done = await applyChange(plan.id, { confirmed: true })
      expect(done.status).toBe('applied')
      await refreshOverview({ force: true })
      const report = overview().goals.find((g) => g.goal.id === id)!
      expect(report.counts).toEqual({ met: 2, unmet: 0, unknown: 0, exempt: 0 })
      expect(folders()).toEqual([])
      const { lifecycleRules } = await readBucket(driver, bucket)
      expect(lifecycleRules).toContainEqual(
        expect.objectContaining({ prefix: 'logs/', expirationDays: 90, status: 'Enabled' }),
      )
      // The bucket keeps old versions, so those need a rule too.
      expect(lifecycleRules).toContainEqual(
        expect.objectContaining({ prefix: 'logs/', noncurrentExpirationDays: 90 }),
      )
    },
  )

  it('passes the check for real accounts, which leaves the bucket as it was', async () => {
    const before = await readBucket(driver, bucket)
    const objects = async () => (await driver.listObjectVersions(bucket)).versions.length
    const count = await objects()
    const out = join(dir, 'result.json')
    const script = resolve(import.meta.dirname, '../../scripts/check-cloud.mjs')
    const args = [script, '--connection', name, '--bucket', bucket, '--write', '--out', out]
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: dir }).catch(
      (err) => {
        throw new Error(err.stdout || err.message)
      },
    )
    const result = readFileSync(out, 'utf8')
    const of = (what: string) =>
      JSON.parse(result).items.find((i: { what: string }) => i.what === what)?.result
    expect(of('Upload')).toBe('ok')
    expect(of('Copy')).toBe('ok')
    expect(of('Nothing is left behind')).toBe('ok')
    expect(of(minio ? 'Add and undo a lifecycle rule' : 'Add and undo a CORS rule')).toBe('ok')
    for (const text of [stdout, result]) {
      expect(text).not.toContain(bucket)
      expect(text).not.toContain(USER)
      expect(text).not.toContain(SECRET)
    }
    expect((await readBucket(driver, bucket)).versions).toEqual(before.versions)
    expect(await objects()).toBe(count)
  })

  it.runIf(!minio)('says that rules cannot be seen, not that there are none', async () => {
    await findUnmanaged({ connection: name })
    const { folders, notRead } = unmanaged({ connection: name })
    expect(folders).toEqual([])
    expect(notRead).toHaveLength(2)
    expect(notRead[0]!.error).toMatch(/does not show its lifecycle rules/)
  })

  it.runIf(minio)('does not offer encryption again that the server has no keys for', async () => {
    const offered = async () =>
      (await runAudit(driver, { bucket })).buckets[0]!.findings.find(
        (f) => f.code === 'NO_DEFAULT_ENCRYPTION',
      )
    expect(await offered()).toMatchObject({ severity: 'info', fix: 'enable_encryption' })
    await expect(driver.putBucketEncryption!(bucket, { algorithm: 'AES256' })).rejects.toThrow()
    expect(driver.lacksKms).toBe(true)
    expect((await offered())!.fix).toBeUndefined()
  })

  it('takes uploads in parts, and deletes, rules and policies with an MD5', async () => {
    const big = Buffer.alloc(17 * 1024 * 1024, 'part')
    await driver.putObject(other, 'big.bin', big)
    expect((await driver.statObject(other, 'big.bin')).size).toBe(big.length)
    const done = await driver.deleteObjects(other, [{ key: 'big.bin' }, { key: 'not there' }])
    expect(done.errors).toEqual([])
    const policy = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: ['*'] },
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${other}/open/*`],
        },
      ],
    }
    await driver.putBucketPolicy!(other, policy)
    expect((await driver.getBucketGovernance(other)).policy).toMatchObject({
      Statement: [{ Effect: 'Allow' }],
    })
    await driver.putBucketPolicy!(other, null)
  })

  it.runIf(minio)('does not offer what MinIO refuses', async () => {
    const goal = proposeGoal({
      spec: parseGoal({ kind: 'cleanup', uploadsDays: 3, connections: [name] }),
      actor: 'human',
    })
    await applyChange(goal.id, { confirmed: true })
    await refreshOverview({ force: true })
    const report = overview().goals.find((g) => g.goal.rule.kind === 'cleanup')!
    expect(report.counts.unknown).toBe(2)
    expect(report.buckets[0]!.why[0]).toMatch(/MinIO removes unfinished uploads/)
  })
})
