/** Bugs of v61 in the audit, the file readers, the access evaluation and the cost numbers. */
import { describe, expect, it } from 'vitest'
import type { BucketGovernance, ObjectEntry, StorageDriver } from '../src/drivers/types.js'
import {
  auditExitCode,
  formatAuditTerminal,
  renderAuditHtml,
  runAudit,
} from '../src/engine/audit.js'
import { inspectCloudLakehouseDetailed } from '../src/engine/lakehouse.js'
import { previewObject } from '../src/engine/preview.js'
import { queryCloudObjectSql } from '../src/engine/sql.js'
import { evaluateAccess } from '../src/generated/eval-access.mjs'
import {
  classPricing,
  minimumBillableBytes,
  minimumStorageDays,
  simulateStorageTransition,
} from '../src/storage/cost.js'
import { startWebServer } from '../src/web/server.js'
import { bucketOf } from './helpers/bucket.js'
import { freshHome } from './helpers/home.js'

describe('audit', () => {
  const audit = (gov: Partial<BucketGovernance>, objects: number, storageClass = 'STANDARD') => {
    const keys = Array.from({ length: objects }, (_, i) => String(i).padStart(6, '0'))
    const driver = bucketOf(Object.fromEntries(keys.map((k) => [k, 'x'])))
    const list = driver.listObjects.bind(driver)
    return runAudit(
      Object.assign(driver, {
        listObjects: async (...args: Parameters<StorageDriver['listObjects']>) => {
          const page = await list(...args)
          return {
            ...page,
            objects: page.objects.map((o: ObjectEntry) => ({ ...o, storageClass })),
          }
        },
        getBucketGovernance: async () => ({
          bucket: 'b',
          provider: 'aws',
          region: 'r',
          versioning: 'Disabled',
          encryption: 'AES256',
          ownership: 'BucketOwnerEnforced',
          acl: 'private',
          publicAccessBlock: {
            blockPublicAcls: true,
            ignorePublicAcls: true,
            blockPublicPolicy: true,
            restrictPublicBuckets: true,
          },
          policy: null,
          lifecycleRules: [{ id: 'm', status: 'Enabled', abortIncompleteMultipartDays: 7 }],
          corsRules: [],
          incompleteMultiparts: [],
          ...gov,
        }),
      } as Partial<StorageDriver>),
      { bucket: 'b' },
    )
  }

  it('says that only the first objects were looked at', async () => {
    const report = await audit({}, 1500)
    expect(report).toMatchObject({ complete: true, bucketsSampled: 1 })
    expect(auditExitCode(report, 'medium')).toBe(0)
    for (const text of [formatAuditTerminal(report), renderAuditHtml(report)]) {
      expect(text).toContain('No issues found in its settings or in the first 1000 objects.')
      expect(text).toContain('not all of them. The score is about settings only.')
    }
    const small = await audit({}, 5)
    expect(small.bucketsSampled).toBe(0)
    expect(formatAuditTerminal(small)).toContain('No issues found by these checks.')
  })

  it('scores settings, not the objects it happened to see', async () => {
    const report = await audit({}, 5, 'STANDARD_IA')
    expect(report.buckets[0]!.findings).toMatchObject([
      { code: 'ACTIVE_SMALL_FILES_IN_IA', basis: 'objects' },
    ])
    expect(report.healthScore.score).toBe(100)
    expect(auditExitCode(report, 'high')).toBe(2)
  })

  it('reports grants to specific accounts', async () => {
    const report = await audit({ acl: 'custom' }, 1)
    expect(report.buckets[0]!.findings.map((f) => f.code)).toEqual(['CUSTOM_BUCKET_ACL'])
  })

  it('lists what the provider does not support as that, not as unread or safe', async () => {
    const report = await audit(
      { unsupportedSections: ['encryption', 'policy'], encryption: 'Unknown' },
      1,
    )
    expect(report.complete).toBe(true)
    expect(report.buckets[0]).toMatchObject({
      status: 'scanned',
      unreadable: [],
      unsupported: ['encryption', 'policy'],
      encryption: 'Not supported',
      findings: [],
    })
    for (const text of [formatAuditTerminal(report), renderAuditHtml(report)]) {
      expect(text).toContain('Not supported by this provider: encryption, policy')
    }
  })
})

