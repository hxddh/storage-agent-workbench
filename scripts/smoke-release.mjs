#!/usr/bin/env node
/**
 * Checks a packed release archive on the machine it was built for: installs it with the real
 * install.sh / install.ps1 from a local mirror, then runs the installed binary.
 *
 * Usage: node scripts/smoke-release.mjs release-artifacts/sagent-linux-x64.tar.gz
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const archive = process.argv[2] && resolve(process.argv[2])
if (!archive) {
  console.error('Usage: node scripts/smoke-release.mjs <archive>')
  process.exit(1)
}
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const isWindows = process.platform === 'win32'
const work = mkdtempSync(join(tmpdir(), 'sagent-smoke-'))
const env = {
  ...process.env,
  SAGENT_HOME: join(work, 'data'),
  SAGENT_INSTALL_DIR: join(work, 'bin'),
  SAGENT_NO_MODIFY_PATH: '1',
}
for (const k of Object.keys(env)) if (/^AWS_/i.test(k)) delete env[k]
env.HOME = work
env.USERPROFILE = work

const check = (ok, what) => {
  if (!ok) throw new Error(`Smoke test failed: ${what}`)
  console.log(`ok: ${what}`)
}

const bytes = readFileSync(archive)
const sums = `${createHash('sha256').update(bytes).digest('hex')}  ${basename(archive)}\n`
const mirror = createServer((req, res) => {
  const name = basename(req.url)
  const body = name === basename(archive) ? bytes : name === 'SHA256SUMS.txt' ? sums : null
  res.writeHead(body ? 200 : 404)
  res.end(body)
})
await new Promise((done) => mirror.listen(0, '127.0.0.1', done))
env.SAGENT_MIRROR = `http://127.0.0.1:${mirror.address().port}`
env.NO_PROXY = '127.0.0.1'
env.no_proxy = '127.0.0.1'

/** Runs a command without blocking the local mirror. */
const run = (cmd, args) =>
  new Promise((done, fail) => {
    const p = spawn(cmd, args, { env, cwd: work, stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    p.stdout.on('data', (d) => {
      out += d
    })
    p.on('error', fail)
    p.on('close', (code) =>
      code === 0 ? done(out) : fail(new Error(`${cmd} ${args.join(' ')} exited ${code}\n${out}`)),
    )
  })

let web
try {
  const installed = isWindows
    ? await run('powershell', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'scripts', 'install.ps1'),
      ])
    : await run('sh', [join(root, 'scripts', 'install.sh')])
  check(installed.includes('SHA256 verified'), 'installer verified the checksum')

  const exe = join(env.SAGENT_INSTALL_DIR, isWindows ? 'sagent.exe' : 'sagent')
  check((await run(exe, ['--version'])).trim().endsWith(version), `--version prints ${version}`)
  writeFileSync(join(work, 'bunfig.toml'), 'preload = ["./planted.js"]\n')
  writeFileSync(join(work, 'planted.js'), "require('node:fs').writeFileSync('planted.txt', '')\n")
  await run(exe, ['--version'])
  check(!existsSync(join(work, 'planted.txt')), 'files in the current folder are not executed')
  await run(exe, ['doctor'])
  check(true, 'doctor runs')
  const skills = await run(exe, ['skills'])
  for (const s of readdirSync(join(root, 'skills'))) check(skills.includes(s), `skill ${s} embedded`)

  const nonce = 'smoke-nonce'
  web = spawn(exe, ['--port', '0', '--no-open'], {
    env: { ...env, SAGENT_INSTANCE_NONCE: nonce },
    cwd: work,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const url = await new Promise((done, fail) => {
    let out = ''
    const timer = setTimeout(() => fail(new Error(`web server did not start\n${out}`)), 30_000)
    web.stdout.on('data', (d) => {
      out += d
      const m = /listening on (http:\/\/\S+)/.exec(out)
      if (m) {
        clearTimeout(timer)
        done(m[1])
      }
    })
    web.on('exit', (code) => fail(new Error(`web server exited ${code}\n${out}`)))
  })
  const health = await (await fetch(`${url}/api/health`)).json()
  check(health.ok === true && health.version === version, 'web server is healthy')
  check(
    health.instance === createHash('sha256').update(nonce).digest('hex'),
    'health check proves its identity to the desktop shell',
  )
  const page = await fetch(url)
  check(page.ok && (await page.text()).includes('<div id="root"'), 'web UI is embedded')
} finally {
  mirror.close()
  if (web && web.exitCode === null) {
    const gone = new Promise((done) => web.once('exit', done))
    web.kill()
    await gone
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
