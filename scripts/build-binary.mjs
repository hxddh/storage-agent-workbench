#!/usr/bin/env bun
/**
 * Compiles `sagent` into a single, zero-dependency standalone native executable.
 *
 * Usage:
 *   bun scripts/build-binary.mjs [--target host|darwin-arm64|linux-x64|linux-arm64|windows-x64] [--outfile dist-bin/sagent]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// node:sqlite does not resolve in older Bun releases, and the failure only shows at run time.
const MIN_BUN = '1.4.5'
if (!Bun.semver.satisfies(Bun.version, `>=${MIN_BUN}`)) {
  console.error(`Bun >= ${MIN_BUN} is required to build sagent (found ${Bun.version}).`)
  process.exit(1)
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const getArg = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

const targetArg = getArg('--target') || 'host'
const TARGET_MAP = {
  host: undefined,
  'darwin-arm64': 'bun-darwin-arm64',
  'linux-x64': 'bun-linux-x64',
  'linux-arm64': 'bun-linux-arm64',
  'windows-x64': 'bun-windows-x64',
}
if (!(targetArg in TARGET_MAP)) {
  console.error(`Unknown --target "${targetArg}". Expected: ${Object.keys(TARGET_MAP).join(', ')}`)
  process.exit(1)
}

const isWin = targetArg === 'windows-x64' || (targetArg === 'host' && process.platform === 'win32')
const outfile = resolve(
  root,
  getArg('--outfile') || join('dist-bin', isWin ? 'sagent.exe' : 'sagent'),
)
mkdirSync(dirname(outfile), { recursive: true })

// 0. Ensure built web bundle exists (never silently ship placeholder HTML)
const webEntry = join(root, 'dist-web', 'index.html')
if (!existsSync(webEntry)) {
  console.error(`Missing ${webEntry}. Run "pnpm build:web" before building standalone binaries.`)
  process.exit(1)
}

// 1. Refresh embedded assets (version, ui.html, built-in skills)
execFileSync('node', [join(root, 'scripts', 'embed-assets.mjs')], { stdio: 'inherit', cwd: root })

// 2. Bundle, stubbing the optional proxy-agent peer of ali-oss that is not installed
const stageDir = join(root, '.tmp-bun-stage')
rmSync(stageDir, { recursive: true, force: true })
const built = await Bun.build({
  entrypoints: [join(root, 'src', 'index.ts')],
  outdir: stageDir,
  target: 'bun',
  minify: true,
  plugins: [
    {
      name: 'stub-optional-deps',
      setup(build) {
        build.onResolve({ filter: /^proxy-agent$/ }, (args) => ({
          path: args.path,
          namespace: 'stub',
        }))
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export default function Stub() { return {}; }',
          loader: 'js',
        }))
      },
    },
  ],
})

if (!built.success) {
  for (const log of built.logs) console.error(log)
  process.exit(1)
}

// 3. Compile standalone single-file native executable
const compileArgs = [
  'build',
  join(stageDir, 'index.js'),
  '--compile',
  // Otherwise the binary runs code from a bunfig.toml, and reads .env, in whatever folder it is used.
  '--no-compile-autoload-bunfig',
  '--no-compile-autoload-dotenv',
  '--outfile',
  outfile,
]
const bunTarget = TARGET_MAP[targetArg]
if (bunTarget) compileArgs.push(`--target=${bunTarget}`)

try {
  execFileSync('bun', compileArgs, { stdio: 'inherit', cwd: root })
} finally {
  rmSync(stageDir, { recursive: true, force: true })
}

console.log(`Built standalone binary: ${outfile}`)
