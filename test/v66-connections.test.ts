/** One bucket is one bucket, however it is reached, and the connection that was chosen is used. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildSystemPrompt } from '../src/agent/prompt.js'
import { parseIntent } from '../src/change/intent.js'
import { applyChange, proposeChange, proposeGoal } from '../src/change/kernel.js'
import { asKnownCloud } from '../src/drivers/identify.js'
import {
  connectionTarget,
  discoverAmbientConnections,
  getDriver,
  importDiscoveredConnection,
  listConnections,
  storeOf,
} from '../src/drivers/registry.js'
import { parseGoal } from '../src/goals/input.js'
import {
  probeEnvironment,
  resolveStorageProfile,
  upsertStorageProfile,
} from '../src/state/files.js'
import { inspectStorage } from '../src/tools/inspect.js'
import { propose } from '../src/tools/propose.js'
import { freshHome } from './helpers/home.js'

let env: ReturnType<typeof freshHome>
beforeEach(() => {
  env = freshHome()
})
afterEach(() => {
  vi.unstubAllEnvs()
  env.cleanup()
})

const save = (name: string, provider: string, region: string, endpoint?: string) =>
  upsertStorageProfile({
    name,
    provider: provider as 'aws',
    region,
    endpoint,
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
  })

const SAME: Record<string, Array<[provider: string, region: string, endpoint?: string]>> = {
  oss: [
    ['oss', 'oss-cn-hangzhou'],
    ['oss', 'oss-cn-hangzhou', 'https://oss-cn-hangzhou-internal.aliyuncs.com'],
    ['aws', 'us-east-1', 'https://s3.oss-cn-hangzhou.aliyuncs.com'],
    ['s3-compatible', 'cn-hangzhou', 's3.oss-cn-hangzhou-internal.aliyuncs.com'],
    ['aws', 'us-east-1', 'https://oss-accelerate.aliyuncs.com'],
  ],
  cos: [
    ['cos', 'ap-guangzhou'],
    ['aws', 'us-east-1', 'https://cos.ap-guangzhou.myqcloud.com'],
    ['s3-compatible', 'us-east-1', 'https://logs-125.cos.ap-guangzhou.myqcloud.com'],
  ],
  bos: [
    ['bos', 'bj'],
    ['aws', 'us-east-1', 'https://s3.bj.bcebos.com'],
    ['s3-compatible', 'gz', 'https://s3.gz.bcebos.com/'],
  ],
  r2: [
    ['r2', 'auto', 'https://acc.r2.cloudflarestorage.com'],
    ['aws', 'auto', 'https://acc.r2.cloudflarestorage.com/'],
  ],
  minio: [
    ['minio', 'us-east-1', 'http://127.0.0.1:9000'],
    ['s3-compatible', 'us-east-1', 'http://localhost:9000/'],
    ['aws', 'us-east-1', 'http://127.0.0.1:9000/'],
  ],
  aws: [
    ['aws', 'us-east-1'],
    ['s3-compatible', 'eu-west-1', 'https://s3.eu-west-1.amazonaws.com'],
  ],
}

describe('the cloud is known by its address', () => {
  it.each(Object.entries(SAME))('%s is one store through every connection', (cloud, list) => {
    for (const [i, [p, r, e]] of list.entries()) save(`c${i}`, p, r, e)
    expect(new Set(list.map((_, i) => storeOf(`c${i}`))).size).toBe(1)
    if (cloud !== 'minio' && cloud !== 'aws') {
      for (const [i, [, , endpoint]] of list.entries()) {
        if (!endpoint?.includes('accelerate')) expect(getDriver(`c${i}`).provider).toBe(cloud)
      }
    }
  })

  it('keeps different stores apart', () => {
    save('a', 'minio', 'us-east-1', 'http://127.0.0.1:9000')
    save('b', 'minio', 'us-east-1', 'http://127.0.0.1:9001')
    save('c', 'aws', 'us-east-1', 'https://acc1.r2.cloudflarestorage.com')
    save('d', 'aws', 'us-east-1', 'https://acc2.r2.cloudflarestorage.com')
    save('e', 'aws', 'us-east-1')
    save('f', 'aws', 'cn-north-1')
    save('g', 'aws', 'us-east-1', 'https://aliyuncs.com.evil.example')
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    expect(new Set(names.map(storeOf)).size).toBe(names.length)
    expect(getDriver('g').provider).toBe('s3-compatible')
  })

  it('does not take a server of your own at a cloud for the cloud', () => {
    const own = [
      'http://ec2-1-2-3-4.compute-1.amazonaws.com:9000',
      'http://ec2-9-9-9-9.compute-1.amazonaws.com:9000',
      'https://minio-1.us-east-1.elb.amazonaws.com',
      'https://s3-gateway.us-east-1.elb.amazonaws.com',
      'https://alb-x.cn-hangzhou.alb.aliyuncs.com',
      'https://lb-x.clb.myqcloud.com',
    ]
    for (const [i, e] of own.entries()) save(`own${i}`, i % 2 ? 'minio' : 'aws', 'us-east-1', e)
    for (const [i] of own.entries()) {
      expect(getDriver(`own${i}`).provider).toBe(i % 2 ? 'minio' : 's3-compatible')
      expect(getDriver(`own${i}`).getBucketTotals).toBeUndefined()
    }
    save('aws', 'aws', 'us-east-1')
    expect(new Set([...own.map((_, i) => storeOf(`own${i}`)), storeOf('aws')]).size).toBe(7)
  })

  it.each([
    's3.amazonaws.com',
    's3-us-west-2.amazonaws.com',
    's3.dualstack.eu-west-1.amazonaws.com',
    'logs.s3.eu-west-1.amazonaws.com',
    's3-accelerate.amazonaws.com',
    's3-accelerate.dualstack.amazonaws.com',
    's3-fips.us-east-1.amazonaws.com',
    's3.cn-north-1.amazonaws.com.cn',
    'bucket.vpce-0a-b.s3.us-east-1.vpce.amazonaws.com',
    's3express-use1-az4.us-east-1.amazonaws.com',
    's3.us-east-1.api.aws',
  ])('knows %s as AWS', (host) => {
    save('x', 'aws', 'us-east-1', `https://${host}`)
    expect(getDriver('x').provider).toBe('aws')
  })

  it.each([
    'oss.aliyuncs.com',
    'cn-hangzhou.oss.aliyuncs.com',
    'oss-accelerate-overseas.aliyuncs.com',
    'vpc100-oss-cn-hangzhou.aliyuncs.com',
    'ep-x.oss.cn-hangzhou.privatelink.aliyuncs.com',
    'ap-x.oss-cn-hangzhou.oss-accesspoint.aliyuncs.com',
  ])('knows %s as OSS', (host) => {
    save('x', 'aws', 'us-east-1', `https://${host}`)
    expect(storeOf('x')).toBe('oss')
  })

  it('takes region, bucket and address from the host', () => {
    const at = (endpoint: string) =>
      asKnownCloud({
        name: 'x',
        provider: 'aws',
        region: 'us-east-1',
        endpoint,
        accessKeyId: 'a',
        secretAccessKey: 'b',
      })
    expect(at('https://s3.oss-cn-beijing.aliyuncs.com')).toMatchObject({
      provider: 'oss',
      region: 'oss-cn-beijing',
      endpoint: undefined,
    })
    expect(at('https://logs.oss-cn-beijing-internal.aliyuncs.com')).toMatchObject({
      provider: 'oss',
      endpoint: 'https://oss-cn-beijing-internal.aliyuncs.com',
      defaultBucket: 'logs',
    })
    expect(at('https://logs-125.cos.ap-beijing.myqcloud.com')).toMatchObject({
      provider: 'cos',
      region: 'ap-beijing',
      endpoint: undefined,
      defaultBucket: 'logs-125',
    })
  })

  it('names the same target for a change through either connection', () => {
    save('native', 'bos', 'bj')
    save('imported', 'aws', 'us-east-1', 'https://s3.bj.bcebos.com')
    expect(connectionTarget('imported')).toEqual(connectionTarget('native'))
    expect(connectionTarget('imported').place).toBe('bos bj')
  })

  it.each(['bos', 'oss', 'cos', 'r2', 'minio'])(
    'a goal on a bucket of %s holds through another connection',
    async (cloud) => {
      const [own, other] = SAME[cloud]!
      save('own', ...own!)
      save('other', ...other!)
      const goal = proposeGoal({
        spec: parseGoal({
          kind: 'retention',
          keepDays: 90,
          connections: ['own'],
          buckets: ['b'],
        }),
        actor: 'human',
      })
      await applyChange(goal.id, { confirmed: true })
      for (const name of ['own', 'other']) {
        const stat = async (_b: string, key: string) => ({
          key,
          size: 1,
          etag: 'e',
          lastModified: new Date().toISOString(),
          metadata: {},
          tags: {},
        })
        Object.assign(getDriver(name), {
          statObject: stat,
          headVersion: stat,
          getVersioning: async () => 'Disabled',
          listObjectVersions: async () => ({ versions: [], truncated: false }),
        })
        await expect(
          proposeChange({
            connectionId: name,
            bucket: 'b',
            intent: { type: 'delete', items: [{ key: 'k' }] },
            actor: 'agent',
          }),
        ).rejects.toMatchObject({ code: 'goal' })
      }
    },
  )
})

describe('imports', () => {
  const file = (path: string, text: string) => {
    mkdirSync(join(homedir(), path, '..'), { recursive: true })
    writeFileSync(join(homedir(), path), text)
  }
  const found = (source: string) => discoverAmbientConnections().filter((c) => c.source === source)

  it('reads every spelling that ossutil allows, and every profile', () => {
    for (const [id, secret] of [
      ['accessKeyID', 'accessKeySecret'],
      ['accessKeyId', 'accessKeySecret'],
      ['access-key-id', 'access-key-secret'],
      ['access_key_id', 'access_key_secret'],
      ['ACCESSKEYID', 'ACCESSKEYSECRET'],
    ]) {
      file(
        '.ossutilconfig',
        `[default]\n${id} = AK\n${secret} = SK\nregion = cn-hangzhou\n[profile dev]\n${id}=AK2\n${secret}=SK2\nendpoint=oss-cn-beijing.aliyuncs.com\n[empty]\nregion=x\n`,
      )
      expect(found('ossutil')).toMatchObject([
        { suggestedName: 'aliyun-oss', accessKeyId: 'AK', region: 'oss-cn-hangzhou' },
        { suggestedName: 'aliyun-oss-dev', accessKeyId: 'AK2', region: 'oss-cn-beijing' },
      ])
    }
  })

  it('takes a cloud from the endpoint of an AWS profile', () => {
    const at = (endpoint: string) => {
      vi.stubEnv('AWS_ACCESS_KEY_ID', 'AK')
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'SK')
      vi.stubEnv('AWS_ENDPOINT_URL', endpoint)
      return found('aws-env')[0]
    }
    expect(at('https://s3.oss-cn-hangzhou.aliyuncs.com')).toMatchObject({
      provider: 'oss',
      region: 'oss-cn-hangzhou',
      endpoint: undefined,
    })
    expect(at('https://s3.bj.bcebos.com')).toMatchObject({ provider: 'bos', region: 'bj' })
    // AWS advice, such as a public access block, is wrong for a server that is not AWS.
    expect(at('http://127.0.0.1:9000')).toMatchObject({ provider: 's3-compatible' })
    expect(resolveStorageProfile().provider).toBe('s3-compatible')
    expect(at('https://vpce-1.s3.us-east-1.vpce.amazonaws.com')).toMatchObject({ provider: 'aws' })
  })

  it('an import does not become the default', () => {
    save('mine', 'bos', 'bj')
    file('.ossutilconfig', '[default]\naccessKeyId=AK\naccessKeySecret=SK\n')
    importDiscoveredConnection(found('ossutil')[0]!)
    expect(listConnections().filter((c) => c.isDefault)).toMatchObject([{ name: 'mine' }])
  })
})

describe('the connection that is meant', () => {
  it('is in the prompt, with the default one marked', () => {
    save('bos', 'bos', 'bj')
    save('ali', 'oss', 'oss-cn-hangzhou')
    const prompt = (connection?: string) =>
      buildSystemPrompt({
        env: probeEnvironment('/tmp'),
        skills: [],
        globalMemory: '',
        projectContext: '',
        connection,
        mode: 'default',
      })
    expect(prompt()).toMatch(/bos \(bos, bj, default\), ali \(oss, oss-cn-hangzhou\)/)
    expect(prompt()).not.toMatch(/current connection:/)
    expect(prompt('ali')).toMatch(/current connection: "ali"/)
  })

  it('is used by reads and by steps that name none', async () => {
    save('real', 'bos', 'bj')
    const ctx = { cwd: '/tmp', connection: 'sandbox' }
    expect(await inspectStorage({ operation: 'list_buckets' }, ctx)).toMatchObject({
      connectionId: 'sandbox',
    })
    const step = { type: 'folder', bucket: 'prod-datalake', prefix: 'new/' }
    const { change } = await propose({ goal: 'g', steps: [step] }, 'agent', {
      current: 'sandbox',
      allow: () => {},
    })
    expect(change.connectionId).toBe('sandbox')
  })
})

describe('what a change says', () => {
  it('names the fields a step needs', () => {
    expect(() =>
      parseIntent({ type: 'storage_class', items: [{ key: 'a' }], storageClass: 'IA' }),
    ).toThrow(/A step of type "storage_class" needs keys, storageClass$/)
    expect(() => parseIntent({ type: 'copy', keys: ['a'] })).toThrow(
      /needs destBucket and may have keys, prefixes, destConnectionId, destPrefix, base, destKey, storageClass$/,
    )
    expect(() => parseIntent({ type: 'nonsense' })).toThrow(/Invalid change: type/)
  })

  it('warns before objects become unreadable', async () => {
    const move = (storageClass: string, type: 'storage_class' | 'copy' = 'storage_class') =>
      proposeChange({
        connectionId: 'sandbox',
        bucket: 'prod-datalake',
        intent: {
          type,
          keys: ['reports/storage-cost-summary.csv'],
          storageClass,
          ...(type === 'copy' ? { destBucket: 'prod-datalake', destPrefix: 'x/' } : {}),
        } as never,
        actor: 'human',
      })
    const cold = /cannot be read until they are restored/
    expect((await move('GLACIER')).risks).toMatchObject([
      { code: 'cost', message: expect.stringMatching(cold) },
    ])
    expect((await move('DEEP_ARCHIVE', 'copy')).risks).toMatchObject([
      { message: expect.stringMatching(cold) },
    ])
    expect((await move('STANDARD_IA')).risks).toEqual([])
    // This class can be read at once.
    expect((await move('GLACIER_IR')).risks).toEqual([])
  })
})
