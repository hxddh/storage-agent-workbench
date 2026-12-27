#!/usr/bin/env node
/**
 * Verifies version consistency across package.json, Tauri config, Cargo.toml,
 * and optional release tag (`GITHUB_REF_NAME` or `--tag vX.Y.Z`).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname)

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const tauri = JSON.parse(
  readFileSync(resolve(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'),
)
const cargoRaw = readFileSync(resolve(root, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8')
const cargoMatch = /^version\s*=\s*"([^"]+)"/m.exec(cargoRaw)
const appTsxRaw = readFileSync(resolve(root, 'web/src/App.tsx'), 'utf8')
const appFallbackMatch = /version=\{state\.version \|\| '([^']+)'\}/.exec(appTsxRaw)

const pkgVer = String(pkg.version || '').trim()
const tauriVer = String(tauri.version || '').trim()
const cargoVer = cargoMatch ? cargoMatch[1].trim() : ''
const appFallbackVer = appFallbackMatch ? appFallbackMatch[1].trim() : ''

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
if (appFallbackVer && appFallbackVer !== pkgVer) {
  errors.push(`web/src/App.tsx fallback version (${appFallbackVer}) !== package.json (${pkgVer})`)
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
  `Version sync OK: v${pkgVer} (package.json, tauri.conf.json, Cargo.toml, App.tsx${rawTag ? `, tag ${rawTag}` : ''})`,
)
