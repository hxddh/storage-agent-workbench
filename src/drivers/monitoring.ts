/**
 * Whole-bucket size and object count from the monitoring service of each cloud. Costs a few requests
 * whatever the size of the bucket. The storage SDKs do not cover these services, and the requests
 * are small, so they are signed here.
 */

import { createHash, createHmac } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { StorageProfile } from '../state/files.js'
import { proxyFetch } from './proxy.js'
import type { BucketTotals } from './types.js'

type Keys = Pick<StorageProfile, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>
interface Options {
  signal?: AbortSignal
  /** Replaces the service address, for tests. */
  baseUrl?: string
  now?: Date
}

const DAY = 86_400_000
const TIMEOUT_MS = 10_000

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const hmac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s, 'utf8')

/** Percent-encodes everything but A-Z a-z 0-9 - _ . ~ */
const encode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

/** Adds an AWS Signature Version 4 to a request without a query. */
export function signAws(
  keys: Keys,
  scope: { region: string; service: string },
  request: { method: string; url: URL; headers: Record<string, string>; body: string },
  now: Date,
): Record<string, string> {
  const time = now.toISOString().replace(/[-:]|\.\d+/g, '')
  const signed: Record<string, string> = {
    ...request.headers,
    host: request.url.host,
    'x-amz-date': time,
    ...(keys.sessionToken ? { 'x-amz-security-token': keys.sessionToken } : {}),
  }
  const names = Object.keys(signed).sort()
  const canonical = [
    request.method,
    request.url.pathname,
    '',
    ...names.map((n) => `${n}:${signed[n]}`),
    '',
    names.join(';'),
    sha256(request.body),
  ].join('\n')
  const parts = [time.slice(0, 8), scope.region, scope.service, 'aws4_request']
  const key = parts.reduce<string | Buffer>(
    (k, part) => hmac(k, part).digest(),
    `AWS4${keys.secretAccessKey}`,
  )
  const signature = hmac(
    key,
    ['AWS4-HMAC-SHA256', time, parts.join('/'), sha256(canonical)].join('\n'),
  ).digest('hex')
  const { host: _host, ...headers } = signed
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${keys.accessKeyId}/${parts.join('/')}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  }
}

/** TC3-HMAC-SHA256, the same for every service: https://cloud.tencent.com/document/api/377/31297 */
export function signTencent(
  keys: Pick<Keys, 'accessKeyId' | 'secretAccessKey'>,
  service: string,
  request: { host: string; contentType: string; body: string },
  now: Date,
): string {
  const time = Math.floor(now.getTime() / 1000)
  const date = now.toISOString().slice(0, 10)
  const canonical = `POST\n/\n\ncontent-type:${request.contentType}\nhost:${request.host}\n\ncontent-type;host\n${sha256(request.body)}`
  const scope = `${date}/${service}/tc3_request`
  const key = [date, service, 'tc3_request'].reduce<string | Buffer>(
    (k, part) => hmac(k, part).digest(),
    `TC3${keys.secretAccessKey}`,
  )
  const signature = hmac(key, `TC3-HMAC-SHA256\n${time}\n${scope}\n${sha256(canonical)}`).digest(
    'hex',
  )
  return `TC3-HMAC-SHA256 Credential=${keys.accessKeyId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`
}

/** bce-auth-v1: https://cloud.baidu.com/doc/Reference/s/njwvz1yfu */
export function signBaidu(
  keys: Keys,
  request: { method?: string; url: URL; headers: Record<string, string> },
  now: Date,
): string {
  const prefix = `bce-auth-v1/${keys.accessKeyId}/${now.toISOString().replace(/\.\d+/, '')}/1800`
  const key = hmac(keys.secretAccessKey, prefix).digest('hex')
  const query = [...request.url.searchParams].map(([k, v]) => `${encode(k)}=${encode(v)}`).sort()
  const headers = Object.entries({ ...request.headers, host: request.url.host })
    .map(([k, v]) => `${encode(k)}:${encode(v)}`)
    .sort()
  const names = headers.map((h) => h.split(':')[0]).join(';')
  const canonical = [
    request.method ?? 'GET',
    request.url.pathname,
    query.join('&'),
    headers.join('\n'),
  ].join('\n')
  return `${prefix}/${names}/${hmac(key, canonical).digest('hex')}`
}

