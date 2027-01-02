/**
 * CLI setup and upkeep: `sagent setup`, `storage`, `doctor`, `mcp config`, `update`, `uninstall`.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  hasConfiguredModel,
  modelAccess,
  type ProviderName,
  parseModelSpec,
  resolveLanguageModel,
  verifyModelConnection,
  WORKBENCH_MODEL_PRESETS,
} from '../agent/model.js'
import { checkModel } from '../agent/model-check.js'
import { createDriverFromProfile, listConnections, PROVIDER_CATALOG } from '../drivers/registry.js'
import { checkConnection } from '../engine/checkup.js'
import { APP_VERSION } from '../generated/assets.js'
import { findLegacyHome } from '../state/db.js'
import {
  apiKeySlot,
  getHomeDir,
  readUserConfig,
  type StorageProfile,
  updateUserConfig,
  upsertStorageProfile,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'

const REPO = 'hxddh/storage-agent-workbench'

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
}

async function askMasked(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return (await rl.question(promptText)).trim()
    } finally {
      rl.close()
    }
  }
  return new Promise((resolve) => {
    process.stdout.write(promptText)
    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let buf = ''
    let inEscape = false
    const cleanup = () => {
      stdin.off('data', onData)
      stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
      process.stdout.write('\n')
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (inEscape) {
          if ((ch >= '@' && ch <= '~') || ch === '\u001b') inEscape = false
          continue
        }
        if (ch === '\u001b') {
          inEscape = true
          continue
        }
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup()
          resolve(buf.trim())
          return
        }
        if (ch === '\u0003') {
          cleanup()
          process.exit(130)
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buf.length > 0) {
            buf = buf.slice(0, -1)
            process.stdout.write('\b \b')
          }
          continue
        }
        if (ch >= ' ') {
          buf += ch
          process.stdout.write('•')
        }
      }
    }
    stdin.on('data', onData)
  })
}

const MODELS_SHOWN = 20

export async function runSetupWizard(isFirstRun = false): Promise<boolean> {
  if (!process.stdin.isTTY) {
    // Somebody who has a model only needs to know why nothing is asked here.
    if (hasConfiguredModel()) {
      console.error('Changing the AI model needs a terminal. One is already configured.')
      return false
    }
    console.error(
      'No AI model configured. Set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY or run "sagent setup" in a terminal.',
    )
    return false
  }

  console.log('')
  console.log(
    c.bold(
      isFirstRun
        ? `Welcome to Storage Agent (sagent v${APP_VERSION})`
        : `Storage Agent — Connect AI Model (v${APP_VERSION})`,
    ),
  )
  console.log(c.dim(`Settings and keys are stored on this computer in ${getHomeDir()}.`))
  console.log('')
  console.log('Choose your AI provider:')
  console.log(`  ${c.cyan('1)')} Anthropic Claude   ${c.dim('(recommended)')}`)
  console.log(`  ${c.cyan('2)')} OpenAI`)
  console.log(`  ${c.cyan('3)')} Google Gemini`)
  console.log(`  ${c.cyan('4)')} DeepSeek / OpenRouter / Custom OpenAI-compatible`)
  console.log(
    `  ${c.cyan('5)')} Local Ollama       ${c.dim('(free, offline — auto-discovers installed models)')}`,
  )
  console.log('')

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let choice = '1'
  let baseUrl = ''
  let provider: ProviderName = 'anthropic'
  let needsKey = true

  try {
    choice = ((await rl.question('Select [1-5] (default 1): ')) || '1').trim()
    if (choice === '2') provider = 'openai'
    else if (choice === '3') provider = 'gemini'
    else if (choice === '4') {
      provider = 'compatible'
      baseUrl = (
        await rl.question(
          'Base URL (e.g. https://api.deepseek.com/v1 or https://openrouter.ai/api/v1): ',
        )
      ).trim()
    } else if (choice === '5') {
      provider = 'compatible'
      needsKey = false
      const defaultOllama = `${(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`
      baseUrl =
        (await rl.question(`Ollama URL (default ${defaultOllama}): `)).trim() || defaultOllama
    }
  } finally {
    rl.close()
  }

  let apiKey = ''
  const slot = apiKeySlot(provider, modelAccess(provider, baseUrl).baseUrl)
  const existing = readUserConfig().apiKeys?.[slot]
  if (needsKey) {
    const hint = existing ? ' (Enter to keep existing key)' : ''
    apiKey = await askMasked(`API key for ${provider}${hint}: `)
    if (!apiKey && existing) apiKey = existing
    if (!apiKey && provider !== 'compatible') {
      console.log(c.yellow('No API key entered. You can run "sagent setup" anytime.'))
      return false
    }
  }

  process.stdout.write(c.dim('Verifying connection... '))
  const check = await verifyModelConnection({ provider, apiKey, baseUrl: baseUrl || undefined })
  if (check.ok) {
    console.log(c.green(`✓ verified (${check.latencyMs}ms)`))
  } else {
    console.log(c.yellow(`! ${check.error}`))
    if (check.hint) console.log(c.dim(`  Hint: ${check.hint}`))
  }

  // The list of the provider first. The built-in names are for when it cannot be read.
  const known = WORKBENCH_MODEL_PRESETS.find(
    (p) =>
      p.provider === provider &&
      (provider !== 'compatible' || (baseUrl && p.baseUrl && baseUrl.startsWith(p.baseUrl))),
  )
  const models = check.models.length > 0 ? check.models : (known?.models ?? [])
  const preselected = check.defaultModel ?? models[0]
  let modelId = ''
  const rl2 = createInterface({ input: process.stdin, output: process.stdout })
  try {
    if (!check.ok) {
      const saveAnyway = (await rl2.question('Save configuration anyway? [y/N]: ')).trim()
      if (!/^y(es)?$/i.test(saveAnyway)) return false
    }
    const shown = models.slice(0, MODELS_SHOWN)
    shown.forEach((m, i) => {
      console.log(`  ${c.cyan(`${i + 1})`)} ${m}`)
    })
    if (models.length > shown.length) {
      console.log(c.dim(`  and ${models.length - shown.length} more; type the name of one`))
    }
    const ask = preselected ? `Model, name or number (Enter for ${preselected}): ` : 'Model name: '
    const typed = (await rl2.question(ask)).trim()
    modelId = shown[Number(typed) - 1] || typed || preselected || ''
  } finally {
    rl2.close()
  }
  if (!modelId) {
    console.log(c.yellow('No model chosen. You can run "sagent setup" anytime.'))
    return false
  }

  const spec = `${provider}/${modelId}`
  updateUserConfig({
    provider,
    model: spec,
    // Empty: back to the standard address, which is the one that was just checked.
    baseUrl,
    ...(apiKey ? { apiKeys: { [slot]: apiKey } } : {}),
  })

  console.log(`${c.green('✓')} Saved ${c.bold(spec)} -> ${c.dim(getHomeDir())}`)
  console.log('')
  return true
}

export async function runStorageSetupWizard(): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error(
      'Run "sagent storage" in an interactive terminal or connect in the workbench: run "sagent".',
    )
    return false
  }
  console.log('')
  console.log(c.bold('Connect object storage'))
  console.log(c.dim(`Keys are stored on this computer in ${getHomeDir()}.`))
  console.log('')
  PROVIDER_CATALOG.forEach((p, idx) => {
    console.log(`  ${c.cyan(`${idx + 1})`)} ${p.label}`)
  })
  console.log('')

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let preset: (typeof PROVIDER_CATALOG)[number] = PROVIDER_CATALOG[0]
  let name = ''
  let endpoint = ''
  let region = ''
  let defaultBucket = ''
  let accessKeyId = ''
  try {
    const idxRaw = (
      (await rl.question(`Select [1-${PROVIDER_CATALOG.length}] (default 1): `)) || '1'
    ).trim()
    const idx = Math.max(0, Math.min(PROVIDER_CATALOG.length - 1, Number(idxRaw) - 1 || 0))
    preset = PROVIDER_CATALOG[idx]!
    name = (await rl.question(`Profile name (default ${preset.id}): `)).trim() || preset.id
    if (preset.id !== 'aws') {
      endpoint = (
        await rl.question(
          `Endpoint URL${preset.requiresEndpoint ? ` (e.g. ${preset.endpointPlaceholder})` : ' (Enter for the standard one)'}: `,
        )
      ).trim()
    } else {
      endpoint = (await rl.question('Custom Endpoint URL (Enter for standard AWS S3): ')).trim()
    }
    region =
      (await rl.question(`Region (default ${preset.defaultRegion}): `)).trim() ||
      preset.defaultRegion
    defaultBucket = (await rl.question('Default bucket (optional, Enter to skip): ')).trim()
    accessKeyId = (await rl.question('Access Key ID: ')).trim()
  } finally {
    rl.close()
  }

  if (preset.requiresEndpoint && !endpoint) {
    console.log(c.yellow('Cancelled: this storage needs an Endpoint URL.'))
    return false
  }
  if (!accessKeyId) {
    console.log(c.yellow('Cancelled: Access Key ID is required.'))
    return false
  }
  const secretAccessKey = await askMasked('Secret Access Key: ')
  if (!secretAccessKey) {
    console.log(c.yellow('Cancelled: Secret Access Key is required.'))
    return false
  }

  const profile: StorageProfile = {
    name,
    provider: preset.id,
    region,
    ...(endpoint ? { endpoint } : {}),
    accessKeyId,
    secretAccessKey,
    forcePathStyle: ['r2', 'minio', 's3-compatible'].includes(preset.id),
    ...(defaultBucket ? { defaultBucket } : {}),
  }

  process.stdout.write(c.dim('Testing the connection... '))
  const check = await createDriverFromProfile(profile).testConnection()
  if (check.ok) {
    const detail = check.buckets
      ? `${check.buckets.length} bucket(s) visible`
      : `bucket "${check.checkedBucket}" reachable`
    console.log(c.green(`✓ connected (${check.latencyMs}ms — ${detail})`))
  } else {
    console.log(c.yellow(`! ${check.error}`))
    if (check.hint) console.log(c.dim(`  Hint: ${check.hint}`))
    const rl2 = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const saveAnyway = (await rl2.question('Save profile anyway? [y/N]: ')).trim()
      if (!/^y(es)?$/i.test(saveAnyway)) return false
    } finally {
      rl2.close()
    }
  }

  upsertStorageProfile(profile)
  console.log(`${c.green('✓')} Saved storage profile ${c.bold(profile.name)} (${profile.provider})`)
  console.log(c.dim(`  Try: sagent s3 ls --connection ${JSON.stringify(profile.name)}`))
  if (readUserConfig().defaultStorageProfile !== profile.name) {
    console.log(c.dim(`  Make it the default: sagent s3 default ${JSON.stringify(profile.name)}`))
  }
  console.log('')
  return true
}

export function isStandaloneBinary(): boolean {
  const exe = basename(process.execPath).toLowerCase()
  return exe === 'sagent' || exe === 'sagent.exe'
}

export async function runDoctor(cwd: string, modelSpec?: string, live = false): Promise<void> {
  const parsed = parseModelSpec(modelSpec)
  const configured = hasConfiguredModel(modelSpec)
  const skills = listSkillSummaries(cwd)
  const safeProfiles = listConnections().filter((x) => !x.builtIn)
  const userCfg = readUserConfig()

  const ok = (msg: string) => console.log(`  ${c.green('✓')} ${msg}`)
  const warn = (msg: string) => console.log(`  ${c.yellow('!')} ${msg}`)
  const failed = (msg: string) => {
    warn(msg)
    process.exitCode = 1
  }
  const dim = (msg: string) => console.log(`  ${c.dim('○')} ${c.dim(msg)}`)

  console.log('')
  console.log(c.bold(`Storage Agent Doctor  v${APP_VERSION}${live ? '  (live check)' : ''}`))
  console.log(
    c.dim(
      `  Binary : ${process.execPath} (${isStandaloneBinary() ? 'standalone native' : 'Node.js runtime'})`,
    ),
  )
  console.log(c.dim(`  Home   : ${getHomeDir()}`))
  console.log('')

  console.log(c.bold('AI Model'))
  if (configured && parsed) {
    if (live) {
      const { apiKey, baseUrl } = modelAccess(parsed.provider)
      const res = await verifyModelConnection({ provider: parsed.provider, apiKey, baseUrl })
      if (res.ok) {
        ok(
          `${parsed.provider}/${parsed.modelId} reachable (${res.latencyMs}ms · ${res.models.length} models)`,
        )
        if (res.models.length > 0 && !res.models.includes(parsed.modelId)) {
          warn(
            `${parsed.modelId} is not in the list of this provider. Choose another one with "sagent setup", such as ${res.defaultModel}.`,
          )
        }
        console.log(c.dim('      Trying four small tasks on demo data…'))
        const tasks = await checkModel(resolveLanguageModel(modelSpec))
        for (const t of tasks) {
          const mark = t.ok ? c.green('✓') : c.red('✗')
          console.log(`      ${mark} ${t.what} ${c.dim(`(${t.seconds}s)`)}`)
          if (t.detail) console.log(`        ${t.detail}`)
        }
        const passed = tasks.filter((t) => t.ok).length
        if (passed < tasks.length) {
          failed(
            `This model passed ${passed} of ${tasks.length} tasks. Look closely at what it proposes, or choose another model.`,
          )
        }
      } else {
        failed(
          `${parsed.provider}/${parsed.modelId} check failed: ${res.error}${res.hint ? ` (${res.hint})` : ''}`,
        )
      }
    } else {
      ok(`${parsed.provider}/${parsed.modelId} configured`)
    }
  } else {
    warn('Not configured yet -> run "sagent setup" (or launch "sagent")')
  }
  console.log('')

  console.log(c.bold('Storage Connections'))
  if (safeProfiles.length > 0) {
    for (const p of safeProfiles) {
      if (live) {
        const full = userCfg.storageProfiles?.find((x) => x.name === p.name)
        if (full) {
          const checkup = await checkConnection(createDriverFromProfile(full))
          const broken = checkup.items.filter((i) => i.result === 'failed').length
          const line = `${p.name} [${checkup.provider}/${checkup.region}] ${checkup.endpoint}`
          if (broken > 0) failed(`${line}: ${broken} of ${checkup.items.length} checks failed`)
          else ok(line)
          for (const i of checkup.items) {
            const mark = { ok: c.green('✓'), failed: c.red('✗') }[i.result as string] ?? c.dim('○')
            console.log(
              `      ${mark} ${i.what}: ${i.result === 'ok' ? c.dim(i.detail) : i.detail}`,
            )
          }
          continue
        }
      }
      ok(
        `${p.name} [${p.provider}] region=${p.region}${p.endpoint ? ` endpoint=${p.endpoint}` : ''}${p.isDefault ? ' (default)' : ''}`,
      )
    }
  } else {
    const legacy = findLegacyHome()
    if (legacy) {
      warn(`Data from an older version is in ${legacy}. It is not read or changed; connect again.`)
    }
    dim('None saved yet -> run "sagent storage" to connect S3/R2/OSS/COS/MinIO')
  }
  console.log('')

  console.log(c.bold('Knowledge & Skills'))
  ok(`${skills.length} Object Storage skills loaded (${skills.map((s) => s.name).join(', ')})`)
  if (!live) {
    console.log('')
    console.log(
      c.dim(
        'Tip: run "sagent doctor --live" to try what each connection can read. The output has no keys, accounts, bucket or object names.',
      ),
    )
  }
  console.log('')
}

/** Print copy-paste MCP server setup snippets for Claude Code, Cursor, Codex, and Claude Desktop. */
export function printMcpConfig(): void {
  const cmd = isStandaloneBinary() ? process.execPath : 'sagent'
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        'storage-agent': {
          command: cmd,
          args: ['mcp'],
        },
      },
    },
    null,
    2,
  )
  console.log('')
  console.log(c.bold(`Storage Agent Domain MCP Setup  (v${APP_VERSION})`))
  console.log('')
  console.log(c.cyan('1. Claude Code (1-line CLI):'))
  console.log(`   claude mcp add storage-agent -- "${cmd}" mcp`)
  console.log('')
  console.log(c.cyan('2. Cursor / Windsurf / Codex / Claude Desktop (mcp.json):'))
  console.log(mcpJson)
  console.log('')
}

