/** The promise of the product, checked on the source: cloud storage is written in one place only. */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const files = (dir: string): string[] =>
  readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|tsx|mjs)$/.test(f) && !f.includes('generated'))
    .map((f) => join(dir, f).replaceAll('\\', '/'))

const driverMethods = [
  ...readFileSync(join(root, 'src/drivers/types.ts'), 'utf8').matchAll(/^ {2}(\w+)\??\(/gm),
].map((m) => m[1]!)
// `checkLifecycle` only looks at rules, and `probes` are the reads of the connection check.
const isRead = (name: string) =>
  /^(get|list|stat|test|read|close)/.test(name) || ['checkLifecycle', 'probes'].includes(name)
const writes = driverMethods.filter((name) => !isRead(name))

it('knows every write method of a driver', () => {
  expect([...writes].sort()).toEqual([
    'abortMultipartUpload',
    'copyObject',
    'createBucket',
    'deleteObjects',
    'putBucketAcl',
    'putBucketCors',
    'putBucketEncryption',
    'putBucketLifecycle',
    'putBucketPolicy',
    'putBucketPublicAccessBlock',
    'putBucketReferer',
    'putObject',
    'setObjectTags',
  ])
})

it('calls them, and creates share links, only in the change kernel', () => {
  const call = new RegExp(`\\.(${[...writes, 'getPresignedUrl'].join('|')})\\s*[!?]?\\.?\\(`)
  const callers = files('src')
    .filter((f) => !f.startsWith('src/drivers/'))
    .filter((f) => call.test(readFileSync(join(root, f), 'utf8')))
  expect(callers.sort()).toEqual(['src/change/apply.ts', 'src/change/config.ts'])
})

it('imports cloud SDKs only in the drivers', () => {
  const sdk = /from '(@aws-sdk\/|ali-oss|cos-nodejs-sdk)/
  const users = files('src').filter((f) => sdk.test(readFileSync(join(root, f), 'utf8')))
  expect(users.filter((f) => !f.startsWith('src/drivers/'))).toEqual([])
})

it('uses the own API of BOS, which can write too, only in its driver', () => {
  const users = files('src').filter((f) =>
    /\bBosSettings\b/.test(readFileSync(join(root, f), 'utf8')),
  )
  expect(users.sort()).toEqual(['src/drivers/bos.ts', 'src/drivers/s3.ts'])
})

it('applies a change only from the places where a person decides', () => {
  const users = files('src')
    .filter((f) => /\bapplyChange\(/.test(readFileSync(join(root, f), 'utf8')))
    .map((f) => relative('src', f))
  expect(users.sort()).toEqual(['change/kernel.ts', 'index.ts', 'tools/index.ts', 'web/server.ts'])
})
