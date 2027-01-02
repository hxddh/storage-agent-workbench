#!/usr/bin/env node
/**
 * Tries this version on a bucket of a real cloud account, before a release. It is not a part of the
 * product.
 *
 *   pnpm build
 *   node scripts/check-cloud.mjs --connection <name> --bucket <test bucket>            reads only
 *   node scripts/check-cloud.mjs --connection <name> --bucket <test bucket> --write    everything
 *
 * It uses a connection that is saved in Storage Agent on this computer. With --write it puts a few
 * small objects into one new folder of its own, adds one lifecycle and one CORS rule, puts the rules
 * back as they were, and deletes the folder. The result has no keys, accounts or names in it.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const USAGE =
  'Usage: node scripts/check-cloud.mjs --connection <name> --bucket <test bucket> [--write] [--out <file>]'
const { values } = parseArgs({
  options: {
    connection: { type: 'string' },
    bucket: { type: 'string' },
    write: { type: 'boolean' },
    out: { type: 'string' },
  },
})
if (!values.connection || !values.bucket) {
  console.error(USAGE)
  process.exit(64)
}
const { bucket } = values

const from = (path) => import(new URL(`../dist/${path}.js`, import.meta.url).href)
const [files, db, registry, checkup, kernel, config, presigned, shared] = await Promise.all(
  [
    'state/files',
    'state/db',
    'drivers/registry',
    'engine/checkup',
    'change/kernel',
    'change/config',
    'storage/presigned',
    'drivers/shared',
  ].map(from),
).catch((err) => {
  console.error(`Run "pnpm build" first. (${err.message})`)
  process.exit(1)
})

// The history and goals of the person stay out of this: only the connection is taken over.
const profile = files.resolveStorageProfile(values.connection)
db.closeDb()
const home = mkdtempSync(join(tmpdir(), 'sagent-check-'))
process.env.SAGENT_HOME = home
files.upsertStorageProfile({ ...profile, name: 'check' })
const driver = registry.getDriver('check')

const run = randomBytes(4).toString('hex')
const folder = `sagent-check-${run}/`
/** Files with rules that could not be put back. */
const notRestored = []
const { add, hide } = checkup.hider()
add(bucket, '<bucket>')
add(profile.accessKeyId, '<key id>')
add(profile.name, '<connection>')
checkup.hideAddress(driver, add)

const items = []
const note = (what, result, detail = '') => {
  items.push({ what, result, detail: hide(detail) })
  const mark = { ok: '✓', failed: '✗' }[result] ?? '○'
  console.log(`${mark} ${what}${detail ? `: ${hide(detail)}` : ''}`)
}
class Skip extends Error {}
let stopped = false
process.on('SIGINT', () => {
  stopped = true
  console.log('Stopping. The bucket is cleaned up first.')
})
const attempt = async (what, work, always = false) => {
  if (stopped && !always) return false
  try {
    note(what, 'ok', (await work()) || '')
    return true
  } catch (err) {
    if (err instanceof Skip) note(what, 'skipped', err.message)
    else note(what, 'failed', shared.providerWords(err))
    return false
  }
}
const must = (ok, message) => {
  if (!ok) throw new Error(message)
}
const change = async (intent) => {
  const { id } = await kernel.proposeChange({
    connectionId: 'check',
    bucket,
    intent,
    actor: 'human',
  })
  return finish(id)
}
const finish = async (id) => {
  const done = await kernel.applyChange(id, { confirmed: true })
  must(done.status === 'applied', `${done.status}: ${done.receipt?.error ?? 'no reason given'}`)
  return done
}
const listed = async (from = driver) => {
  const page = await from.listObjects(bucket, { prefix: folder, delimiter: '' })
  return page.objects.map((o) => o.key.slice(folder.length)).sort()
}

