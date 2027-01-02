import { describe, expect, it } from 'vitest'
import type { BucketGovernance, CloudProvider, StorageDriver } from '../src/drivers/types.js'
import {
  auditExitCode,
  formatAuditTerminal,
  parseFailOn,
  renderAuditHtml,
  runAudit,
  runDemoAudit,
} from '../src/engine/audit.js'
import {
  hasRestrictiveCondition,
  isWildcardPrincipal,
  lockoutStatements,
  publicStatements,
} from '../src/storage/policy-eval.js'

const ON = {
  blockPublicAcls: true,
  ignorePublicAcls: true,
  blockPublicPolicy: true,
  restrictPublicBuckets: true,
}

function fakeDriver(
  provider: CloudProvider,
  gov: Partial<BucketGovernance> | ((bucket: string) => Partial<BucketGovernance>) = {},
  over: Partial<StorageDriver> = {},
): StorageDriver {
  const write = async () => {}
  return {
    id: 'fake',
    provider,
    region: 'r1',
    listBuckets: async () => [{ name: 'b1' }],
    listObjects: async (bucket: string) => ({
      bucket,
      prefix: '',
      folders: [],
      objects: [],
      truncated: false,
    }),
    listObjectVersions: async () => ({ versions: [], truncated: false }),
    getBucketGovernance: async (bucket: string) => ({
      bucket,
      provider,
      region: 'r1',
      versioning: 'Disabled',
      encryption: 'AES256',
      ownership: 'BucketOwnerEnforced',
      acl: 'private',
      publicAccessBlock: provider === 'aws' ? ON : undefined,
      policy: null,
      lifecycleRules: [{ id: 'mpu', status: 'Enabled', abortIncompleteMultipartDays: 7 }],
      corsRules: [],
      incompleteMultiparts: [],
      ...(typeof gov === 'function' ? gov(bucket) : gov),
    }),
    putBucketPublicAccessBlock: provider === 'aws' ? write : undefined,
    putBucketPolicy: provider === 'aws' ? write : undefined,
    putBucketLifecycle: write,
    ...over,
  } as unknown as StorageDriver
}

const codes = async (driver: StorageDriver) =>
  (await runAudit(driver)).buckets.flatMap((b) => b.findings.map((f) => f.code))
const find = async (driver: StorageDriver, code: string) =>
  (await runAudit(driver)).buckets.flatMap((b) => b.findings).find((f) => f.code === code)

