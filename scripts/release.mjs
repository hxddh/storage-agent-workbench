#!/usr/bin/env node
/**
 * Standard automated release pipeline script (`pnpm release <x.y.z> [--push]`).
 *
 * 1. Validates semver (X.Y.Z) and syncs package.json, tauri.conf.json, Cargo.toml, App.tsx fallback.
 * 2. Runs the full automated gate: version-sync, lint, build, typecheck, unit/API tests, Playwright E2E.
 * 3. Only if EVERY gate passes: creates release commit + annotated git tag `vX.Y.Z` (and pushes with `--push`).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname)
const args = process.argv.slice(2)
const version = args.find((a) => !a.startsWith('-'))
const shouldPush = args.includes('--push')
const dryRun = args.includes('--dry-run')

if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('Usage: pnpm release <X.Y.Z> [--push] [--dry-run]')
  console.error('Example: pnpm release 58.0.0 --push')
  process.exit(1)
}

function run(cmd, cmdArgs) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`)
  const res = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit' })
  if (res.status !== 0) {
    console.error(`Release aborted: command failed (${cmd} ${cmdArgs.join(' ')})`)
    process.exit(res.status || 1)
  }
}

function updateJsonVersion(relPath, nextVer) {
  const full = resolve(root, relPath)
  const raw = readFileSync(full, 'utf8')
  const updated = raw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${nextVer}"`)
  if (updated !== raw) writeFileSync(full, updated)
}

function updateCargoVersion(relPath, nextVer) {
  const full = resolve(root, relPath)
  const raw = readFileSync(full, 'utf8')
  const updated = raw.replace(/^(version\s*=\s*)"[^"]+"/m, `$1"${nextVer}"`)
  if (updated !== raw) writeFileSync(full, updated)
}

function updateAppFallbackVersion(relPath, nextVer) {
  const full = resolve(root, relPath)
  const raw = readFileSync(full, 'utf8')
  const updated = raw.replace(/(version=\{state\.version \|\| ')[^']+(')/, `$1${nextVer}$2`)
  if (updated !== raw) writeFileSync(full, updated)
}

console.log(`Preparing Storage Agent release v${version}...`)
updateJsonVersion('package.json', version)
updateJsonVersion('apps/desktop/src-tauri/tauri.conf.json', version)
updateCargoVersion('apps/desktop/src-tauri/Cargo.toml', version)
updateAppFallbackVersion('web/src/App.tsx', version)

// Run full automated verification gates before any commit or tag is created
run('node', ['scripts/check-version-sync.mjs'])
run('pnpm', ['check'])
run('pnpm', ['test'])
run('pnpm', ['test:e2e'])

if (dryRun) {
  console.log(`\nDry-run passed! All automated checks & E2E tests succeeded for v${version}.`)
  process.exit(0)
}

const tagName = `v${version}`
const existingTag = execFileSync('git', ['tag', '-l', tagName], { cwd: root, encoding: 'utf8' }).trim()
if (existingTag === tagName) {
  console.error(`Tag ${tagName} already exists locally.`)
  process.exit(1)
}

run('git', ['add', '-A'])
const status = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()
if (status) {
  run('git', ['commit', '-m', `release: ${tagName}`])
}
run('git', ['tag', '-a', tagName, '-m', `Storage Agent ${tagName}`])

if (shouldPush) {
  run('git', ['push', 'origin', 'main', tagName])
  console.log(`\nRelease ${tagName} pushed! GitHub Actions will now build & publish all artifacts.`)
} else {
  console.log(`\nRelease ${tagName} verified and tagged locally. Run \`git push origin main ${tagName}\` to publish.`)
}