describe('Delta tables', () => {
  const table = async (small: number, large: number) => {
    const add = (path: string, size: number) => JSON.stringify({ add: { path, size } })
    const log = [
      JSON.stringify({ protocol: { minReaderVersion: 1, minWriterVersion: 2 } }),
      JSON.stringify({ metaData: { id: '1', schemaString: '{"type":"struct","fields":[]}' } }),
      ...Array.from({ length: small }, (_, i) => add(`s${i}`, 1000)),
      ...Array.from({ length: large }, (_, i) => add(`l${i}`, 2 ** 28)),
    ].join('\n')
    const files = { [`t/_delta_log/${'0'.repeat(20)}.json`]: log }
    const { tables } = await inspectCloudLakehouseDetailed(bucketOf(files), 'b')
    return [tables[0]!.healthStatus, /OPTIMIZE/.test(tables[0]!.recommendations.join())]
  }

  it('have a status that agrees with the advice', async () => {
    expect(await table(3, 1000)).toEqual(['healthy', false])
    expect(await table(2, 0)).toEqual(['healthy', false])
    expect(await table(10, 5)).toEqual(['needs-compaction', true])
  })
})

/** Written by pyarrow: decimal(30,2) flat, in a list, in structs and in a map, and two doubles. */
const NESTED = Buffer.from(
  `
  UEFSMRUGFR4VHlwVBBUCFQQVABUEFQASHAAAAAMBAAAAAELtEjsL2CA6FBUGFT4VPlwVCBUEFQQVABUGFQQSHAAAAAMG
  A3sAAAAAAELtEjsL2CA6FP////////////////sVBhUgFSBcFQQVAhUEFQAVBhUAEhwAAAADAgAAAAAAQu0SOwvYIDoU
  FQYVJhUmXBUEFQIVBBUAFQgVBBIcAAAABAADBQAAAAAAAELtEjsL2CA6FBUGFRQVFFwVBBUCFQQVABUGFQQSHAAAAAQA
  AwIAAQAAAGsVBhUkFSRcFQQVAhUEFQAVBhUEEhwAAAAEAAMDAAAAAABC7RI7C9ggOhQVBhUkFSRcFQQVABUEFQAVBBUA
  EhwAAAAEAQAAAAAAAPh/AAAAAAAA8P8VBBn8EDUAGAZzY2hlbWEVCgAVDhUaFQIYBGZsYXQlChUEFTwsXBUEFTwAAAA1
  AhgEbGlzdBUCFQZMPAAAADUEGARsaXN0FQIAFQ4VGhUCGAdlbGVtZW50JQoVBBU8LFwVBBU8AAAANQIYAnN0FQQAFQ4V
  GhUCGAFhJQoVBBU8LFwVBBU8AAAANQIYAW4VAhUGTDwAAAA1BBgEbGlzdBUCADUCGAdlbGVtZW50FQIAFQ4VGhUCGAF4
  JQoVBBU8LFwVBBU8AAAANQIYA21hcBUCFQJMLAAAADUEGAlrZXlfdmFsdWUVBAAVDCUAGANrZXklAEwcAAAAFQ4VGhUC
  GAV2YWx1ZSUKFQQVPCxcFQQVPAAAABUKJQIYAWYAFgQZHBl8JgAcFQ4ZJQYAGRgEZmxhdBUMFgQWThZOJghJHBUAFQAV
  AgA8KQYZJgICAAAAJgAcFQ4ZJQYAGTgEbGlzdARsaXN0B2VsZW1lbnQVDBYIFm4WbiZWSRwVABUAFQIAPCkmBAQZRgAC
  AgQAAAAmABwVDhklBgAZKAJzdAFhFQwWBBZQFlAmxAFJHBUAFQAVAgA8KQYZNgIAAgAAACYAHBUOGSUGABlYAnN0AW4E
  bGlzdAdlbGVtZW50AXgVDBYEFlYWViaUAkkcFQAVABUCADwpJgQAGWYCAAAAAAIAAAAmABwVDBklBgAZOANtYXAJa2V5
  X3ZhbHVlA2tleRUMFgQWRBZEJuoCSRwVABUAFQIAPBYCGSYEABk2AgACAAAAJgAcFQ4ZJQYAGTgDbWFwCWtleV92YWx1
  ZQV2YWx1ZRUMFgQWVBZUJq4DSRwVABUAFQIAPCkmBAAZRgIAAAIAAAAmABwVChklBgAZGAFmFQwWBBZUFlQmggRJHBUA
  FQAVAgA8KQYZJgAEAAAAFs4EFgQmCBbOBAAoIHBhcnF1ZXQtY3BwLWFycm93IHZlcnNpb24gMjcuMC4wGXwcAAAcAAAc
  AAAcAAAcAAAcAAAcAAAA7wIAAFBBUjE=
`.replace(/\s/g, ''),
  'base64',
)