describe('runAudit coverage', () => {
  it('finds nothing in a clean, fully read bucket', async () => {
    const report = await runAudit(fakeDriver('aws'))
    expect(report.buckets[0]!.findings).toEqual([])
    expect(report).toMatchObject({ complete: true, bucketsTotal: 1, bucketsScanned: 1 })
    expect(report).not.toHaveProperty('healthScore')
    expect(auditExitCode(report, 'critical')).toBe(0)
  })

  it('keeps going past a broken bucket', async () => {
    const report = await runAudit(
      fakeDriver(
        'oss',
        (b) => {
          if (b === 'bad') throw new Error('wrong region')
          return {}
        },
        { listBuckets: async () => [{ name: 'ok' }, { name: 'bad' }, { name: 'ok2' }] },
      ),
    )
    expect(report.buckets.map((b) => b.status)).toEqual(['scanned', 'failed', 'scanned'])
    expect(report).toMatchObject({ complete: false, bucketsTotal: 3, bucketsScanned: 2 })
    expect(report.incompleteReasons.join()).toContain('wrong region')
    expect(auditExitCode(report, 'critical')).toBe(3)
    const html = renderAuditHtml(report)
    expect(html).toContain('This audit is incomplete')
    expect(html).toContain('NOT READ')
    for (const text of [html, formatAuditTerminal(report)])
      expect(text).not.toMatch(/score|\d+ ?\/ ?100/i)
  })

  it('says how many buckets the time was not enough for', async () => {
    const listBuckets = async () => Array.from({ length: 5 }, (_, i) => ({ name: `b${i}` }))
    const report = await runAudit(fakeDriver('aws', {}, { listBuckets }), { timeLimitMs: 0 })
    expect(report).toMatchObject({ bucketsTotal: 5, bucketsScanned: 1, complete: false })
  })

  it.each([
    ['a section', { unreadableSections: ['policy' as const] }, {}],
    ['multiparts', { unreadableSections: ['multiparts' as const] }, {}],
    ['a missing OSS ACL', { acl: undefined }, {}],
    ['objects', {}, { listObjects: () => Promise.reject(new Error('403')) }],
    [
      'versions',
      { versioning: 'Enabled' as const },
      { listObjectVersions: () => Promise.reject(new Error('403')) },
    ],
  ])('treats unreadable %s as incomplete', async (_name, gov, over) => {
    const report = await runAudit(fakeDriver('oss', gov, over))
    expect(report.buckets[0]!.status).toBe('partial')
    expect(report.complete).toBe(false)
  })

  it('does not call an empty bucket list healthy', async () => {
    const report = await runAudit(fakeDriver('aws', {}, { listBuckets: async () => [] }))
    expect(report.complete).toBe(false)
  })

  it('stops when aborted', async () => {
    await expect(runAudit(fakeDriver('aws'), { signal: AbortSignal.abort() })).rejects.toThrow()
  })

  it('states sampling and follows pages up to the limit', async () => {
    const page = (o?: { cursor?: string; maxKeys?: number }) => ({
      objects: Array.from({ length: o?.maxKeys ?? 0 }, (_, i) => ({
        key: `${o?.cursor ?? 0}-${i}`,
        name: '',
        isFolder: false,
        size: 1024,
        storageClass: 'STANDARD_IA',
      })),
      truncated: true,
      nextCursor: 'n',
    })
    const driver = fakeDriver('aws', {}, {
      listObjects: async (_b: string, o?: { cursor?: string; maxKeys?: number }) => page(o),
    } as unknown as Partial<StorageDriver>)
    const report = await runAudit(driver, { sampleObjects: 1500 })
    expect(report.buckets[0]).toMatchObject({ sampledObjects: 1500, sampleTruncated: true })
    expect(report.complete).toBe(true)
    const f = report.buckets[0]!.findings.find((x) => x.code === 'ACTIVE_SMALL_FILES_IN_IA')
    expect(f?.detail).toContain('a sample, not the whole bucket')
    expect(JSON.stringify(report)).not.toMatch(/Usd|\$\d/)
    expect(formatAuditTerminal(report)).toContain('first 1500 objects sampled')
  })
})

