import { describe, expect, it } from 'vitest'
import {
  explainPresignedUrl,
  formatPresignedReport,
  isLikelyPresignedUrl,
} from '../src/storage/presigned.js'

const now = new Date('2026-12-26T02:00:00Z')
function url(o: { host?: string; key?: string; date?: string; expires?: number; signed?: string }) {
  const credential = `${o.key ?? 'AKIAIOSFODNN7EXAMPLE'}/20261226/us-east-1/s3/aws4_request`
  const query = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': credential,
    'X-Amz-Date': o.date ?? '20261226T015500Z',
    'X-Amz-Expires': String(o.expires ?? 3600),
    'X-Amz-SignedHeaders': o.signed ?? 'host',
    'X-Amz-Signature': 'deadbeef',
  })
  return `https://${o.host ?? 'my-bucket.s3.us-east-1.amazonaws.com'}/data.parquet?${query}`
}
const codes = (u: string) => explainPresignedUrl(u, now).issues.map((i) => i.code)

describe('S3 presigned URLs', () => {
  it('finds nothing wrong with a good URL', () => {
    expect(explainPresignedUrl(url({}), now)).toMatchObject({
      valid: true,
      status: 'active',
      region: 'us-east-1',
      requiredClientHeaders: [],
    })
  })

  it('reports an expired URL', () => {
    const res = explainPresignedUrl(url({ date: '20261226T010000Z', expires: 900 }), now)
    expect(res).toMatchObject({ valid: false, status: 'expired' })
    expect(res.issues.map((i) => i.code)).toContain('URL_EXPIRED')
    expect(formatPresignedReport(res)).toMatch(/expired/i)
  })

  it('reports a temporary key without its session token', () => {
    const res = explainPresignedUrl(url({ key: 'ASIAIOSFODNN7EXAMPLE' }), now)
    expect(res).toMatchObject({ valid: false, isTemporaryStsKey: true })
    expect(res.issues.map((i) => i.code)).toContain('MISSING_STS_SECURITY_TOKEN')
  })

  it('reports a wrong region and the headers a client must send', () => {
    const wrong = url({
      host: 'my-bucket.s3.eu-west-1.amazonaws.com',
      signed: 'content-type;host',
    })
    expect(codes(wrong)).toContain('REGION_MISMATCH')
    expect(explainPresignedUrl(wrong, now).requiredClientHeaders).toEqual(['content-type'])
  })

  it('reports a lifetime over 7 days', () => {
    expect(codes(url({ expires: 604_800 }))).not.toContain('EXPIRES_EXCEEDS_7_DAYS')
    expect(codes(url({ expires: 900_000 }))).toContain('EXPIRES_EXCEEDS_7_DAYS')
  })

  it('tells a presigned URL from an ordinary one', () => {
    expect(isLikelyPresignedUrl(url({}))).toBe(true)
    for (const text of ['https://example.com/a?b=c', 's3://bucket/key', 'why is this 403?', '']) {
      expect(isLikelyPresignedUrl(text)).toBe(false)
    }
  })
})