describe('Parquet values', () => {
  const driver = bucketOf({ 'n.parquet': NESTED })
  const exact = '12345678901234567890.12'

  it('keep every digit inside lists, structs and maps', async () => {
    const res = await previewObject(driver, 'b', 'n.parquet')
    const rows = res.kind === 'parquet' ? res.rows : []
    expect(rows).toEqual([
      {
        flat: exact,
        list: [exact, null, -0.05],
        st: { a: exact, n: [{ x: exact }] },
        map: { k: exact },
        f: 'NaN',
      },
      { flat: null, list: [], st: null, map: null, f: '-Infinity' },
    ])
    const sql = await queryCloudObjectSql(driver, 'b', 'n.parquet', 'SELECT list, st FROM data')
    expect(sql.rows[0]!.list).toBe(`[${exact},null,-0.05]`)
  })
})

describe('UTF-16 text', () => {
  const text = 'name,n\n北京,1\nx,2\n'
  const le = Buffer.from(`\ufeff${text}`, 'utf16le')
  const be = Buffer.from(le).swap16()
  const driver = bucketOf({
    'le.csv': le,
    'be.csv': be,
    'le.txt': le,
    'bare.csv': Buffer.from('name,n\nx,2\n', 'utf16le'),
  })

  it('is read in previews and SQL', async () => {
    for (const key of ['le.csv', 'be.csv']) {
      const res = await previewObject(driver, 'b', key)
      expect(res).toMatchObject({ kind: 'table', columns: ['name', 'n'], warnings: [] })
      const sql = await queryCloudObjectSql(driver, 'b', key, 'SELECT name FROM data WHERE n = 1')
      expect(sql.rows).toEqual([{ name: '北京' }])
    }
    expect(await previewObject(driver, 'b', 'le.txt')).toMatchObject({
      kind: 'text',
      text,
      editable: false,
      readOnlyReason: 'not_utf8',
    })
  })

  it('without a byte order mark gets a clear error', async () => {
    const query = queryCloudObjectSql(driver, 'b', 'bare.csv', 'SELECT * FROM data')
    await expect(query).rejects.toThrow(/may be UTF-16/)
  })
})

