/**
 * Which cloud a connection really belongs to. Credentials for every cloud end up in `~/.aws` or as
 * "S3-compatible", so the address decides and not the type that somebody chose.
 */
import { AWS_HOST, awsOrCompatible } from '../state/ambient.js'
import type { StorageProfile } from '../state/files.js'
import { resolveCosEndpoint } from './cos.js'
import { isOssDomain, normalizeOssRegion, ossRegionOfHost } from './oss.js'
import { asBosProfile } from './s3.js'

type Cloud = 'aws' | 'oss' | 'cos' | 'bos' | 'r2'
/** Hosts of the storage of each cloud. Servers of its customers can have names there as well. */
export const OWN_HOSTS: Record<Cloud, RegExp> = {
  aws: AWS_HOST,
  oss: /(^|\.)((vpc100-)?oss(-[a-z0-9-]+)?|oss\.[a-z0-9-]+\.privatelink)\.aliyuncs\.com$/i,
  cos: /(^|\.)cos[a-z0-9-]*(\.[a-z0-9-]+)?\.(myqcloud\.com|tencentcos\.(cn|com))$/i,
  bos: /(^|\.)(bcebos\.com|baidubce\.com)$/i,
  r2: /(^|\.)r2\.cloudflarestorage\.com$/i,
}

function urlOf(endpoint: string | undefined): URL | undefined {
  const text = endpoint?.trim()
  if (!text) return undefined
  try {
    return new URL(text.includes('://') ? text : `https://${text}`)
  } catch {
    return undefined
  }
}

const cloudOf = (host: string): Cloud | undefined =>
  (Object.keys(OWN_HOSTS) as Cloud[]).find((c) => OWN_HOSTS[c].test(host))

/**
 * Where an OSS or COS connection points. The public endpoint of a region says no more than the
 * region, and without it buckets in every region work. Others, e.g. internal ones, are kept.
 */
export function placeOf(
  provider: 'oss' | 'cos',
  rawEndpoint: string | undefined,
  configured: string | undefined,
): { region: string; endpoint?: string; note: string } {
  // OSS has the same addresses for its S3 protocol, with "s3." in front.
  const endpoint = rawEndpoint
    ?.trim()
    .replace(/^(https?:\/\/)?s3\.(oss-[^/]*\.aliyuncs\.com)/i, '$1$2')
  const fromHost =
    endpoint &&
    (provider === 'oss' ? ossRegionOfHost(endpoint) : resolveCosEndpoint(endpoint).region)
  const own = provider === 'oss' ? configured && normalizeOssRegion(configured) : configured
  const region = fromHost || own || (provider === 'oss' ? 'oss-cn-hangzhou' : 'ap-guangzhou')
  const url = endpoint && (endpoint.includes('://') ? endpoint : `https://${endpoint}`)
  const plain =
    provider === 'oss' ? `https://${region}.aliyuncs.com` : `https://cos.${region}.myqcloud.com`
  return {
    region,
    endpoint: url && url.replace(/\/+$/, '').toLowerCase() !== plain ? url : undefined,
    note: fromHost || own ? '' : ` (names no region: ${region} is assumed)`,
  }
}

/** Regional address of AWS that says no more than its region. */
const AWS_PLAIN = /^s3(?:[.-]([a-z]{2}(?:-[a-z]+)+-\d+))?\.amazonaws\.com(?:\.cn)?$/i

/** An address for everybody, typed out, limits a connection to one region. Leaving it empty does not. */
function withoutPlainAddress(profile: StorageProfile): StorageProfile {
  const url = urlOf(profile.endpoint)
  if (url?.protocol !== 'https:' || url.port || url.pathname !== '/' || url.search) return profile
  const { provider } = profile
  if (provider === 'aws') {
    const plain = AWS_PLAIN.exec(url.hostname)
    return plain
      ? { ...profile, endpoint: undefined, region: plain[1]?.toLowerCase() ?? profile.region }
      : profile
  }
  if (provider !== 'oss' && provider !== 'cos') return profile
  const { region, endpoint } = placeOf(provider, profile.endpoint, profile.region)
  return endpoint ? profile : { ...profile, region, endpoint }
}

/** Nobody has a certificate for these, so an address without "https://" means http. */
const isNearby = (host: string) =>
  !host.includes('.') ||
  /\.(local|internal|lan|localhost)$/i.test(host) ||
  /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[)/.test(host)

