/**
 * Tries, one by one, what this app reads through a connection, and keeps what the provider answers.
 * Nothing is written. Keys, names of buckets, objects, people and own hosts, and account numbers are
 * replaced in the result, so it can be passed on.
 */

import { isNotFound } from '../drivers/errors.js'
import { providerWords } from '../drivers/shared.js'
import type { GovernanceSection, StorageDriver } from '../drivers/types.js'
import { APP_VERSION } from '../generated/assets.js'
import { OWN_HOSTS } from '../goals/store.js'
import { redactSecrets } from '../safety/redact.js'
import { resolveStorageProfile } from '../state/files.js'

export interface CheckupItem {
  what: string
  /** `unsupported`: this storage does not have it. `skipped`: nothing to try it on. */
  result: 'ok' | 'failed' | 'unsupported' | 'skipped'
  detail: string
}
export interface Checkup {
  version: string
  checkedAt: string
  provider: string
  region: string
  endpoint: string
  items: CheckupItem[]
}

const TIMEOUT_MS = 45_000
const SECTIONS: Record<GovernanceSection, string> = {
  publicAccessBlock: 'Block public access',
  policy: 'Bucket policy',
  acl: 'Bucket ACL',
  lifecycle: 'Lifecycle rules',
  cors: 'CORS rules',
  versioning: 'Versioning',
  encryption: 'Default encryption',
  ownership: 'Object ownership',
  referer: 'Referer list',
  logging: 'Access logging',
  multiparts: 'Unfinished uploads',
}

async function within<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('No answer within 45 seconds.')), TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const escaped = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