describe('access evaluation', () => {
  const allow = (Action: string) => ({ Statement: [{ Effect: 'Allow', Action, Resource: '*' }] })
  const full = allow('*')
  const denyOnly = {
    Statement: [{ Effect: 'Deny', Action: 's3:DeleteBucket', Resource: '*' }],
  }
  const evaluate = (scpPolicy: unknown) =>
    evaluateAccess(
      {
        action: 's3:GetObject',
        bucket: 'b',
        key: 'k',
        principalArn: 'arn:aws:iam::111111111111:user/u',
      },
      {
        bucketOwnerAccountId: '111111111111',
        bucketPolicy: null,
        identityPolicy: allow('s3:GetObject'),
        ownershipControls: 'BucketOwnerEnforced',
        scpPolicy,
      },
    )

  it('does not take policies of one level for levels', () => {
    expect(evaluate([full, denyOnly]).decision).toBe('ALLOW')
    expect(evaluate([[full], [denyOnly, full]]).decision).toBe('ALLOW')
    expect(evaluate([[full], [allow('ec2:*'), denyOnly]]).decision).toBe('IMPLICIT_DENY')
    // The same level or two? The answer depends on it.
    const unsure = evaluate([full, allow('ec2:*')])
    expect(unsure.decision).toBe('INDETERMINATE')
    expect(String(unsure.unknowns)).toMatch(/same level/)
  })

  it('uses the partition of the bucket for callers without an ARN', () => {
    const bucketPolicy = {
      Statement: [
        {
          Effect: 'Allow',
          Principal: '*',
          Action: 's3:GetObject',
          Resource: 'arn:aws-cn:s3:::b/*',
        },
      ],
    }
    const res = evaluateAccess(
      { action: 's3:GetObject', bucket: 'b', key: 'k' },
      {
        bucketOwnerAccountId: '111111111111',
        bucketPolicy,
        bucketBpa: null,
        accountBpa: null,
        ownershipControls: 'BucketOwnerEnforced',
      },
    )
    expect(res.decision).toBe('ALLOW')
  })
})

describe('storage prices', () => {
  const move = (toTier: string, fromTier?: string) =>
    simulateStorageTransition({ objectCount: 1e6, avgObjectBytes: 2 ** 20, fromTier, toTier })

  it('accepts the names S3 uses and lists the valid ones', () => {
    expect(move('glacier').toTier).toBe('GLACIER_FLEXIBLE')
    expect(() => move('COLDEST')).toThrow(
      /Unknown storage tier "COLDEST".*STANDARD_IA.*COS_ARCHIVE/,
    )
    expect(() => move('STANDARD_IA', 'constructor')).toThrow(/Unknown storage tier/)
  })

  it('counts the fee of a move to R2 Infrequent Access', () => {
    const sim = move('R2_IA', 'R2_STANDARD')
    expect(sim.oneTimeTransitionFeeUsd).toBe(9)
    expect(sim.warnings.join()).toMatch(/\$0\.01 per GB/)
  })

  it('has no price for BOS, but its documented minimums', () => {
    expect(classPricing('bos', 'STANDARD')).toBeUndefined()
    expect(minimumBillableBytes('bos', 'ARCHIVE')).toBe(64 * 1024)
    expect(minimumBillableBytes('bos', 'COLD')).toBe(0)
    expect(minimumStorageDays('bos', 'ARCHIVE')).toBe(180)
  })
})

it('serves totals alone, or one folder within the asked budget', async () => {
  const env = freshHome()
  const srv = await startWebServer({ cwd: env.home, mode: 'default', port: 0, token: 'token-1234' })
  try {
    const get = async (query: string) => {
      const url = `${srv.url}/api/analytics/space?conn=sandbox&bucket=prod-datalake${query}`
      const res = await fetch(url, { headers: { authorization: `Bearer ${srv.token}` } })
      return { status: res.status, body: (await res.json()) as Record<string, any> }
    }
    const { body } = await get('')
    expect(body.totals.state).toMatch(/known/)
    expect(body.folder).toBeUndefined()
    const small = (await get('&folder=1&budget=2')).body.folder
    expect(small).toMatchObject({ requestBudget: 2, state: 'stopped' })
    expect(small.folders.length).toBeGreaterThan(3)
    const full = (await get('&folder=1&prefix=raw-iot-tiny/')).body.folder
    expect(full).toMatchObject({ state: 'complete', requestBudget: 1000, prefix: 'raw-iot-tiny/' })
    expect((await get('&folder=1&budget=5000')).status).toBe(400)
  } finally {
    await srv.close()
    env.cleanup()
  }
})
