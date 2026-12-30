/** What the OSS, COS and S3 SDKs return and expect, and the hosts COS URLs point to. */
import { describe, expect, it } from 'vitest'
import {
  CosStorageDriver,
  parseCosEncryptionAlgorithm,
  parseCosLifecycleRules,
} from '../src/drivers/cos.js'
import {
  parseOssLifecycleRules,
  parseOssObjectVersions,
  serializeOssLifecycleRules,
} from '../src/drivers/oss.js'
import { serializeS3LifecycleRule } from '../src/drivers/s3.js'

describe('OSS', () => {
  it('reads lifecycle numbers given as text and writes them back unchanged', () => {
    const raw = {
      id: 'r',
      status: 'Enabled',
      prefix: 'logs/',
      tag: [{ key: 'tier', value: 'cold' }],
      expiration: { days: '90' },
      transition: { days: '30', storageClass: 'IA' },
      noncurrentVersionExpiration: { noncurrentDays: '14' },
      abortMultipartUpload: { days: '7' },
      filter: { objectSizeGreaterThan: '131072', not: { prefix: 'logs/hot/' } },
    }
    const rules = parseOssLifecycleRules([raw])
    expect(rules[0]).toMatchObject({
      expirationDays: 90,
      noncurrentExpirationDays: 14,
      abortIncompleteMultipartDays: 7,
      minObjectSizeBytes: 131072,
      transitions: [{ days: 30, storageClass: 'IA' }],
    })
    expect(serializeOssLifecycleRules(rules)).toEqual([raw])
  })

  it('reads one version or many, with the delete marker first', () => {
    const entry = (VersionId: string, IsLatest: string) => ({
      Key: 'a.csv',
      VersionId,
      IsLatest,
      Size: '120',
      LastModified: '2026-12-27T10:00:00.000Z',
    })
    const versions = parseOssObjectVersions({
      Version: [entry('v1', 'false'), entry('v2', 'false')],
      DeleteMarker: entry('dm', 'true'),
    })
    expect(versions[0]).toMatchObject({ versionId: 'dm', isDeleteMarker: true, isLatest: true })
    expect(versions[1]).toMatchObject({ isDeleteMarker: false, isLatest: false, size: 120 })
    expect(versions).toHaveLength(3)
    expect(parseOssObjectVersions({})).toEqual([])
  })
})

describe('COS', () => {
  it('reads lifecycle rules with either filter form', () => {
    const rules = parseCosLifecycleRules([
      {
        ID: 'and',
        Status: 'Enabled',
        Filter: { And: { Prefix: 'logs/', ObjectSizeGreaterThan: '131072' } },
        Transitions: [{ Days: '30', StorageClass: 'STANDARD_IA' }],
        Expiration: { Days: '365' },
        NoncurrentVersionExpiration: { NoncurrentDays: '90' },
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: '7' },
      },
      { ID: 'plain', Status: 'Disabled', Filter: { Prefix: 'raw/' }, Expiration: { Days: '1' } },
    ])
    expect(rules[0]).toMatchObject({
      prefix: 'logs/',
      minObjectSizeBytes: 131072,
      transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
      expirationDays: 365,
      noncurrentExpirationDays: 90,
      abortIncompleteMultipartDays: 7,
    })
    expect(rules[1]).toMatchObject({ prefix: 'raw/', status: 'Disabled', expirationDays: 1 })
  })

  it('reads the encryption setting in every shape the SDK uses', () => {
    const one = { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }
    for (const shape of [
      { Rule: [one] },
      { Rules: one },
      { ServerSideEncryptionConfiguration: { Rule: one } },
      { EncryptionConfiguration: { Rules: [one] } },
    ]) {
      expect(parseCosEncryptionAlgorithm(shape), JSON.stringify(shape)).toBe('AES256')
    }
    expect(parseCosEncryptionAlgorithm(null)).toBe('None')
  })

  it.each([
    [undefined, 'https://b-125.cos.ap-guangzhou.myqcloud.com'],
    ['https://cos.ap-guangzhou.myqcloud.com', 'https://b-125.cos.ap-guangzhou.myqcloud.com'],
    ['https://cos.accelerate.myqcloud.com', 'https://b-125.cos.accelerate.myqcloud.com'],
    ['b-125.cos.ap-guangzhou.myqcloud.com', 'https://b-125.cos.ap-guangzhou.myqcloud.com'],
    ['https://cdn.example.com', 'https://cdn.example.com'],
    ['http://{Bucket}.cos.internal.example.com', 'http://b-125.cos.internal.example.com'],
  ])('signs URLs for endpoint %s', async (endpoint, origin) => {
    const driver = new CosStorageDriver({
      name: 'c',
      provider: 'cos',
      region: 'ap-guangzhou',
      // A bucket in another region is looked up over the network, so name the region's endpoint.
      endpoint: endpoint ?? 'cos.ap-guangzhou.myqcloud.com',
      defaultBucket: 'b-125',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
    })
    const url = new URL(await driver.getPresignedUrl('b-125', 'dir/file.csv', 60))
    expect(url.origin).toBe(origin)
    expect(url.pathname).toBe('/dir/file.csv')
  })
})

describe('S3', () => {
  it('turns dates in a stored rule back into dates and keeps unknown fields', () => {
    const rule = serializeS3LifecycleRule({
      id: 'r',
      status: 'Enabled',
      prefix: 'delta/',
      transitions: [{ storageClass: 'STANDARD_IA' }],
      raw: {
        ID: 'r',
        Status: 'Enabled',
        Filter: { Prefix: 'delta/', Later: 'keep-me' },
        Expiration: { Date: '2027-01-01T00:00:00.000Z' },
        Transitions: [{ Date: '2026-06-01T00:00:00.000Z', StorageClass: 'STANDARD_IA' }],
      },
    })
    expect(rule).toMatchObject({
      Filter: { Later: 'keep-me' },
      Expiration: { Date: new Date('2027-01-01T00:00:00.000Z') },
      Transitions: [{ Date: new Date('2026-06-01T00:00:00.000Z') }],
    })
  })

  it('does not widen a new rule that spares empty objects', () => {
    const filter = (prefix?: string) =>
      serializeS3LifecycleRule({
        id: 'r',
        status: 'Enabled',
        prefix,
        minObjectSizeBytes: 0,
        expirationDays: 1,
      }).Filter
    expect(filter()).toEqual({ ObjectSizeGreaterThan: 0 })
    expect(filter('a/')).toEqual({ And: { Prefix: 'a/', ObjectSizeGreaterThan: 0 } })
  })
})