interface Answer {
  status: number
  json: Record<string, any>
}

async function send(
  service: string,
  url: string | URL,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Answer> {
  const limit = AbortSignal.timeout(TIMEOUT_MS)
  try {
    const res = await proxyFetch(url, {
      ...init,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    })
    const text = await res.text()
    try {
      return { status: res.status, json: JSON.parse(text) }
    } catch {
      throw new Error(`${service} gave an answer that is not JSON (status ${res.status}).`)
    }
  } catch (err) {
    if (signal?.aborted) throw err
    if (limit.aborted) throw new Error(`${service} did not answer within 10 seconds.`)
    const cause = err instanceof Error && err.message === 'fetch failed' ? err.cause : undefined
    if (cause) throw new Error(`${service} cannot be reached: ${(cause as Error).message}`)
    throw err
  }
}

function refused(service: string, code: string, message: string, permission: string): Error {
  const denied =
    /AccessDenied|PermissionDenied|Unauthori[sz]edOperation|NotAuthorized|OptInRequired/i.test(
      code,
    ) || /not authorized|access denied/i.test(message)
  // The service's own words always stay: the cause may be something else than a missing permission.
  const said = [code, message].filter(Boolean).join(': ')
  return new Error(
    denied
      ? `${service} refused the request. Allow ${permission} for this key to see bucket totals. (${said})`
      : `${service} failed: ${said}`,
  )
}

interface Point {
  /** Separates metrics that count towards the same storage class. */
  metric: string
  kind: 'bytes' | 'objects'
  storageClass?: string
  at: number
  /** The calendar day of the cloud that measured it. */
  date: string
  value: number
}

function combine(source: string, points: Point[], notes: string[]): BucketTotals {
  const days = new Map<string, Point[]>()
  for (const p of points) days.set(p.date, [...(days.get(p.date) ?? []), p])
  const dates = [...days.keys()].filter((d) => days.get(d)!.some((p) => p.kind === 'bytes')).sort()
  const metrics = (date?: string) => new Set(days.get(date ?? '')?.map((p) => p.metric)).size
  // The metrics of one day arrive one by one, so the newest day can still be incomplete.
  if (dates.length > 1 && metrics(dates.at(-1)) < metrics(dates.at(-2))) dates.pop()
  const newest = dates.at(-1)
  if (!newest) {
    throw new Error(
      `${source} has no storage numbers for this bucket. An empty bucket has none, and a new one gets them after a day or two.`,
    )
  }
  // Averages and sizes in MB are not whole numbers, but bytes and objects are.
  const sum = (list: Point[], kind: Point['kind']) => {
    const matching = list.filter((p) => p.kind === kind)
    return matching.length > 0 ? Math.round(matching.reduce((n, p) => n + p.value, 0)) : undefined
  }
  const day = (date: string) => {
    const objectCount = sum(days.get(date)!, 'objects')
    return {
      bytes: sum(days.get(date)!, 'bytes') ?? 0,
      ...(objectCount === undefined ? {} : { objectCount }),
    }
  }
  const latest = days.get(newest)!
  const { bytes: totalBytes, ...count } = day(newest)
  const names = new Set(latest.map((p) => p.storageClass).filter((c) => c !== undefined))
  return {
    source,
    asOf: new Date(Math.max(...latest.map((p) => p.at))).toISOString(),
    totalBytes,
    ...count,
    classes: [...names]
      .map((storageClass) => {
        const own = latest.filter((p) => p.storageClass === storageClass)
        const objectCount = sum(own, 'objects')
        return {
          storageClass,
          bytes: sum(own, 'bytes') ?? 0,
          ...(objectCount === undefined ? {} : { objectCount }),
        }
      })
      .filter((c) => c.bytes > 0 || (c.objectCount ?? 0) > 0),
    trend: dates.map((date) => ({ date, ...day(date) })),
    notes,
  }
}

/** S3 storage classes and the CloudWatch storage types that are billed as each of them. */
// https://docs.aws.amazon.com/AmazonS3/latest/userguide/metrics-dimensions.html
const AWS_STORAGE_TYPES: Record<string, string[]> = {
  STANDARD: ['StandardStorage', 'GlacierS3ObjectOverhead', 'DeepArchiveS3ObjectOverhead'],
  STANDARD_IA: ['StandardIAStorage', 'StandardIASizeOverhead', 'StandardIAObjectOverhead'],
  ONEZONE_IA: ['OneZoneIAStorage', 'OneZoneIASizeOverhead'],
  REDUCED_REDUNDANCY: ['ReducedRedundancyStorage'],
  INTELLIGENT_TIERING: [
    'IntelligentTieringFAStorage',
    'IntelligentTieringIAStorage',
    'IntelligentTieringAIAStorage',
    'IntelligentTieringAAStorage',
    'IntelligentTieringDAAStorage',
    'IntAAObjectOverhead',
    'IntAAS3ObjectOverhead',
    'IntDAAObjectOverhead',
    'IntDAAS3ObjectOverhead',
  ],
  GLACIER_IR: ['GlacierInstantRetrievalStorage', 'GlacierIRSizeOverhead'],
  GLACIER: ['GlacierStorage', 'GlacierStagingStorage', 'GlacierObjectOverhead'],
  DEEP_ARCHIVE: ['DeepArchiveStorage', 'DeepArchiveStagingStorage', 'DeepArchiveObjectOverhead'],
  EXPRESS_ONEZONE: ['ExpressOneZoneStorage'],
}

/** https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_GetMetricData.html */
export async function cloudWatchBucketTotals(
  keys: Keys,
  region: string,
  bucket: string,
  { signal, baseUrl, now = new Date() }: Options = {},
): Promise<BucketTotals> {
  const service = 'Amazon CloudWatch'
  const url = new URL(
    baseUrl ??
      `https://monitoring.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}/`,
  )
  const series = [
    { storageClass: undefined, type: 'AllStorageTypes' },
    ...Object.entries(AWS_STORAGE_TYPES).flatMap(([storageClass, types]) =>
      types.map((type) => ({ storageClass, type })),
    ),
  ]
  const points: Point[] = []
  let NextToken: string | undefined
  do {
    const body = JSON.stringify({
      StartTime: Math.floor((now.getTime() - 90 * DAY) / 1000),
      EndTime: Math.floor(now.getTime() / 1000),
      MetricDataQueries: series.map(({ type }, i) => ({
        Id: `m${i}`,
        MetricStat: {
          Metric: {
            Namespace: 'AWS/S3',
            MetricName: type === 'AllStorageTypes' ? 'NumberOfObjects' : 'BucketSizeBytes',
            Dimensions: [
              { Name: 'BucketName', Value: bucket },
              { Name: 'StorageType', Value: type },
            ],
          },
          Period: 86_400,
          Stat: 'Average',
        },
      })),
      NextToken,
    })
    const headers = {
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-target': 'GraniteServiceVersion20100801.GetMetricData',
    }
    const { status, json } = await send(
      service,
      url,
      {
        method: 'POST',
        body,
        headers: signAws(
          keys,
          { region, service: 'monitoring' },
          { method: 'POST', url, headers, body },
          now,
        ),
      },
      signal,
    )
    if (status !== 200) {
      const code = String(json.__type ?? status)
        .split('#')
        .at(-1)!
      throw refused(service, code, json.message ?? json.Message ?? '', 'cloudwatch:GetMetricData')
    }
    for (const result of json.MetricDataResults ?? []) {
      if (/^(Forbidden|InternalError)$/.test(result.StatusCode)) {
        throw refused(
          service,
          result.StatusCode === 'Forbidden' ? 'AccessDenied' : result.StatusCode,
          '',
          'cloudwatch:GetMetricData',
        )
      }
      const { type, storageClass } = series[Number(String(result.Id).slice(1))]!
      result.Timestamps.forEach((seconds: number, i: number) => {
        points.push({
          metric: type,
          kind: storageClass ? 'bytes' : 'objects',
          storageClass,
          at: seconds * 1000,
          date: new Date(seconds * 1000).toISOString().slice(0, 10),
          value: result.Values[i],
        })
      })
    }
    NextToken = json.NextToken || undefined
  } while (NextToken)
  return combine(service, points, ['Includes old versions and the parts of unfinished uploads.'])
}

/** [storage class, capacity metric in MB, object count metric] */
// https://cloud.tencent.com/document/product/248/45140
const COS_METRICS: Array<[storageClass: string, bytes: string, objects: string]> = [
  ['STANDARD', 'StdStorage', 'StdObjectNumber'],
  ['STANDARD_IA', 'SiaStorage', 'IaObjectNumber'],
  // The documentation calls this one near-line storage and names no storage class for it.
  ['NEARLINE', 'NelStorage', 'NlObjectNumber'],
  ['ARCHIVE', 'ArcStorage', 'ArcObjectNumber'],
  ['DEEP_ARCHIVE', 'DeepArcStorage', 'DeepArcObjectNumber'],
  ['INTELLIGENT_TIERING', 'ItFreqStorage', 'ItFreqObjectNumber'],
  ['INTELLIGENT_TIERING', 'ItInfreqStorage', 'ItInfreqObjectNumber'],
  ['INTELLIGENT_TIERING', 'ItArcStorage', 'ItArcObjectNumber'],
  ['INTELLIGENT_TIERING', 'ItDeepArcStorage', 'ItDeepArcObjectNumber'],
  ['MAZ_STANDARD', 'MazStdStorage', 'MazStdObjectNumber'],
  ['MAZ_STANDARD_IA', 'MazIaStorage', 'MazIaObjectNumber'],
  ['MAZ_ARCHIVE', 'MazArcStorage', 'MazArcObjectNumber'],
  ['MAZ_INTELLIGENT_TIERING', 'MazItFreqStorage', 'MazItFreqObjectNumber'],
  ['MAZ_INTELLIGENT_TIERING', 'MazItInfreqStorage', 'MazItInfreqObjectNumber'],
]

/** Runs the first request alone, so a key that is refused is asked for once, then ten at a time. */
async function inTurn<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out = [await run(items[0]!)]
  for (let i = 1; i < items.length; i += 10) {
    out.push(...(await Promise.all(items.slice(i, i + 10).map(run))))
  }
  return out
}

