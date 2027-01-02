#!/usr/bin/env node
/**
 * Verifies version consistency across package.json, Tauri config, Cargo.toml, Cargo.lock,
 * and optional release tag (`GITHUB_REF_NAME` or `--tag vX.Y.Z`).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const tauri = JSON.parse(
  readFileSync(resolve(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'),
)
const cargoRaw = readFileSync(resolve(root, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8')
const cargoMatch = /^version\s*=\s*"([^"]+)"/m.exec(cargoRaw)
const lockRaw = readFileSync(resolve(root, 'apps/desktop/src-tauri/Cargo.lock'), 'utf8')
const lockMatch = /name = "storage-agent-desktop"\r?\nversion = "([^"]+)"/.exec(lockRaw)

const pkgVer = String(pkg.version || '').trim()
const tauriVer = String(tauri.version || '').trim()
const cargoVer = cargoMatch ? cargoMatch[1].trim() : ''
const lockVer = lockMatch ? lockMatch[1].trim() : ''

const errors = []
if (!/^\d+\.\d+\.\d+$/.test(pkgVer)) {
  errors.push(`package.json version "${pkgVer}" is not a clean release semver (X.Y.Z)`)
}
if (tauriVer !== pkgVer) {
  errors.push(`tauri.conf.json version (${tauriVer}) !== package.json (${pkgVer})`)
}
if (cargoVer !== pkgVer) {
  errors.push(`Cargo.toml version (${cargoVer}) !== package.json (${pkgVer})`)
}
if (lockVer !== pkgVer) {
  errors.push(`Cargo.lock version (${lockVer}) !== package.json (${pkgVer})`)
}

const tagArgIdx = process.argv.indexOf('--tag')
const isGitHubTagRef =
  process.env.GITHUB_REF_TYPE === 'tag' ||
  (process.env.GITHUB_REF ? process.env.GITHUB_REF.startsWith('refs/tags/') : false)
const rawTag =
  (tagArgIdx >= 0 ? process.argv[tagArgIdx + 1] : '') ||
  (isGitHubTagRef && process.env.GITHUB_REF_NAME?.startsWith('v') ? process.env.GITHUB_REF_NAME : '')
if (rawTag) {
  const expected = `v${pkgVer}`
  if (rawTag !== expected) {
    errors.push(`Git release tag (${rawTag}) !== expected (${expected})`)
  }
}

if (errors.length > 0) {
  console.error('Version sync check FAILED:')
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}

console.log(
  `Version sync OK: v${pkgVer} (package.json, tauri.conf.json, Cargo.toml, Cargo.lock${rawTag ? `, tag ${rawTag}` : ''})`,
)
