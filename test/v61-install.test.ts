import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { replaceBinary } from '../src/cli/manage.js'

const root = resolve(__dirname, '..')
const installer = join(root, 'scripts', 'install.sh')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const working = (v: string) => `#!/bin/sh\necho "sagent ${v}"\n`
const broken = '#!/bin/sh\nexit 127\n'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sagent-install-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function writeExec(path: string, body: string) {
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

/** Puts a stub curl that serves `dir/release` and logs its URLs, and a stub uname, first on PATH. */
function setup(newBinary: string, opts: { badSum?: boolean } = {}) {
  const bin = join(dir, 'path')
  const release = join(dir, 'release')
  const target = join(dir, 'install')
  for (const d of [bin, release, target]) mkdirSync(d)
  writeExec(join(bin, 'uname'), '#!/bin/sh\n[ "$1" = -s ] && echo Linux || echo x86_64\n')
  writeExec(
    join(bin, 'curl'),
    `#!/bin/sh
for a in "$@"; do case "$a" in http*) url="$a" ;; esac; last="$a"; done
echo "$url" >> "${dir}/curl.log"
case "$url" in */install.sh) cat "${installer}" ;; *) cp "${release}/\${url##*/}" "$last" ;; esac
`,
  )
  writeExec(join(release, 'sagent'), newBinary)
  const asset = join(release, 'sagent-linux-x64.tar.gz')
  execFileSync('tar', ['-czf', asset, '-C', release, 'sagent'])
  const sum = opts.badSum
    ? '0'.repeat(64)
    : createHash('sha256').update(readFileSync(asset)).digest('hex')
  writeFileSync(join(release, 'SHA256SUMS.txt'), `${sum}  sagent-linux-x64.tar.gz\n`)
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    SAGENT_INSTALL_DIR: target,
    SHELL: '/bin/sh',
  }
  return { env, target, exe: join(target, 'sagent') }
}

function install(env: Record<string, string>, command = `. "${installer}"`) {
  const res = spawnSync('sh', ['-c', command], { env, encoding: 'utf8' })
  return { code: res.status, out: `${res.stdout}${res.stderr}` }
}

describe.skipIf(process.platform === 'win32')('install.sh', () => {
  it('installs over an old version and says the checksum was verified', () => {
    const { env, target, exe } = setup(working('61.0.0'))
    writeExec(exe, working('60.0.0'))
    const { code, out } = install(env)
    expect(code, out).toBe(0)
    expect(out).toContain('Upgraded sagent 60.0.0 -> sagent 61.0.0')
    expect(out).toContain('SHA256 verified')
    expect(readFileSync(exe, 'utf8')).toBe(working('61.0.0'))
    expect(readdirSync(target)).toEqual(['sagent'])
  })

  it('keeps the old binary when the new one does not run', () => {
    const { env, target, exe } = setup(broken)
    writeExec(exe, working('60.0.0'))
    const { code, out } = install(env)
    expect(code).not.toBe(0)
    expect(out).toContain('Nothing was replaced')
    expect(out).not.toContain('✓')
    expect(readFileSync(exe, 'utf8')).toBe(working('60.0.0'))
    expect(readdirSync(target)).toEqual(['sagent'])
  })

  it('refuses a checksum mismatch', () => {
    const { env, exe } = setup(working('61.0.0'), { badSum: true })
    expect(install(env).code).not.toBe(0)
    expect(existsSync(exe)).toBe(false)
  })

  it('refuses without a checksum tool unless told otherwise, and never claims verification', () => {
    const { env, exe } = setup(working('61.0.0'))
    // The installer only uses `command -v` to look for a checksum tool.
    const withoutTool = `command() { return 1; }; . "${installer}"`
    const refused = install(env, withoutTool)
    expect(refused.code).not.toBe(0)
    expect(refused.out).toContain('SAGENT_ALLOW_UNVERIFIED=1')
    expect(existsSync(exe)).toBe(false)

    const allowed = install({ ...env, SAGENT_ALLOW_UNVERIFIED: '1' }, withoutTool)
    expect(allowed.code, allowed.out).toBe(0)
    expect(allowed.out).toContain('checksum NOT verified')
    expect(allowed.out).not.toContain('SHA256 verified')
  })

  it('downloads everything through the mirror with the command from the README', () => {
    const command = read('README.md')
      .split('\n')
      .find((l) => l.includes('SAGENT_MIRROR') && l.includes('install.sh'))!
    const { env, exe } = setup(working('61.0.0'))
    const { code, out } = install(env, command)
    expect(code, out).toBe(0)
    expect(existsSync(exe)).toBe(true)
    const urls = readFileSync(join(dir, 'curl.log'), 'utf8').trim().split('\n')
    expect(urls).toHaveLength(3)
    for (const u of urls) expect(u).toMatch(/^https:\/\/gh-proxy\.com\/https:\/\//)
    // The installer's own header and error tip must give the same command.
    expect(read('scripts/install.sh')).not.toMatch(/SAGENT_MIRROR=\S+ curl/)
  })
})

describe.skipIf(process.platform === 'win32')('sagent update', () => {
  it('replaces the binary only after the new one has run', () => {
    const source = join(dir, 'new')
    const target = join(dir, 'bin', 'sagent')
    mkdirSync(join(dir, 'bin'))
    writeExec(target, working('60.0.0'))

    writeExec(source, broken)
    expect(() => replaceBinary(source, target)).toThrow('Nothing was replaced')
    expect(readFileSync(target, 'utf8')).toBe(working('60.0.0'))
    expect(readdirSync(join(dir, 'bin'))).toEqual(['sagent'])

    writeExec(source, working('61.0.0'))
    expect(replaceBinary(source, target)).toBe('sagent 61.0.0')
    expect(readFileSync(target, 'utf8')).toBe(working('61.0.0'))
    expect(readdirSync(join(dir, 'bin'))).toEqual(['sagent'])
  })
})

describe('release configuration', () => {
  const release = read('.github/workflows/release.yml')
  const job = (name: string) =>
    release.split(/^ {2}(?=[a-z][\w-]*:$)/m).find((j) => j.startsWith(`${name}:`))!

  it('pins a Bun that has node:sqlite and one tauri CLI version', () => {
    const pins = `${release}${read('.github/workflows/ci.yml')}`.match(/bun-version: .*/g)!
    expect(pins.length).toBeGreaterThan(0)
    expect(new Set(pins)).toEqual(new Set(['bun-version: 1.4.5']))
    expect(JSON.parse(read('package.json')).engines.node).toBe('>=22.16.0')
    const cli = `${release}${read('README.md')}`.match(/@tauri-apps\/cli@\S+/g)!
    expect(new Set(cli)).toEqual(new Set(['@tauri-apps/cli@2.13.1']))
  })

  it('publishes nothing until every binary has been built and run', () => {
    for (const name of ['docker', 'github-release']) {
      const needs = /needs: \[(.*)\]/.exec(job(name))?.[1] ?? ''
      for (const dep of ['verify-and-build-linux-win', 'smoke', 'build-macos-arm64']) {
        expect(needs, `${name} needs ${dep}`).toContain(dep)
      }
    }
    for (const asset of ['linux-x64.tar.gz', 'linux-arm64.tar.gz', 'windows-x64.zip']) {
      expect(job('smoke')).toContain(`sagent-${asset}`)
    }
    expect(job('build-macos-arm64')).toContain('smoke-release.mjs')
    expect(release).not.toMatch(/make_latest: true|prerelease: false/)
  })
})