/** What providers and SDKs put into messages about who asked for what. */
const PRIVATE: Array<[RegExp, string]> = [
  // A bucket in front of the address of its cloud.
  [
    /[a-z0-9][a-z0-9.-]*(?=\.(?:cos\.[a-z0-9-]+\.(?:myqcloud|tencentcos)\.|s3(?:[.-][a-z0-9-]+)*\.amazonaws\.|oss-[a-z0-9-]+\.aliyuncs\.|(?:s3\.)?[a-z-]+\.bcebos\.))/gi,
    '<other bucket>',
  ],
  [/\b(?:arn|acs|qcs):[\w-]*:(?:<[^<>]*>|[^\s"'<>,;])*/g, '<resource>'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi, '<email>'],
  [/\bSTS\.\w{8,}/g, '<key id>'],
  [/\b(?:AKIA|ASIA|AROA|AIDA|LTAI|AKID|ALTAK)[\w-]{8,}/g, '<key id>'],
  // Account numbers have 10 to 20 digits, or are 32 or 64 hex digits.
  [/(?<!\d|\d\.)\d{10,20}(?!\d|\.\d)/g, '<account>'],
  [/(?<![0-9a-z])(?:[0-9a-f]{64}|[0-9a-f]{32})(?![0-9a-z])/gi, '<account>'],
  [/(?<![\d.])(?!127\.)\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/g, '<address>'],
  [
    /(?<![\w:])(?!::1\b)(?=[0-9a-f:]*::|(?:[0-9a-f]{1,4}:){7})[0-9a-f:]{3,}(?![\w:])/gi,
    '<address>',
  ],
]

/** Every way an object name appears in a URL or a message. */
function spellingsOf(name: string): string[] {
  const path = name.split('/').map(encodeURIComponent).join('/')
  const strict = path.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)
  const all = [name, path, strict, strict.replaceAll('%20', '+'), encodeURIComponent(name)]
  all.push(encodeURI(name), JSON.stringify(name).slice(1, -1))
  return [...new Set(all)]
}

/** Replaces private names in text. A name inside a longer word is only a part of that word. */
function hider() {
  const names: Array<{ find: RegExp; name: string; label: string }> = []
  return {
    add(name: string | undefined, label: string) {
      for (const text of name ? spellingsOf(name) : []) {
        const find = new RegExp(
          `(?:(?<![A-Za-z0-9])|(?<=%[0-9a-f]{2}))${escaped(text)}(?![A-Za-z0-9])`,
          'gi',
        )
        names.push({ find, name: text, label })
      }
      names.sort((a, b) => b.name.length - a.name.length)
    },
    hide(text: string) {
      let out = redactSecrets(text)
      for (const { find, label } of names) out = out.replace(find, label)
      for (const [find, label] of PRIVATE) out = out.replace(find, label)
      return out
    },
  }
}

/** The address, when it is one of the cloud itself. Another host can be the name of a company. */
function publicHost(driver: StorageDriver): { host: string; own: boolean } {
  const host = (driver.endpoint ?? '')
    .replace(/^(https?:\/\/)?([^@/]*@)?/i, '')
    .split('/')[0]!
    .toLowerCase()
  const known =
    driver.provider === 'r2' ? /\.r2\.cloudflarestorage\.com$/ : OWN_HOSTS[driver.provider]
  return { host, own: !host || Boolean(known?.test(host.replace(/:\d+$/, ''))) }
}

export async function checkConnection(driver: StorageDriver, bucket?: string): Promise<Checkup> {
  const { add, hide } = hider()
  const { host, own } = publicHost(driver)
  const address = (driver.endpoint ?? '').replace(/^(https?:\/\/)?([^@/]*@)?/i, '')
  // Your own server can have a region with a name of yours.
  const publicRegion = own || /^(auto|default|local|[a-z]{2}(-[a-z]+)+-\d)?$/.test(driver.region)
  try {
    add(resolveStorageProfile(driver.id).accessKeyId, '<key id>')
  } catch {
    // Not saved, such as the demo.
  }
  if (!own) {
    add(host, '<own host>')
    add(host.replace(/:\d+$/, ''), '<own host>')
    add(address.split('/').slice(1).join('/').replace(/\/+$/, ''), '<own path>')
    if (!publicRegion) add(driver.region, '<own region>')
  }
  const items: CheckupItem[] = []
  const attempt = async (what: string, run: () => Promise<string>): Promise<void> => {
    try {
      items.push({ what, result: 'ok', detail: hide(await within(run())) })
    } catch (err) {
      items.push({ what, result: 'failed', detail: hide(providerWords(err)) })
    }
  }
  const skip = (what: string, detail: string) => items.push({ what, result: 'skipped', detail })

  let name = bucket || driver.defaultBucket
  await attempt('List buckets', async () => {
    const buckets = await driver.listBuckets()
    name ||= buckets[0]?.name
    for (const b of buckets) if (b.name !== name) add(b.name, '<other bucket>')
    return `${buckets.length} found`
  })
  if (name) {
    const target = name
    add(target, '<bucket>')
    let key: string | undefined
    await attempt('List objects', async () => {
      const page = await driver.listObjects(target, { maxKeys: 20 })
      key = page.objects.find((o) => !o.isFolder)?.key
      return page.objects.length > 0 ? 'Works' : 'Works. The bucket has no objects at the top.'
    })
    if (key) {
      const object = key
      add(object, '<object>')
      await attempt('Read an object', async () => {
        const stat = await driver.statObject(target, object)
        if (stat.size > 0) await driver.getObjectRange(target, object, 0, 0)
        return 'Works'
      })
    } else skip('Read an object', 'No object to try it on.')
    await attempt('List old versions', async () => {
      await driver.listObjectVersions(target, { maxKeys: 1 })
      return 'Works'
    })
    if (driver.getBucketTotals) {
      await attempt('Size and object count of the bucket', async () => {
        const t = await driver.getBucketTotals!(target)
        return `From ${t.source}, measured ${t.asOf}, ${t.trend.length} days of history`
      })
    } else {
      items.push({
        what: 'Size and object count of the bucket',
        result: 'unsupported',
        detail: 'This storage does not report whole-bucket totals.',
      })
    }
    for (const probe of driver.probes?.(target) ?? []) await attempt(probe.what, probe.run)
    try {
      const gov = await within(driver.getBucketGovernance(target))
      for (const [section, what] of Object.entries(SECTIONS) as Array<
        [GovernanceSection, string]
      >) {
        const said = hide(gov.sectionErrors?.[section] ?? '')
        if (gov.unsupportedSections?.includes(section)) {
          items.push({
            what,
            result: 'unsupported',
            detail: said || 'Not offered by this storage.',
          })
        } else if (gov.unreadableSections?.includes(section)) {
          items.push({ what, result: 'failed', detail: said || 'Could not be read.' })
        } else items.push({ what, result: 'ok', detail: 'Works' })
      }
    } catch (err) {
      items.push({
        what: 'Bucket settings',
        result: 'failed',
        detail: isNotFound(err) ? 'The bucket was not found.' : hide(providerWords(err)),
      })
    }
  } else skip('Everything else', 'No bucket to try it on. Name one that this key may read.')

  return {
    version: APP_VERSION,
    checkedAt: new Date().toISOString(),
    provider: driver.provider,
    region: publicRegion ? driver.region : '<own region>',
    endpoint: hide((driver.endpoint ?? '').replace(/^(https?:\/\/)?[^@/]*@/i, '$1')),
    items,
  }
}