describe('runAudit rules', () => {
  it('treats a missing AWS Block Public Access config as off', async () => {
    const f = await find(fakeDriver('aws', { publicAccessBlock: null }), 'BPA_MISSING')
    // Nothing is public now: it only could become so.
    expect(f).toMatchObject({ severity: 'medium', fix: 'enable_bpa' })
    const open = { publicAccessBlock: null, acl: 'public-read' }
    expect(await find(fakeDriver('aws', open), 'BPA_MISSING')).toMatchObject({
      severity: 'critical',
    })
    expect(f?.detail).toContain('Account-level Block Public Access is not visible')
  })

  it('offers fixes only where the driver can write the section', async () => {
    const policy = { Statement: [{ Effect: 'Allow', Principal: ['*'], Action: ['oss:GetObject'] }] }
    expect((await find(fakeDriver('oss', { policy }), 'PUBLIC_BUCKET_POLICY'))?.fix).toBeUndefined()
    const open = fakeDriver('aws', { policy, publicAccessBlock: null })
    expect((await find(open, 'PUBLIC_BUCKET_POLICY'))?.fix).toBe('remove_public_policy')
    // While it is blocked, it lets nobody in, and a goal that says "not public" agrees.
    const shut = fakeDriver('aws', { policy })
    expect(await find(shut, 'PUBLIC_BUCKET_POLICY')).toBeUndefined()
    expect(await find(shut, 'PUBLIC_POLICY_BLOCKED')).toMatchObject({ severity: 'info' })
  })

  it('knows that OSS lets nobody in while Block Public Access is on', async () => {
    const policy = { Statement: [{ Effect: 'Allow', Principal: ['*'], Action: ['oss:GetObject'] }] }
    const bucket = { policy, acl: 'public-read' }
    const codes = async (publicBlocked: boolean) =>
      (await runAudit(fakeDriver('oss', { ...bucket, publicBlocked }))).buckets[0]!.findings.filter(
        (f) => f.code.startsWith('PUBLIC_') && f.severity !== 'info',
      ).map((f) => f.code)
    expect(await codes(true)).toEqual([])
    expect(await codes(false)).toEqual(['PUBLIC_BUCKET_ACL', 'PUBLIC_BUCKET_POLICY'])
  })

  it('raises the small-object hint only where small objects really move, and never with a fix', async () => {
    const rules = (storageClass: string, minObjectSizeBytes?: number) => ({
      lifecycleRules: [
        {
          id: 'x',
          status: 'Enabled' as const,
          abortIncompleteMultipartDays: 7,
          minObjectSizeBytes,
          transitions: [{ days: 30, storageClass }],
        },
      ],
    })
    const trap = 'LIFECYCLE_128KIB_TRAP'
    const all = { lifecycleTransitionMinSize: 'all_storage_classes_128K' }
    const varies = { lifecycleTransitionMinSize: 'varies_by_storage_class' }
    expect(await find(fakeDriver('aws', rules('STANDARD_IA')), trap)).toBeUndefined()
    expect(await find(fakeDriver('aws', { ...rules('GLACIER'), ...all }), trap)).toBeUndefined()
    expect(
      await find(fakeDriver('aws', { ...rules('STANDARD_IA'), ...varies }), trap),
    ).toBeUndefined()
    expect(await find(fakeDriver('cos', rules('STANDARD_IA')), trap)).toBeUndefined()
    for (const d of [
      fakeDriver('aws', { ...rules('GLACIER'), ...varies }),
      fakeDriver('oss', rules('IA')),
    ]) {
      const f = await find(d, trap)
      expect(f?.severity).toBe('info')
      expect(f?.fix).toBeUndefined()
    }
  })

  it('does not call an upload in progress stale', async () => {
    const upload = (initiated?: string) => ({
      incompleteMultiparts: [{ key: 'k', uploadId: 'u', initiated }],
    })
    const code = 'INCOMPLETE_MULTIPARTS'
    expect(await codes(fakeDriver('aws', upload(new Date().toISOString())))).not.toContain(code)
    expect(await codes(fakeDriver('aws', upload('2020-01-01T00:00:00Z')))).toContain(code)
    expect(await codes(fakeDriver('aws', upload()))).toContain(code)
  })

  it('does not count a prefix-scoped rule as covering the bucket', async () => {
    const lifecycleRules = [
      { id: 'a', status: 'Enabled' as const, prefix: 'tmp/', abortIncompleteMultipartDays: 1 },
      {
        id: 'b',
        status: 'Enabled' as const,
        noncurrentExpirationDays: 1,
        raw: { Filter: { Tag: { Key: 'k', Value: 'v' } } },
      },
    ]
    const found = await codes(fakeDriver('aws', { versioning: 'Enabled', lifecycleRules }))
    expect(found).toEqual(expect.arrayContaining(['NO_ABORT_MPU_RULE', 'VERSIONING_NO_EXPIRE']))
  })

  it('keeps the rules of both former audits', async () => {
    const found = await codes(
      fakeDriver('aws', {
        ownership: undefined,
        encryption: 'None',
        acl: 'public-read-write',
        lifecycleRules: [],
        versioning: 'Enabled',
        publicAccessBlock: { ...ON, ignorePublicAcls: false },
        corsRules: [{ allowedOrigins: ['https://*'], allowedMethods: ['PUT'] }],
      }),
    )
    expect(found.sort()).toEqual([
      'BPA_INCOMPLETE',
      'CORS_WILDCARD_WRITE',
      'NO_ABORT_MPU_RULE',
      'NO_DEFAULT_ENCRYPTION',
      'OBJECT_WRITER_OWNERSHIP',
      'PUBLIC_BUCKET_ACL',
      'VERSIONING_NO_EXPIRE',
    ])
    expect(await codes(fakeDriver('aws', { acl: 'public-read', publicAccessBlock: ON }))).toContain(
      'PUBLIC_ACL_IGNORED',
    )
    expect(await codes(fakeDriver('oss'))).toEqual(['OSS_NO_REFERER'])
    expect(await codes(fakeDriver('minio', { ownership: undefined }))).toEqual([])
    expect(await codes(fakeDriver('r2', { ownership: undefined }))).toEqual([
      'PUBLIC_ACCESS_NOT_VISIBLE',
    ])
  })

  it('rejects an unknown --fail-on level', () => {
    expect(parseFailOn('High')).toBe('high')
    for (const bad of ['critcal', '', 'true']) expect(() => parseFailOn(bad)).toThrow(/--fail-on/)
  })

  it('escapes cloud text in both reports', async () => {
    const policy = {
      Statement: [
        { Sid: '<img src=x>\x1b[2J', Effect: 'Allow', Principal: '*', Action: 's3:GetObject' },
      ],
    }
    const report = await runAudit(fakeDriver('aws', { policy, publicAccessBlock: null }))
    expect(renderAuditHtml(report)).not.toContain('<img')
    expect(formatAuditTerminal(report)).not.toContain('\x1b[2J')
    expect(auditExitCode(report, 'high')).toBe(2)
  })

  it('runs the demo on sandbox data and labels it', async () => {
    const report = await runDemoAudit()
    expect(report).toMatchObject({ demo: true, provider: 'sandbox', bucketsTotal: 3 })
    expect(report.buckets.flatMap((b) => b.findings).map((f) => f.code)).toContain(
      'PUBLIC_BUCKET_POLICY',
    )
    expect(renderAuditHtml(report)).toContain('not your storage')
  })
})

