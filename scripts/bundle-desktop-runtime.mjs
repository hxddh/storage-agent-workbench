#!/usr/bin/env node
/**
 * Self-Contained Zero-Dependency Desktop Runtime Bundler (Option 2.B).
 *
 * Packages a complete portable runtime (`runtime/`) directly inside macOS `.app`,
 * Linux `.tar.gz`, and Windows `.zip` NSH Desktop distributions:
 *   runtime/
 *     bin/node (or node.exe on Windows) — portable Node.js 22 runtime
 *     sagent/                           — standalone @storage-agent/cli + @storage-agent/core + prod node_modules (incl. DuckDB native addon)
 *     web/                              — built Web Workbench static assets
 *
 * Usage:
 *   node scripts/bundle-desktop-runtime.mjs --out <destination-runtime-dir>
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const outIdx = args.indexOf('--out')
if (outIdx < 0 || !args[outIdx + 1]) {
  console.error('Usage: node scripts/bundle-desktop-runtime.mjs --out <target-runtime-dir>')
  process.exit(1)
}

const runtimeDir = resolve(args[outIdx + 1])
const sagentDir = join(runtimeDir, 'sagent')
const webDir = join(runtimeDir, 'web')
const binDir = join(runtimeDir, 'bin')
const isWin = process.platform === 'win32'

console.log(`[bundle-desktop-runtime] Preparing self-contained runtime in: ${runtimeDir}`)
rmSync(runtimeDir, { recursive: true, force: true })
mkdirSync(binDir, { recursive: true })

// 1. Deploy standalone production @storage-agent/cli with hoisted (symlink-free) node_modules
//    so Linux tar, macOS codesign, and Windows Compress-Archive all handle the bundle cleanly.
const pnpmCmd = isWin ? 'pnpm.cmd' : 'pnpm'
execFileSync(
  pnpmCmd,
  [
    '--config.node-linker=hoisted',
    '--filter',
    '@storage-agent/cli',
    'deploy',
    '--prod',
    '--legacy',
    sagentDir,
  ],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: isWin,
  },
)

// Clean symlinks & dev-only files from deployed runtime so Windows zip & macOS codesign never trip
rmSync(join(sagentDir, 'node_modules', '.bin'), { recursive: true, force: true })
rmSync(join(sagentDir, 'pnpm-lock.yaml'), { force: true })
rmSync(join(sagentDir, 'src'), { recursive: true, force: true })
const deployedCoreDir = join(sagentDir, 'node_modules', '@storage-agent', 'core')
rmSync(join(deployedCoreDir, 'src'), { recursive: true, force: true })

// Ensure compiled dist/ and playbooks/ exist as real files in deployed runtime
const cliDistSrc = join(repoRoot, 'packages', 'cli', 'dist')
const cliDistDst = join(sagentDir, 'dist')
if (existsSync(cliDistSrc) && !existsSync(join(cliDistDst, 'index.js'))) {
  rmSync(cliDistDst, { recursive: true, force: true })
  cpSync(cliDistSrc, cliDistDst, { recursive: true })
}
const corePlaybooksSrc = join(repoRoot, 'packages', 'core', 'playbooks')
const corePlaybooksDst = join(deployedCoreDir, 'playbooks')
if (existsSync(corePlaybooksSrc) && existsSync(deployedCoreDir) && !existsSync(corePlaybooksDst)) {
  cpSync(corePlaybooksSrc, corePlaybooksDst, { recursive: true })
}
const coreDistSrc = join(repoRoot, 'packages', 'core', 'dist')
const coreDistDst = join(deployedCoreDir, 'dist')
if (
  existsSync(coreDistSrc) &&
  existsSync(deployedCoreDir) &&
  !existsSync(join(coreDistDst, 'index.js'))
) {
  rmSync(coreDistDst, { recursive: true, force: true })
  cpSync(coreDistSrc, coreDistDst, { recursive: true })
}

// 2. Copy built Web Workbench assets so bundled `sagent serve` can serve Web UI too
const webDistSrc = join(repoRoot, 'packages', 'web', 'dist')
if (existsSync(webDistSrc)) {
  cpSync(webDistSrc, webDir, { recursive: true, force: true })
}

// 3. Copy the platform-native Node.js 22 binary into runtime/bin/node (or runtime/node.exe)
const nodeExeName = isWin ? 'node.exe' : 'node'
const nodeTarget = isWin ? join(runtimeDir, nodeExeName) : join(binDir, nodeExeName)
copyFileSync(process.execPath, nodeTarget)
if (!isWin) {
  chmodSync(nodeTarget, 0o755)
}

console.log(`[bundle-desktop-runtime] Bundled Node binary: ${nodeTarget}`)
console.log(`[bundle-desktop-runtime] Bundled sagent entry: ${join(sagentDir, 'dist', 'index.js')}`)
console.log('[bundle-desktop-runtime] Done!')