/**
 * Most buckets that one request may ask for. It may answer with 7,200 values, which is more than
 * 90 days for each: https://cloud.tencent.com/document/api/248/31014
 */
const TENCENT_BATCH = 50
const TENCENT = 'Tencent Cloud Monitor'
/** It takes 50 requests a second from an account. */
const TENCENT_RETRY_MS = [600, 1500, 3000]

async function askTencent(
  keys: Keys,
  metric: string,
  buckets: string[],
  { signal, baseUrl, now = new Date() }: Options,
): Promise<Array<{ bucket?: string; times: number[]; values: number[] }>> {
  const url = new URL(baseUrl ?? 'https://monitor.tencentcloudapi.com/')
  const time = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}+00:00`
  const contentType = 'application/json; charset=utf-8'
  const body = JSON.stringify({
    Namespace: 'QCE/COS',
    MetricName: metric,
    Period: 86_400,
    Instances: buckets.map((Value) => ({ Dimensions: [{ Name: 'bucket', Value }] })),
    StartTime: time(now.getTime() - 90 * DAY),
    EndTime: time(now.getTime()),
  })
  const headers = {
    'content-type': contentType,
    'x-tc-action': 'GetMonitorData',
    'x-tc-version': '2018-07-24',
    // The documentation asks for this one whatever region the bucket is in.
    'x-tc-region': 'ap-guangzhou',
    'x-tc-timestamp': String(Math.floor(now.getTime() / 1000)),
    ...(keys.sessionToken ? { 'x-tc-token': keys.sessionToken } : {}),
    authorization: signTencent(keys, 'monitor', { host: url.host, contentType, body }, now),
  }
  for (let attempt = 0; ; attempt++) {
    const { json } = await send(TENCENT, url, { method: 'POST', body, headers }, signal)
    const answer = json.Response
    if (answer && !answer.Error) {
      return (answer.DataPoints ?? []).map((d: Record<string, any>) => ({
        bucket: d.Dimensions?.find?.((x: { Name: string }) => x.Name === 'bucket')?.Value,
        times: d.Timestamps ?? [],
        values: d.Values ?? [],
      }))
    }
    const { Code = 'no response', Message = '' } = answer?.Error ?? {}
    const wait = TENCENT_RETRY_MS[attempt]
    if (!/^RequestLimitExceeded/.test(Code) || wait === undefined) {
      throw refused(TENCENT, Code, Message, 'monitor:GetMonitorData')
    }
    await delay(wait, undefined, { signal })
  }
}

/** Totals of up to 50 buckets: one request for each number, whatever the count of buckets. */
async function tencentBatch(
  keys: Keys,
  buckets: string[],
  opts: Options,
): Promise<Map<string, BucketTotals | Error>> {
  const metrics = COS_METRICS.flatMap(([storageClass, bytes, objects]) => [
    { storageClass, kind: 'bytes' as const, metric: bytes },
    { storageClass, kind: 'objects' as const, metric: objects },
  ])
  const points = new Map<string, Point[]>(buckets.map((b) => [b, []]))
  let first = true
  await inTurn(metrics, async (m) => {
    const isFirst = first
    first = false
    let res: Array<{ bucket?: string; times: number[]; values: number[] }>
    try {
      res = await askTencent(keys, m.metric, buckets, opts)
    } catch (err) {
      if (
        isFirst ||
        opts.signal?.aborted ||
        /AuthFailure|Unauthorized|InvalidParameter/i.test(String(err))
      ) {
        throw err
      }
      return
    }
    for (const { bucket, times, values } of res) {
      const list = points.get(bucket ?? (buckets.length === 1 ? buckets[0]! : ''))
      times.forEach((seconds, i) => {
        const value = Number(values[i] ?? Number.NaN)
        if (!Number.isFinite(value)) return
        list?.push({
          ...m,
          at: seconds * 1000,
          // The days of this service are those of China (UTC+8).
          date: new Date(seconds * 1000 + 8 * 3_600_000).toISOString().slice(0, 10),
          value: m.kind === 'bytes' ? value * 1024 ** 2 : value,
        })
      })
    }
  })
  const out = new Map<string, BucketTotals | Error>()
  for (const [bucket, list] of points) {
    try {
      out.set(
        bucket,
        combine(TENCENT, list, [
          'Sizes come in whole or rounded MB. The parts of unfinished uploads are not included.',
        ]),
      )
    } catch (err) {
      out.set(bucket, err as Error)
    }
  }
  return out
}

/**
 * One bucket that the service does not accept must not hide the others, so they are asked alone then.
 * Any other failure is about its own part. Without any answer, as with a refused key, it is thrown.
 */
export async function tencentTotals(
  keys: Keys,
  buckets: string[],
  opts: Options = {},
): Promise<Map<string, BucketTotals | Error>> {
  const out = new Map<string, BucketTotals | Error>()
  for (let i = 0; i < buckets.length; i += TENCENT_BATCH) {
    const part = buckets.slice(i, i + TENCENT_BATCH)
    let found: Map<string, BucketTotals | Error>
    try {
      found = await tencentBatch(keys, part, opts)
    } catch (err) {
      if (opts.signal?.aborted || (i === 0 && !/InvalidParameter/.test(String(err)))) throw err
      const alone = part.length > 1 && /InvalidParameter/.test(String(err))
      found = new Map(part.map((b) => [b, err as Error]))
      for (const bucket of alone ? part : []) {
        const own = await tencentBatch(keys, [bucket], opts).catch((e) => {
          if (opts.signal?.aborted) throw e
          return new Map([[bucket, e as Error]])
        })
        found.set(bucket, own.get(bucket)!)
      }
    }
    for (const [bucket, totals] of found) out.set(bucket, totals)
  }
  return out
}

export async function tencentBucketTotals(
  keys: Keys,
  bucket: string,
  opts: Options = {},
): Promise<BucketTotals> {
  const totals = (await tencentTotals(keys, [bucket], opts)).get(bucket)!
  if (totals instanceof Error) throw totals
  return totals
}

/** https://cloud.baidu.com/doc/BCM/s/Plutjdhx0 */
const BOS_METRICS: Array<[storageClass: string, bytes: string, objects: string]> = [
  ['STANDARD', 'BucketSpaceUsedBytes', 'BucketObjectCount'],
  ['STANDARD_IA', 'BucketStandardIAStorageBytes', 'BucketStandardIAObjectCount'],
  ['COLD', 'BucketColdSpaceUsedBytes', 'BucketColdObjectCount'],
  ['ARCHIVE', 'BucketArchiveSpaceUsedBytes', 'BucketArchiveObjectCount'],
  ['MAZ_STANDARD', 'BucketMAZSpaceUsedBytes', 'BucketMAZObjectCount'],
  ['MAZ_STANDARD_IA', 'BucketMAZStandardIASpaceUsedBytes', 'BucketMAZStandardIAObjectCount'],
]

const BOS_SERIES = BOS_METRICS.flatMap(([storageClass, bytes, objects]) => [
  { storageClass, kind: 'bytes' as const, metric: bytes },
  { storageClass, kind: 'objects' as const, metric: objects },
])
type BosSeries = (typeof BOS_SERIES)[number]
interface BosPoint {
  average?: number
  timestamp: string
}

const BCM = 'Baidu Cloud Monitor'
const BOS_AVERAGE =
  'Sizes and counts are averages of the day, so they can differ from what is there now.'
/** Most buckets that one request may ask for: https://cloud.baidu.com/doc/BCM/s/qlu15rkn3 */
const BCM_BATCH = 100

async function askBcm(keys: Keys, url: URL, now: Date, body?: unknown, signal?: AbortSignal) {
  const method = body === undefined ? 'GET' : 'POST'
  const headers: Record<string, string> = {
    'x-bce-date': `${now.toISOString().slice(0, 19)}Z`,
    ...(keys.sessionToken ? { 'x-bce-security-token': keys.sessionToken } : {}),
  }
  const authorization = signBaidu(keys, { method, url, headers }, now)
  const { status, json } = await send(
    BCM,
    url,
    {
      method,
      headers: {
        ...headers,
        authorization,
        ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    signal,
  )
  if (status !== 200) {
    throw refused(
      BCM,
      String(json.code ?? status),
      json.message ?? '',
      'reading Cloud Monitor (BCM)',
    )
  }
  return json
}

/** One value for each day: the last one that was measured. */
function bosDays(series: BosSeries, list: BosPoint[]): Point[] {
  const days = new Map<string, Point>()
  for (const p of list) {
    if (!Number.isFinite(p.average)) continue
    const point = { ...series, at: Date.parse(p.timestamp), date: p.timestamp.slice(0, 10) }
    const old = days.get(point.date)
    if (!old || old.at <= point.at) days.set(point.date, { ...point, value: p.average! })
  }
  return [...days.values()]
}

const bosSpan = (now: Date) => ({
  // Baidu keeps 40 days: https://cloud.baidu.com/doc/BOS/s/slkroxiw3
  startTime: `${new Date(now.getTime() - 40 * DAY).toISOString().slice(0, 19)}Z`,
  endTime: `${now.toISOString().slice(0, 19)}Z`,
})

/** All metrics of up to 100 buckets in one request. Buckets without any value are left out. */
export async function bosBatch(
  keys: Keys,
  region: string,
  accountId: string,
  buckets: string[],
  { signal, baseUrl, now = new Date() }: Options,
): Promise<Map<string, BucketTotals>> {
  const url = new URL(
    '/csm/api/v2/data/metricAllData',
    baseUrl ?? `https://bcm.${region}.baidubce.com`,
  )
  const json = await askBcm(
    keys,
    url,
    now,
    {
      userId: accountId,
      scope: 'BCE_BOS',
      region,
      type: 'Instance',
      metricNames: BOS_SERIES.map((s) => s.metric),
      statistics: ['average'],
      dimensions: buckets.map((value) => [{ name: 'BucketId', value }]),
      cycle: 86_400,
      ...bosSpan(now),
    },
    signal,
  )
  const metrics = json.metrics ?? json.result?.metrics
  if (!Array.isArray(metrics)) {
    throw new Error(
      `${BCM} answered without a list of metrics. It holds: ${Object.keys(json).join(', ') || 'nothing'}.`,
    )
  }
  const points = new Map<string, Point[]>()
  for (const m of metrics) {
    const bucket = m.dimensions?.find?.((d: { name: string }) => d.name === 'BucketId')?.value
    const series = BOS_SERIES.find((s) => s.metric === m.metricName)
    if (!bucket || !series || !Array.isArray(m.dataPoints)) continue
    points.set(bucket, [...(points.get(bucket) ?? []), ...bosDays(series, m.dataPoints)])
  }
  const out = new Map<string, BucketTotals>()
  for (const [bucket, list] of points) {
    if (list.some((p) => p.kind === 'bytes')) out.set(bucket, combine(BCM, list, [BOS_AVERAGE]))
  }
  return out
}