function getPlatformAsset(): { asset: string; isZip: boolean } {
  const p = process.platform
  const a = process.arch
  if (p === 'darwin' && a === 'arm64') return { asset: 'sagent-darwin-arm64.tar.gz', isZip: false }
  if (p === 'linux' && a === 'x64') return { asset: 'sagent-linux-x64.tar.gz', isZip: false }
  if (p === 'linux' && a === 'arm64') return { asset: 'sagent-linux-arm64.tar.gz', isZip: false }
  if (p === 'win32' && a === 'x64') return { asset: 'sagent-windows-x64.zip', isZip: true }
  throw new Error(`No prebuilt standalone binary for ${p}/${a}.`)
}

/**
 * Replaces `target` with `source`, but only after the new binary has run `--version` from the
 * target's own directory. Any failure leaves the old binary in place. Returns the version printed.
 */
export function replaceBinary(
  source: string,
  target: string,
  isWindows = process.platform === 'win32',
): string {
  const staged = join(dirname(target), `.sagent.new.${process.pid}${isWindows ? '.exe' : ''}`)
  try {
    copyFileSync(source, staged)
    if (!isWindows) chmodSync(staged, 0o755)
    let version = ''
    let reason = 'it printed no version'
    try {
      version = execFileSync(staged, ['--version'], { encoding: 'utf8', timeout: 60_000 }).trim()
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err)
    }
    if (!version) {
      throw new Error(
        `The new sagent does not run on this system: ${reason}. Nothing was replaced.`,
      )
    }
    if (!isWindows) {
      renameSync(staged, target)
      return version
    }
    // Windows cannot overwrite a running .exe but can rename it, so move the old one aside first.
    const old = `${target}.${process.pid}.${Date.now()}.old`
    rmSync(old, { force: true })
    renameSync(target, old)
    try {
      renameSync(staged, target)
    } catch (err) {
      renameSync(old, target)
      throw err
    }
    return version
  } finally {
    rmSync(staged, { force: true })
  }
}