/** Adds one rule through the same path as the product, then puts back exactly what was there. */
const ruleRoundTrip = async (section, valueWith) => {
  const before = await config.readBucket(driver, bucket)
  const version = before.versions[section]
  if (!version || !config.canWriteSection(driver, section)) {
    throw new Skip('These rules cannot be read or written with this key.')
  }
  const now = config.sectionFrom(before, section)
  const saved = resolve(`sagent-check-${run}-${section}-before.json`)
  writeFileSync(saved, JSON.stringify({ section, rules: now }, null, 2), { mode: 0o600 })
  const intent = { type: 'config', section, value: valueWith(now), baseVersion: version }
  const { id } = await kernel.proposeChange({
    connectionId: 'check',
    bucket,
    intent,
    actor: 'human',
  })
  let error
  try {
    await finish(id)
  } catch (err) {
    error = err
  }
  // Also after a failure: it can be unknown whether the rules were written.
  let restored = false
  const look = async () => {
    const after = await config.readBucket(driver, bucket)
    restored = after.versions[section] === version
    return JSON.stringify(config.sectionFrom(after, section) ?? null)
  }
  try {
    await look()
    if (restored) error ??= new Error('The new rule was not there after it was written.')
    else if (!error) {
      try {
        await finish((await kernel.proposeUndo(id, { actor: 'human' })).id)
      } catch (err) {
        error = new Error(`Undo did not work. ${shared.providerWords(err)}`)
      }
    }
    // Without our own rule in it, somebody else changed the rules, and theirs are left alone.
    if (!restored && (await look()).includes(run)) {
      await config.writeSection(driver, bucket, section, now)
      await look()
    }
  } catch (err) {
    error ??= err
  }
  if (!restored) {
    notRestored.push(saved)
    throw new Error(`The rules are not as before. ${error ? shared.providerWords(error) : ''}`)
  }
  rmSync(saved, { force: true })
  if (/not[ -]?implemented/i.test(error?.message)) throw new Skip('Not offered by this storage.')
  if (error) throw error
  return 'Added, read back, and put back as it was.'
}

/** The same bucket as it looks when the keys come from ~/.aws. */
const S3_ADDRESS = {
  oss: (r) => `https://s3.${r.startsWith('oss-') ? r : `oss-${r}`}.aliyuncs.com`,
  cos: (r) => `https://cos.${r}.myqcloud.com`,
  bos: (r) => `https://s3.${r}.bcebos.com`,
}