/** One metric at a time: https://cloud.baidu.com/doc/BCM/s/9jwvym3kb */
export async function bosOneByOne(
  keys: Keys,
  region: string,
  accountId: string,
  bucket: string,
  { signal, baseUrl, now = new Date() }: Options,
): Promise<BucketTotals> {
  const base = baseUrl ?? `https://bcm.${region}.baidubce.com`
  const read = async (m: BosSeries, periodSeconds: number): Promise<Point[]> => {
    const url = new URL(`/json-api/v1/metricdata/${encode(accountId)}/BCE_BOS/${m.metric}`, base)
    url.search = new URLSearchParams({
      dimensions: `BucketId:${bucket}`,
      'statistics[]': 'average',
      periodInSecond: String(periodSeconds),
      ...bosSpan(now),
    }).toString()
    const json = await askBcm(keys, url, now, undefined, signal)
    if (!Array.isArray(json.dataPoints)) {
      throw refused(
        BCM,
        String(json.code ?? 'no dataPoints'),
        json.message ?? '',
        'reading Cloud Monitor (BCM)',
      )
    }
    return bosDays(m, json.dataPoints)
  }
  const readAll = async (periodSeconds: number) => {
    const notes: string[] = []
    const points = await inTurn(BOS_SERIES, async (m) => {
      try {
        return await read(m, periodSeconds)
      } catch (err) {
        // A class that this region does not have must not hide the others. The first one, which is
        // asked alone, stands for the key and the account.
        if (signal?.aborted || m === BOS_SERIES[0]) throw err
        notes.push(`Not included: ${m.storageClass}. ${(err as Error).message}`)
        return []
      }
    })
    return { points: points.flat(), notes: [...new Set(notes)] }
  }
  let found = await readAll(86_400)
  // The documentation does not say for which periods BOS keeps values, and its example is shorter.
  if (found.points.length === 0) found = await readAll(3600)
  return combine(BCM, found.points, [BOS_AVERAGE, ...found.notes])
}