export async function runSelfUpdate(): Promise<void> {
  if (!isStandaloneBinary()) {
    console.log(
      `sagent v${APP_VERSION} is running via Node.js (${process.execPath}).\nTo install or update the zero-dependency native binary, run:\n  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh | sh`,
    )
    return
  }

  const isNewerVersion = (candidate: string, current: string): boolean => {
    const a = candidate.replace(/^v/, '').split('-')[0]!.split('.').map(Number)
    const b = current.replace(/^v/, '').split('-')[0]!.split('.').map(Number)
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const av = a[i] ?? 0
      const bv = b[i] ?? 0
      if (av !== bv) return av > bv
    }
    return false
  }

  const mirror = (process.env.SAGENT_MIRROR || process.env.GITHUB_PROXY || '')
    .trim()
    .replace(/\/$/, '')
  const wrapUrl = (u: string) => (mirror ? `${mirror}/${u}` : u)

  console.log(`Checking latest release (current: v${APP_VERSION})...`)
  const latestResp = await fetch(wrapUrl(`https://github.com/${REPO}/releases/latest`), {
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  const loc = latestResp.headers.get('location') || ''
  const tagMatch = /\/tag\/(v[^\s/?#]+)$/.exec(loc)
  if (!tagMatch) {
    throw new Error(
      'Could not resolve latest release tag from GitHub. If behind a firewall, set SAGENT_MIRROR or HTTPS_PROXY.',
    )
  }
  const latestTag = tagMatch[1]!
  const latestVer = latestTag.replace(/^v/, '')
  if (!isNewerVersion(latestVer, APP_VERSION)) {
    console.log(
      `${c.green('✓')} Already up to date (v${APP_VERSION}, latest release: ${latestTag}).`,
    )
    return
  }

  const { asset, isZip } = getPlatformAsset()
  const baseUrl = `https://github.com/${REPO}/releases/download/${latestTag}`
  console.log(`Downloading ${asset} (${latestTag})...`)

  const [binResp, sumResp] = await Promise.all([
    fetch(wrapUrl(`${baseUrl}/${asset}`)),
    fetch(wrapUrl(`${baseUrl}/SHA256SUMS.txt`)),
  ])
  if (!binResp.ok) throw new Error(`Failed to download ${asset}: HTTP ${binResp.status}`)
  if (!sumResp.ok) throw new Error(`Failed to download SHA256SUMS.txt: HTTP ${sumResp.status}`)

  const archiveBuf = Buffer.from(await binResp.arrayBuffer())
  const sumsText = await sumResp.text()
  const expectedLine = sumsText
    .split('\n')
    .find((l) => l.trim().endsWith(` ${asset}`) || l.trim().endsWith(`*${asset}`))
  if (!expectedLine) {
    throw new Error(`Checksum for ${asset} not found in SHA256SUMS.txt`)
  }
  const expectedSha = expectedLine.trim().split(/\s+/)[0]!.toLowerCase()
  const actualSha = createHash('sha256').update(archiveBuf).digest('hex').toLowerCase()
  if (actualSha !== expectedSha) {
    throw new Error(`SHA256 mismatch for ${asset} (expected ${expectedSha}, got ${actualSha})`)
  }

  const psQuote = (p: string) => `'${p.replaceAll("'", "''")}'`
  const workDir = mkdtempSync(join(tmpdir(), 'sagent-update-'))
  try {
    const archivePath = join(workDir, asset)
    writeFileSync(archivePath, archiveBuf)
    if (isZip) {
      // .NET, because Expand-Archive does not load when we were started from PowerShell 7.
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory(${psQuote(archivePath)}, ${psQuote(workDir)})`,
      ])
    } else {
      execFileSync('tar', ['-xzf', archivePath, '-C', workDir])
    }
    const binName = isZip ? 'sagent.exe' : 'sagent'
    const extracted = join(workDir, binName)
    if (!existsSync(extracted)) throw new Error(`Archive did not contain ${binName}`)

    replaceBinary(extracted, process.execPath)
    console.log(`${c.green('✓')} Updated sagent: v${APP_VERSION} -> ${latestTag}`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

/** Removes the program. Windows cannot delete a running .exe, but it can rename it. */
export function removeBinary(target: string, isWindows = process.platform === 'win32'): void {
  if (!isWindows) {
    unlinkSync(target)
    return
  }
  const old = `${target}.${process.pid}.${Date.now()}.old`
  try {
    rmSync(old, { force: true })
  } catch {
    // Ignore locked stale leftovers
  }
  renameSync(target, old)
  // Delete it once we have exited without interpolating the path into cmd.exe.
  const child = spawn(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Sleep -Seconds 2; Remove-Item -LiteralPath $env:SAGENT_REMOVE_OLD -Force -ErrorAction SilentlyContinue',
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, SAGENT_REMOVE_OLD: old },
    },
  )
  child.on('error', () => {})
  child.unref()
}

export function runUninstall(): void {
  if (!isStandaloneBinary()) {
    console.log(
      `sagent is running via Node.js (${process.execPath}). If installed via npm, run:\n  npm uninstall -g storage-agent`,
    )
    return
  }
  const target = process.execPath
  removeBinary(target)
  console.log(`${c.green('✓')} Removed ${target}`)
  console.log(
    c.dim(`Your config & sessions remain at ${getHomeDir()} (delete manually if desired).`),
  )
}

export function openBrowserUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const safeUrl = parsed.toString()
    const cmd =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'rundll32'
          : 'xdg-open'
    const args =
      process.platform === 'win32' ? ['url.dll,FileProtocolHandler', safeUrl] : [safeUrl]
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true })
    // A machine without a browser is fine: the address has been printed. Unhandled, this would exit.
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}