export function withScheme(endpoint: string | undefined): string | undefined {
  const text = endpoint?.trim()
  const url = urlOf(text)
  if (!text || !url || text.includes('://')) return text || undefined
  return `${isNearby(url.hostname) ? 'http' : 'https'}://${text}`
}

/** What a connection is, from what was typed or saved. */
export function asKnownCloud(profile: StorageProfile): StorageProfile {
  return withoutPlainAddress(identified({ ...profile, endpoint: withScheme(profile.endpoint) }))
}

/** The profile as a connection of the cloud that its address belongs to. */
function identified(profile: StorageProfile): StorageProfile {
  const url = urlOf(profile.endpoint)
  const cloud = url && cloudOf(url.hostname)
  if (!url || !cloud) {
    return profile.provider === 'aws'
      ? { ...profile, provider: awsOrCompatible(profile.endpoint) }
      : profile
  }
  if (cloud === 'bos') return asBosProfile(profile)
  if (cloud === profile.provider) return profile
  if (cloud === 'oss' || cloud === 'cos') {
    // `bucket.oss-cn-beijing.aliyuncs.com` or `bucket-125.cos.ap-guangzhou.myqcloud.com`.
    const [, bucket, service] =
      /^(?:(.+)\.)??((?:s3\.)?oss-[a-z0-9-]+\.aliyuncs\.com|cos[a-z-]*\.[a-z0-9-]+\.(?:myqcloud\.com|tencentcos\.(?:cn|com)))$/i.exec(
        url.hostname,
      ) ?? []
    // Signing needs the region, and an address without one, e.g. for acceleration, does not tell it.
    const regional =
      cloud === 'oss' ? ossRegionOfHost(service ?? '') : resolveCosEndpoint(service ?? '').region
    if (!service || !regional || url.port) {
      // Both want the bucket in front of the host.
      return { ...profile, forcePathStyle: profile.forcePathStyle ?? false }
    }
    const { region, endpoint } = placeOf(cloud, `${url.protocol}//${service}`, undefined)
    return {
      ...profile,
      provider: cloud,
      region,
      endpoint,
      forcePathStyle: undefined,
      defaultBucket: profile.defaultBucket || bucket,
    }
  }
  return { ...profile, provider: cloud, region: cloud === 'r2' ? 'auto' : profile.region }
}

/** AWS runs separate clouds: a bucket name in one says nothing about the others. */
const partitionOf = (region: string | undefined) =>
  /^(cn|us-gov|us-iso[a-z]*|eu-isoe|eusc)-/.exec(region ?? '')?.[0].replace(/^(.*)-$/, '-$1') ?? ''

/** One spelling for the ways to write an address. */
function addressOf(endpoint: string | undefined): string {
  const url = urlOf(endpoint)
  if (!url) return endpoint?.trim() ?? ''
  const host = url.host.replace(/^(localhost|\[::1\])(?=:|$)/, '127.0.0.1')
  return `${url.protocol}//${host}${url.pathname.replace(/\/+$/, '')}`
}

/** Provider and address of a connection, as it was saved: old changes are kept under this name. */
export function placeOfProfile(profile: StorageProfile): string {
  const { provider, endpoint, region } = identified(profile)
  // Whether a server is called MinIO or "S3-compatible" makes no difference to what is on it.
  const kind = provider === 'minio' ? 's3-compatible' : provider
  // BOS has one address for each region, which a connection may or may not write out.
  const host = urlOf(endpoint)?.hostname
  if (kind === 'bos' && (!host || OWN_HOSTS.bos.test(host))) return `bos ${region}`
  return `${kind}${kind === 'aws' ? partitionOf(region) : ''} ${addressOf(endpoint)}`
}

/**
 * Equal for two connections when the same bucket name means the same bucket. AWS, OSS, COS and BOS
 * give each bucket name out once, whatever the region. Any other address is a store of its own.
 */
export function storeOfProfile(profile: StorageProfile): string {
  const { provider, endpoint, region } = asKnownCloud(profile)
  const host = urlOf(endpoint)?.hostname
  const customCloudDomain =
    (provider === 'oss' && Boolean(host && isOssDomain(host))) ||
    provider === 'cos' ||
    provider === 'bos'
  const cloud = host && !customCloudDomain ? cloudOf(host) : provider
  if (cloud && /^(aws|oss|cos|bos)$/.test(cloud)) {
    return `${cloud}${cloud === 'aws' ? partitionOf(region) : ''}`
  }
  return addressOf(endpoint).replace(/^https?:\/\//, '') || provider
}