/** Totals of many buckets. What the shared request does not answer is asked for bucket by bucket. */
export async function bosTotals(
  keys: Keys,
  region: string,
  accountId: string,
  buckets: string[],
  opts: Options = {},
): Promise<Map<string, BucketTotals | Error>> {
  const out = new Map<string, BucketTotals | Error>()
  for (let i = 0; i < buckets.length; i += BCM_BATCH) {
    const part = buckets.slice(i, i + BCM_BATCH)
    const batch = await bosBatch(keys, region, accountId, part, opts).catch((err) => {
      if (opts.signal?.aborted) throw err
      return new Map<string, BucketTotals>()
    })
    for (const [name, totals] of batch) if (part.includes(name)) out.set(name, totals)
  }
  const missing = buckets.filter((b) => !out.has(b))
  for (let i = 0; i < missing.length; i += 4) {
    await Promise.all(
      missing.slice(i, i + 4).map(async (bucket) => {
        const totals = await bosOneByOne(keys, region, accountId, bucket, opts).catch((err) => {
          if (opts.signal?.aborted) throw err
          return err as Error
        })
        out.set(bucket, totals)
      }),
    )
  }
  return out
}

export async function bosBucketTotals(
  keys: Keys,
  region: string,
  accountId: string,
  bucket: string,
  opts: Options = {},
): Promise<BucketTotals> {
  const totals = (await bosTotals(keys, region, accountId, [bucket], opts)).get(bucket)!
  if (totals instanceof Error) throw totals
  return totals
}
