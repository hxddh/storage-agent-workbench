/**
 * Tries, one by one, what this app reads through a connection, and keeps what the provider answers.
 * Nothing is written. The result has no keys, and bucket and object names are replaced in it, so it
 * can be passed on.
 */
import { isNotFound } from '../drivers/errors.js'
import { providerWords } from '../drivers/shared.js'
import type { GovernanceSection, StorageDriver } from '../drivers/types.js'
import { APP_VERSION } from '../generated/assets.js'
import { redactSecrets } from '../safety/redact.js'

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

export async function checkConnection(driver: StorageDriver, bucket?: string): Promise<Checkup> {
  const names: Array<[string, string]> = []
  const hide = (text: string) => {
    let out = redactSecrets(text)
    for (const [name, label] of names) if (name) out = out.split(name).join(label)
    return out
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
    return `${buckets.length} found`
  })
  if (name) {
    const target = name
    names.push([target, '<bucket>'])
    let key: string | undefined
    await attempt('List objects', async () => {
      const page = await driver.listObjects(target, { maxKeys: 20 })
      key = page.objects.find((o) => !o.isFolder)?.key
      return page.objects.length > 0 ? 'Works' : 'Works. The bucket has no objects at the top.'
    })
    if (key) {
      const object = key
      names.unshift([object, '<object>'], [encodeURIComponent(object), '<object>'])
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
    region: driver.region,
    endpoint: hide((driver.endpoint ?? '').replace(/^(https?:\/\/)?[^@/]*@/, '$1')),
    items,
  }
}
