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
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs'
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
//    into a space-free staging directory first so Windows `cmd.exe` (`shell: true`) never splits
//    paths containing spaces such as `Storage Agent\runtime\sagent`.
const stageDir = join(repoRoot, `.tmp-runtime-stage-${process.pid}`)
rmSync(stageDir, { recursive: true, force: true })
const pnpmCmd = isWin ? 'pnpm.cmd' : 'pnpm'
try {
  execFileSync(
    pnpmCmd,
    [
      '--config.node-linker=hoisted',
      '--filter',
      '@storage-agent/cli',
      'deploy',
      '--prod',
      '--legacy',
      stageDir,
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
      shell: isWin,
    },
  )

  // Clean symlinks & dev-only files from deployed runtime so Windows zip & macOS codesign never trip
  rmSync(join(stageDir, 'node_modules', '.bin'), { recursive: true, force: true })
  rmSync(join(stageDir, 'pnpm-lock.yaml'), { force: true })
  rmSync(join(stageDir, 'src'), { recursive: true, force: true })
  const stagedCoreDir = join(stageDir, 'node_modules', '@storage-agent', 'core')
  rmSync(join(stagedCoreDir, 'src'), { recursive: true, force: true })

  // Ensure compiled dist/ and playbooks/ exist as real files in deployed runtime
  const cliDistSrc = join(repoRoot, 'packages', 'cli', 'dist')
  const cliDistDst = join(stageDir, 'dist')
  if (existsSync(cliDistSrc) && !existsSync(join(cliDistDst, 'index.js'))) {
    rmSync(cliDistDst, { recursive: true, force: true })
    cpSync(cliDistSrc, cliDistDst, { recursive: true })
  }
  const corePlaybooksSrc = join(repoRoot, 'packages', 'core', 'playbooks')
  const corePlaybooksDst = join(stagedCoreDir, 'playbooks')
  if (existsSync(corePlaybooksSrc) && existsSync(stagedCoreDir) && !existsSync(corePlaybooksDst)) {
    cpSync(corePlaybooksSrc, corePlaybooksDst, { recursive: true })
  }
  const coreDistSrc = join(repoRoot, 'packages', 'core', 'dist')
  const coreDistDst = join(stagedCoreDir, 'dist')
  if (
    existsSync(coreDistSrc) &&
    existsSync(stagedCoreDir) &&
    !existsSync(join(coreDistDst, 'index.js'))
  ) {
    rmSync(coreDistDst, { recursive: true, force: true })
    cpSync(coreDistSrc, coreDistDst, { recursive: true })
  }

  // Move staged sagent into final destination (fallback to cpSync across filesystems)
  rmSync(sagentDir, { recursive: true, force: true })
  try {
    renameSync(stageDir, sagentDir)
  } catch {
    cpSync(stageDir, sagentDir, { recursive: true })
    rmSync(stageDir, { recursive: true, force: true })
  }
} catch (err) {
  rmSync(stageDir, { recursive: true, force: true })
  throw err
}

// 2. Copy built Web Canvas assets so bundled `sagent serve` always serves the Canvas UI
const webDistSrc = join(repoRoot, 'packages', 'web', 'dist')
if (!existsSync(join(webDistSrc, 'index.html'))) {
  throw new Error(
    `[bundle-desktop-runtime] Missing built Web Canvas at ${webDistSrc}. Run \`pnpm build\` first.`,
  )
}
cpSync(webDistSrc, webDir, { recursive: true, force: true })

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
