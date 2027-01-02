import { resolve } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { assessRisks } from '../src/change/risk.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import { queryCloudObjectSql } from '../src/engine/sql.js'
import { statementReach } from '../src/goals/evaluate.js'
import {
  assertSafeCosEndpoint,
  assertSafeExternalUrl,
  isMetadataOrLinkLocalHost,
} from '../src/safety/url.js'
import { hasRestrictiveCondition, publicStatements } from '../src/storage/policy-eval.js'
import { writeZip, zipName } from '../src/storage/zip.js'

const EVAL_ACCESS = resolve(import.meta.dirname, '../skills/s3-403-triage/scripts/eval-access.mjs')

describe('v69 security, policy, risk, zip, and analyzer hardening', () => {
  it('blocks IPv6 link-local fe80::/10, IPv4-mapped, NAT64, and COS placeholder SSRF vectors', () => {
    expect(isMetadataOrLinkLocalHost('fe80::1')).toBe(true)
    expect(isMetadataOrLinkLocalHost('febf::1234')).toBe(true)
    expect(isMetadataOrLinkLocalHost('::ffff:169.254.169.254')).toBe(true)
    expect(isMetadataOrLinkLocalHost('::ffff:a9fe:a9fe')).toBe(true)
    expect(isMetadataOrLinkLocalHost('64:ff9b::169.254.169.254')).toBe(true)
    expect(isMetadataOrLinkLocalHost('metadata.google.internal.')).toBe(true)
    expect(isMetadataOrLinkLocalHost('127.0.0.1')).toBe(false)

    expect(() => assertSafeExternalUrl('http://[fe90::1]/latest/meta-data')).toThrow(/Blocked/)
    expect(() => assertSafeExternalUrl('http://[::ffff:a9fe:a9fe]/')).toThrow(/Blocked/)
    expect(() => assertSafeCosEndpoint('http://{Region}', '169.254.169.254')).toThrow(/Blocked/)
    expect(() =>
      assertSafeCosEndpoint('https://{Unknown}.cos.myqcloud.com', 'ap-guangzhou'),
    ).toThrow(/Blocked/)
    expect(
      assertSafeCosEndpoint('https://{Bucket}.cos.{Region}.myqcloud.com', 'ap-guangzhou', 'demo')
        .hostname,
    ).toBe('demo.cos.ap-guangzhou.myqcloud.com')
  })

  it('rejects overly wide IPv4-mapped IPv6 CIDRs in policy-eval while allowing narrow ranges', () => {
    expect(hasRestrictiveCondition({ IpAddress: { 'aws:SourceIp': '::ffff:192.0.2.0/96' } })).toBe(
      false,
    )
    expect(hasRestrictiveCondition({ IpAddress: { 'aws:SourceIp': '::ffff:192.0.2.0/120' } })).toBe(
      true,
    )
    expect(
      publicStatements({
        Statement: [
          {
            Effect: 'Allow',
            Principal: '*',
            Action: 's3:GetObject',
            Condition: { IpAddress: { 'aws:SourceIp': '::ffff:0.0.0.0/96' } },
          },
        ],
      }),
    ).toHaveLength(1)
  })

  it('flags KMS-to-AES256 encryption downgrade and >24h GET share links as risky', () => {
    const driver = new SandboxStorageDriver()
    const downgrade = assessRisks(
      {
        kind: 'config',
        section: 'encryption',
        before: { enabled: true, algorithm: 'aws:kms', kmsKeyId: 'arn:aws:kms:us-east-1:1:key/k' },
        after: { enabled: true, algorithm: 'AES256' },
      },
      { driver, keepsVersions: false },
    )
    expect(downgrade.some((r) => r.code === 'public_access')).toBe(true)

    const longShare = assessRisks(
      { kind: 'share', key: 'secret.csv', method: 'GET', expiresInSec: 86_401 },
      { driver, keepsVersions: false },
    )
    expect(longShare.some((r) => r.code === 'public_access')).toBe(true)

    const shortShare = assessRisks(
      { kind: 'share', key: 'secret.csv', method: 'GET', expiresInSec: 3600 },
      { driver, keepsVersions: false },
    )
    expect(shortShare).toHaveLength(0)
  })

  it('escapes regex metacharacters in dotted bucket names inside statementReach', () => {
    const reach = statementReach(
      { Resource: ['arn:aws:s3:::a-b-c/public/*', 'arn:aws:s3:::a.b.c/logs/*'] },
      'a.b.c',
    )
    // "a-b-c" must NOT match dotted bucket "a.b.c"
    expect(reach).toEqual(['*', 'logs/*'])
  })

  it('handles 1-byte gzipped objects and strips control chars in zipName without losing bytes', async () => {
    expect(zipName('dir/../bad\r\nname.txt')).toBe('dir/_/bad__name.txt')
    const chunks: Buffer[] = []
    const out = new PassThrough()
    out.on('data', (c: Buffer) => chunks.push(c))
    await writeZip(
      out,
      [
        {
          name: 'tiny.txt',
          size: 1,
          open: async () => ({
            // Claims gzip encoding, but only contains 1 raw byte (not a gzip stream)
            stream: Readable.from([Buffer.from('X')]),
            contentEncoding: 'gzip',
          }),
        },
      ],
      { name: 'SKIPPED.txt', intro: 'Skipped:' },
      new AbortController().signal,
    )
    const archive = Buffer.concat(chunks)
    expect(archive.subarray(0, 4).toString('hex')).toBe('504b0304')
    expect(archive.toString('latin1')).toContain('tiny.txt')
  })

  it('evaluates malformed CIDRs, empty SCPs, and accessPointArn accurately in eval-access.mjs', async () => {
    const { evaluateAccess } = (await import(EVAL_ACCESS)) as {
      evaluateAccess: (
        req: Record<string, unknown>,
        state: Record<string, unknown>,
      ) => { decision: string }
    }
    const owner = '111111111111'
    const baseReq = {
      principalArn: `arn:aws:iam::${owner}:user/u`,
      action: 's3:GetObject',
      bucket: 'b',
      key: 'k',
    }
    const baseState = {
      bucketOwnerAccountId: owner,
      ownershipControls: 'BucketOwnerEnforced',
      accountBpa: null,
      bucketBpa: null,
      vpcePolicy: null,
      bucketPolicy: null,
    }

    const badCidr = evaluateAccess(
      { ...baseReq, sourceIp: '10.0.0.1' },
      {
        ...baseState,
        identityPolicy: { Statement: [] },
        bucketPolicy: {
          Statement: [
            {
              Effect: 'Allow',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::b/*',
              Condition: { IpAddress: { 'aws:SourceIp': '10.0.0.0/' } },
            },
          ],
        },
      },
    )
    expect(badCidr.decision).toBe('INDETERMINATE')

    const emptyScp = evaluateAccess(baseReq, {
      ...baseState,
      identityPolicy: {
        Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }],
      },
      scpPolicy: [],
    })
    expect(emptyScp.decision).toBe('ALLOW')

    const apDeny = evaluateAccess(
      {
        ...baseReq,
        accessPointArn: `arn:aws:s3:us-east-1:${owner}:accesspoint/ap1`,
      },
      {
        ...baseState,
        identityPolicy: {
          Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }],
        },
        accessPointPolicy: {
          Statement: [
            {
              Effect: 'Deny',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: `arn:aws:s3:us-east-1:${owner}:accesspoint/ap1/object/*`,
            },
          ],
        },
      },
    )
    expect(apDeny.decision).toBe('EXPLICIT_DENY')
  })

  it('rejects non-SELECT SQL and guards empty/invalid tabular queries safely', async () => {
    const body = new TextEncoder().encode('id,name\n1,alice\n2,bob\n')
    const driver = {
      statObject: async () => ({ size: body.length, metadata: {}, tags: {} }),
      getObjectRange: async (_b: string, _k: string, s: number, e: number) => body.slice(s, e + 1),
    } as never
    await expect(queryCloudObjectSql(driver, 'b', 'a.csv', 'DROP TABLE data')).rejects.toThrow()
    const res = await queryCloudObjectSql(
      driver,
      'b',
      'a.csv',
      'SELECT name FROM data WHERE id = 2',
    )
    expect(res.rows).toEqual([{ name: 'bob' }])
  })

  it('catches corrupt prefetched gunzip entries cleanly without unhandled stream errors', async () => {
    const chunks: Buffer[] = []
    const out = new PassThrough()
    out.on('data', (c: Buffer) => chunks.push(c))
    const { skipped } = await writeZip(
      out,
      [
        {
          name: 'slow-first.txt',
          size: 5,
          open: async () => {
            await new Promise((r) => setTimeout(r, 40))
            return { stream: Readable.from([Buffer.from('hello')]) }
          },
        },
        {
          name: 'corrupt-second.txt',
          size: 4,
          open: async () => ({
            // Valid gzip magic header followed by truncated garbage
            stream: Readable.from([Buffer.from([0x1f, 0x8b, 0x08, 0x00])]),
            contentEncoding: 'gzip',
          }),
        },
      ],
      { name: 'SKIPPED.txt', intro: 'Skipped:' },
      new AbortController().signal,
    )
    expect(skipped).toHaveLength(1)
    expect(skipped[0]).toContain('corrupt-second.txt')
    expect(Buffer.concat(chunks).toString('latin1')).toContain('slow-first.txt')
  })

  it('does not leak OPENAI_API_KEY to third-party compatible endpoints', async () => {
    const { modelAccess } = await import('../src/agent/model.js')
    const prevBase = process.env.SAGENT_BASE_URL
    const prevOpenAi = process.env.OPENAI_API_KEY
    const prevSagentKey = process.env.SAGENT_API_KEY
    try {
      process.env.SAGENT_BASE_URL = 'https://third-party.example/v1'
      process.env.OPENAI_API_KEY = 'sk-openai-should-not-leak'
      delete process.env.SAGENT_API_KEY
      const thirdParty = modelAccess('compatible')
      expect(thirdParty.apiKey).not.toBe('sk-openai-should-not-leak')

      const official = modelAccess('compatible', 'https://api.openai.com/v1')
      expect(official.apiKey).toBe('sk-openai-should-not-leak')
    } finally {
      if (prevBase === undefined) delete process.env.SAGENT_BASE_URL
      else process.env.SAGENT_BASE_URL = prevBase
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevOpenAi
      if (prevSagentKey === undefined) delete process.env.SAGENT_API_KEY
      else process.env.SAGENT_API_KEY = prevSagentKey
    }
  })
})