describe('policy evaluation', () => {
  it.each([
    ['*'],
    [['*']],
    [[]],
    [undefined],
    [{ AWS: '*' }],
    [{ AWS: ['arn:aws:iam::123456789012:root', '*'] }],
    [{ qcs: ['qcs::cam::anyone:anyone'] }],
    [{ qcs: 'qcs::cam::anonymous:anonymous' }],
  ])('principal %j is everyone', (p) => expect(isWildcardPrincipal(p)).toBe(true))

  it.each([
    [['123456789']],
    [{ AWS: 'arn:aws:iam::123456789012:root' }],
    [{ Service: 'cloudfront.amazonaws.com' }],
    [{ qcs: ['qcs::cam::uin/1:uin/2'] }],
  ])('principal %j is not everyone', (p) => expect(isWildcardPrincipal(p)).toBe(false))

  it.each([
    { StringEquals: { 'aws:SourceVpc': 'vpc-1' } },
    { 'ForAnyValue:StringLike': { 'aws:PrincipalOrgPaths': 'o-abc/*' } },
    { Bool: { 'aws:SecureTransport': 'true' }, IpAddress: { 'aws:SourceIp': ['10.0.0.0/8'] } },
    { StringEquals: { 'acs:SourceVpc': ['vpc-1'] } },
    { ip_equal: { 'qcs:ip': ['101.226.100.185'] } },
    { string_equal: { 'vpc:requester_vpc': 'vpc-1' } },
  ])('condition %j restricts', (c) => expect(hasRestrictiveCondition(c)).toBe(true))

  it.each([
    undefined,
    {},
    { Bool: { 'aws:SecureTransport': 'true' } },
    { StringLike: { 'aws:SourceVpc': 'vpc-*' } },
    { StringEquals: { 'aws:SourceVpc': ['vpc-1', '*'] } },
    { StringEquals: { 'aws:SourceAccount': '${aws:PrincipalAccount}' } },
    { StringEquals: { 'aws:SourceVpc': [] } },
    { StringNotEquals: { 'aws:SourceVpc': 'vpc-1' } },
    { StringEqualsIfExists: { 'aws:SourceVpc': 'vpc-1' } },
    { 'ForAllValues:StringEquals': { 'aws:SourceVpc': 'vpc-1' } },
    { StringLike: { 'aws:Referer': 'https://example.com' } },
    { IpAddress: { 'aws:SourceIp': '0.0.0.0/0' } },
    { IpAddress: { 'aws:SourceIp': ['0.0.0.0/1', '128.0.0.0/1'] } },
    { IpAddress: { 'aws:SourceIp': '::/0' } },
    { IpAddress: { 'aws:VpcSourceIp': '10.0.0.1' } },
    { string_equal_if_exist: { 'vpc:requester_vpc': 'vpc-1' } },
    { ip_not_equal: { 'qcs:ip': '1.2.3.4' } },
  ])('condition %j does not restrict', (c) => expect(hasRestrictiveCondition(c)).toBe(false))

  it('finds public statements in every dialect and returns the originals', () => {
    const open = [
      { Effect: 'Allow', NotPrincipal: { AWS: '123456789012' }, Action: 's3:*' },
      { Effect: 'Allow', Principal: ['*'], Action: ['oss:GetObject'] },
    ]
    const closed = { Effect: 'Deny', Principal: '*', Action: 's3:*' }
    const found = publicStatements({ Statement: [closed, ...open] })
    expect(found).toHaveLength(2)
    expect(found[0]).toBe(open[0])
    expect(
      publicStatements({
        version: '2.0',
        statement: { effect: 'allow', principal: { qcs: ['qcs::cam::anyone:anyone'] } },
      }),
    ).toHaveLength(1)
    expect(publicStatements({ Statement: { Effect: 'Allow', Principal: '*' } })).toHaveLength(1)
  })

  const deny = (st: Record<string, unknown>) =>
    lockoutStatements({ Statement: { Effect: 'Deny', Principal: '*', ...st } }).length

  it('finds statements that can lock the owner out', () => {
    const bucket = 'arn:aws:s3:::b'
    for (const st of [
      { Action: 's3:*', Resource: [bucket, `${bucket}/*`] },
      { Action: '*', Resource: '*' },
      { Action: 's3:Put*', Resource: bucket },
      { Action: 's3:PutBucketPolicy', Resource: bucket },
      { NotAction: 's3:GetObject', Resource: bucket },
      {
        Action: 's3:*',
        Resource: bucket,
        Condition: { NotIpAddress: { 'aws:SourceIp': '1.2.3.4' } },
      },
      { Principal: undefined, NotPrincipal: { AWS: 'arn:aws:iam::1:user/a' }, Action: 's3:*' },
      { Principal: { AWS: 'arn:aws:iam::123456789012:root' }, Action: 's3:*', Resource: bucket },
      { Principal: ['*'], Action: ['oss:PutBucketPolicy'], Resource: ['acs:oss:*:1:b'] },
      { Principal: { AWS: 'arn:aws:iam::123456789012:user/x' }, Action: '*', Resource: '*' },
      { Action: 's3:*', Resource: '*', Condition: { NumericLessThan: { 's3:TlsVersion': 9 } } },
    ]) {
      expect(deny(st), JSON.stringify(st)).toBe(1)
    }
    const cos = {
      effect: 'deny',
      principal: { qcs: ['qcs::cam::anyone:anyone'] },
      action: ['name/cos:PutBucketPolicy'],
      resource: ['qcs::cos:ap-guangzhou:uid/1:b-1/*'],
    }
    expect(lockoutStatements({ statement: [cos] })).toEqual([cos])
  })

  it('leaves ordinary deny statements alone', () => {
    for (const st of [
      { Action: 's3:PutObject', Resource: 'arn:aws:s3:::b/*' },
      { Action: 's3:*', Resource: 'arn:aws:s3:::b/*' },
      { Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
      { Action: 's3:*', Resource: '*', Condition: { NumericLessThan: { 's3:TlsVersion': 1.2 } } },
      { NotAction: ['s3:*BucketPolicy'], Resource: '*' },
      { Principal: { Service: 'logging.s3.amazonaws.com' }, Action: '*', Resource: '*' },
    ]) {
      expect(deny(st), JSON.stringify(st)).toBe(0)
    }
  })
})