let left = false
let version = ''
try {
  const { items: read, ...about } = await checkup.checkConnection(driver, bucket)
  version = about.version
  console.log(`Storage Agent ${about.version}, ${about.provider}, ${about.region}\n`)
  for (const i of read) note(i.what, i.result, i.detail)
  await attempt('Numbers of the bucket are whole', async () => {
    if (!driver.getBucketTotals) throw new Skip('Not offered by this storage.')
    const t = await driver.getBucketTotals(bucket)
    must(Number.isInteger(t.totalBytes) && Number.isInteger(t.objectCount ?? 0), 'They are not.')
  })
  const address = S3_ADDRESS[driver.provider]?.(driver.region)
  await attempt('The same bucket through an AWS profile', async () => {
    if (!address) throw new Skip('Only for OSS, COS and BOS.')
    files.upsertStorageProfile({
      ...profile,
      name: 'imported',
      provider: 'aws',
      region: 'us-east-1',
      endpoint: address,
    })
    const other = registry.getDriver('imported')
    must(other.provider === driver.provider, 'It was taken for another cloud.')
    must(registry.storeOf('imported') === registry.storeOf('check'), 'It counts as another bucket.')
    await other.listObjects(bucket, { maxKeys: 1 })
  })

  if (values.write && !stopped) {
    must((await listed()).length === 0, 'The new folder is not empty.')
    left = true
    const text = `Storage Agent check ${run}\n`
    const large = randomBytes(6 * 1024 * 1024)
    const uploaded = await attempt('Upload', async () => {
      await driver.putObject(bucket, `${folder}a b+中文.txt`, Buffer.from(text), {
        contentType: 'text/plain',
      })
      await driver.putObject(bucket, `${folder}large.bin`, large)
    })
    if (uploaded) {
      await attempt('Read it back', async () => {
        const bytes = await driver.getObjectRange(bucket, `${folder}a b+中文.txt`, 0, 999)
        must(Buffer.from(bytes).toString() === text, 'The content differs.')
        const stat = await driver.statObject(bucket, `${folder}large.bin`)
        must(stat.size === large.length, `The size is ${stat.size}.`)
      })
      await attempt('Copy', async () => {
        await change({
          type: 'copy',
          keys: [`${folder}a b+中文.txt`, `${folder}large.bin`],
          destBucket: bucket,
          destPrefix: `${folder}copy/`,
        })
        const count = (await listed()).length
        must(count === 4, `There are ${count} objects instead of 4.`)
      })
      await attempt('Tags', async () => {
        await change({ type: 'tags', key: `${folder}a b+中文.txt`, tags: { check: 'yes' } })
        const { tags } = await driver.statObject(bucket, `${folder}a b+中文.txt`)
        must(tags?.check === 'yes', 'The tag is not there.')
      })
      await attempt('Temporary link', async () => {
        const url = await driver.getPresignedUrl(bucket, `${folder}a b+中文.txt`, 300)
        const said = presigned.explainPresignedUrl(url)
        must(said.valid, `It is explained as invalid: ${said.issues.map((i) => i.code).join(', ')}`)
        const res = await fetch(url)
        must(res.ok && (await res.text()) === text, `It answered ${res.status}.`)
      })
    }
    await attempt('Add and undo a lifecycle rule', () =>
      ruleRoundTrip('lifecycle', (now) => ({
        rules: [
          // What we do not know of a rule is kept by the product. It is not a part of the input.
          ...now.rules.map(({ raw: _raw, ...rule }) => rule),
          { id: `sagent-check-${run}`, status: 'Enabled', prefix: folder, expirationDays: 1 },
        ],
      })),
    )
    await attempt('Add and undo a CORS rule', () =>
      ruleRoundTrip('cors', (now) => [
        ...now,
        { allowedOrigins: [`https://${run}.example.com`], allowedMethods: ['GET'] },
      ]),
    )
    await attempt('Delete', async () => {
      const keys = await listed()
      if (keys.length === 0) throw new Skip('Nothing was uploaded.')
      await change({ type: 'delete', items: keys.map((k) => ({ key: folder + k })) })
      must((await listed()).length === 0, 'Some are still there.')
    })
  }
} catch (err) {
  note('The check itself', 'failed', shared.providerWords(err))
} finally {
  if (left) {
    const clean = await attempt(
      'Nothing is left behind',
      async () => {
        const rest = await listed()
        if (rest.length > 0) {
          await driver.deleteObjects(
            bucket,
            rest.map((k) => ({ key: folder + k })),
          )
        }
        const versions = async () => {
          if ((await driver.getVersioning(bucket)) === 'Disabled') return []
          const page = await driver.listObjectVersions(bucket, { prefix: folder })
          // Only what is in our own folder, whatever the store answers.
          return page.versions.filter((v) => v.key.startsWith(folder) && v.versionId)
        }
        const old = await versions()
        if (old.length > 0) {
          await driver.deleteObjects(
            bucket,
            old.map((v) => ({ key: v.key, versionId: v.versionId })),
          )
        }
        must((await listed()).length + (await versions()).length === 0, 'Some objects remain.')
        must(notRestored.length === 0, 'Some rules are not as before.')
      },
      true,
    )
    if (!clean) console.log(`Look for the folder "${folder}" in the bucket, and delete it by hand.`)
    // Only on the screen: a path can have a name in it.
    for (const file of notRestored) {
      console.log(`Put these rules back by hand, as they were before: ${file}`)
    }
  }
  db.closeDb()
  rmSync(home, { recursive: true, force: true })
}

const out = resolve(values.out ?? `sagent-check-${driver.provider}-${run}.json`)
const result = {
  version,
  checkedAt: new Date().toISOString(),
  provider: driver.provider,
  wrote: Boolean(values.write),
  stopped,
  items,
}
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`)
const failed = items.filter((i) => i.result === 'failed').length
console.log(`\n${failed === 0 ? 'Everything worked.' : `${failed} did not work.`} Result: ${out}`)
console.log('It has no keys, accounts or names in it, so it can be passed on.')
process.exitCode = failed > 0 || stopped ? 1 : 0
