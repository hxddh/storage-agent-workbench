/**
 * Productized CLI lifecycle, onboarding & update utilities:
 *   - `sagent setup`           Interactive AI provider wizard WITH live connectivity verification
 *   - `sagent connect-storage` Interactive S3/R2/OSS/COS/MinIO wizard WITH live SigV4 test
 *   - `sagent doctor`          Human-readable AI, storage profile, cloud CLI & update report
 *   - `sagent update`          One-command self-update with SHA256 verify + mirror support
 *   - `sagent uninstall`       Cleanly removes standalone binary
 *   - `checkLatestVersionCached` Non-blocking 12h cached update check for TUI & doctor
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  discoverOllamaModels,
  hasConfiguredModel,
  type ProviderName,
  parseModelSpec,
  verifyModelConnection,
} from '../agent/model.js'
import { APP_VERSION } from '../generated/assets.js'
import {
  getConfigPath,
  getHomeDir,
  getSecretsPath,
  probeEnvironment,
  readUserConfig,
  type StorageProfile,
  updateUserConfig,
  upsertStorageProfile,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'
import { listSafeStorageProfiles, STORAGE_PRESETS, testStorageProfile } from '../storage/s3.js'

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
    const cleanup = () => {
      stdin.off('data', onData)
      stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
      process.stdout.write('\n')
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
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

export async function runSetupWizard(isFirstRun = false): Promise<boolean> {
  if (!process.stdin.isTTY) {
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
  console.log(
    c.dim(`Settings -> ${getConfigPath()} · Secrets -> ${getSecretsPath()} (chmod 600, isolated).`),
  )
  console.log('')
  console.log('Choose your AI provider:')
  console.log(`  ${c.cyan('1)')} Anthropic Claude   ${c.dim('(recommended — claude-sonnet-4-5)')}`)
  console.log(`  ${c.cyan('2)')} OpenAI             ${c.dim('(gpt-4.1)')}`)
  console.log(`  ${c.cyan('3)')} Google Gemini      ${c.dim('(gemini-2.5-pro)')}`)
  console.log(`  ${c.cyan('4)')} DeepSeek / OpenRouter / Custom OpenAI-compatible`)
  console.log(
    `  ${c.cyan('5)')} Local Ollama       ${c.dim('(free, offline — auto-discovers installed models)')}`,
  )
  console.log('')

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let choice = '1'
  let baseUrl = ''
  let modelId = ''
  let provider: ProviderName = 'anthropic'
  let needsKey = true

  try {
    choice = ((await rl.question('Select [1-5] (default 1): ')) || '1').trim()
    if (choice === '2') {
      provider = 'openai'
      modelId = 'gpt-4.1'
    } else if (choice === '3') {
      provider = 'gemini'
      modelId = 'gemini-2.5-pro'
    } else if (choice === '4') {
      provider = 'compatible'
      baseUrl = (
        await rl.question(
          'Base URL (e.g. https://api.deepseek.com/v1 or https://openrouter.ai/api/v1): ',
        )
      ).trim()
      modelId = (await rl.question('Model ID (e.g. deepseek-chat, qwen/qwen3-coder): ')).trim()
    } else if (choice === '5') {
      provider = 'compatible'
      needsKey = false
      const defaultOllama = `${(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`
      baseUrl =
        (await rl.question(`Ollama URL (default ${defaultOllama}): `)).trim() || defaultOllama
      process.stdout.write(c.dim('Detecting local Ollama models... '))
      const found = await discoverOllamaModels(baseUrl)
      if (found.length > 0) {
        console.log(c.green(`found ${found.length}: ${found.slice(0, 6).join(', ')}`))
        modelId = (await rl.question(`Model name (default ${found[0]}): `)).trim() || found[0]!
      } else {
        console.log(c.yellow('none detected (ensure "ollama serve" is running)'))
        modelId =
          (await rl.question('Model name (default qwen2.5-coder:14b): ')).trim() ||
          'qwen2.5-coder:14b'
      }
    } else {
      provider = 'anthropic'
      modelId = 'claude-sonnet-4-5'
    }

    if (choice === '1' || choice === '2' || choice === '3') {
      const customModel = (await rl.question(`Model (Enter for ${modelId}): `)).trim()
      if (customModel) modelId = customModel
    }
  } finally {
    rl.close()
  }

  let apiKey = ''
  const existing = readUserConfig().apiKeys?.[provider]
  if (needsKey) {
    const hint = existing ? ' (Enter to keep existing key)' : ''
    apiKey = await askMasked(`API key for ${provider}${hint}: `)
    if (!apiKey && existing) apiKey = existing
    if (!apiKey && provider !== 'compatible') {
      console.log(c.yellow('No API key entered. You can run "sagent setup" or /connect anytime.'))
      return false
    }
  }

  process.stdout.write(c.dim('Verifying connection... '))
  const check = await verifyModelConnection({ provider, apiKey, baseUrl: baseUrl || undefined })
  if (check.ok) {
    console.log(c.green(`✓ verified (${check.latencyMs}ms)`))
    if (!modelId && check.models.length > 0) modelId = check.models[0]!
  } else {
    console.log(c.yellow(`! ${check.error}`))
    if (check.hint) console.log(c.dim(`  Hint: ${check.hint}`))
    const rl2 = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const saveAnyway = (await rl2.question('Save configuration anyway? [y/N]: ')).trim()
      if (!/^y(es)?$/i.test(saveAnyway)) return false
    } finally {
      rl2.close()
    }
  }

  const spec = `${provider}/${modelId || 'claude-sonnet-4-5'}`
  updateUserConfig({
    provider,
    model: spec,
    ...(baseUrl ? { baseUrl } : { baseUrl: undefined }),
    ...(apiKey ? { apiKeys: { [provider]: apiKey } } : {}),
  })

  console.log(`${c.green('✓')} Saved ${c.bold(spec)} -> ${c.dim(getConfigPath())}`)
  console.log('')
  return true
}

export async function runStorageSetupWizard(): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error('Run "sagent connect-storage" in an interactive terminal or via "sagent web".')
    return false
  }
  console.log('')
  console.log(c.bold('Connect Object Storage (Zero-CLI Built-In SigV4 Connector)'))
  console.log(
    c.dim(`Secrets are isolated in ${getSecretsPath()} (chmod 600, blocked from Agent tools).`),
  )
  console.log('')
  STORAGE_PRESETS.forEach((p, idx) => {
    console.log(`  ${c.cyan(`${idx + 1})`)} ${p.label}  ${c.dim(p.endpointHint)}`)
  })
  console.log('')

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let preset = STORAGE_PRESETS[0]!
  let name = ''
  let endpoint = ''
  let region = ''
  let defaultBucket = ''
  let accessKeyId = ''
  try {
    const idxRaw = (
      (await rl.question(`Select [1-${STORAGE_PRESETS.length}] (default 1): `)) || '1'
    ).trim()
    const idx = Math.max(0, Math.min(STORAGE_PRESETS.length - 1, Number(idxRaw) - 1 || 0))
    preset = STORAGE_PRESETS[idx]!
    name = (await rl.question(`Profile name (default ${preset.id}): `)).trim() || preset.id
    if (preset.id !== 'aws') {
      endpoint = (await rl.question(`Endpoint URL (${preset.endpointHint}): `)).trim()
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
    forcePathStyle: preset.forcePathStyle,
    ...(defaultBucket ? { defaultBucket } : {}),
  }

  process.stdout.write(c.dim('Testing live SigV4 connection... '))
  const check = await testStorageProfile(profile)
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

  upsertStorageProfile(profile, true)
  console.log(`${c.green('✓')} Saved storage profile ${c.bold(profile.name)} (${profile.provider})`)
  console.log(c.dim(`  Try: sagent s3 ls --profile ${profile.name}`))
  console.log('')
  return true
}

export function isStandaloneBinary(): boolean {
  const exe = basename(process.execPath).toLowerCase()
  return exe === 'sagent' || exe === 'sagent.exe'
}

function isNewerVersion(candidate: string, current: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/, '')
      .split('-')[0]!
      .split('.')
      .map((n) => Number(n) || 0)
  const a = parse(candidate)
  const b = parse(current)
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  }
  return false
}

/** Non-blocking 12-hour cached release check — never delays startup. */
export async function checkLatestVersionCached(): Promise<string | null> {
  const cachePath = join(getHomeDir(), 'update-check.json')
  const now = Date.now()
  try {
    if (existsSync(cachePath)) {
      const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        checkedAt?: number
        latest?: string
      }
      if (cached.checkedAt && now - cached.checkedAt < 12 * 3600 * 1000) {
        return cached.latest && isNewerVersion(cached.latest, APP_VERSION) ? cached.latest : null
      }
    }
  } catch {
    // ignore corrupt cache
  }
  try {
    const resp = await fetch(`https://github.com/${REPO}/releases/latest`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2500),
    })
    const loc = resp.headers.get('location') || ''
    const m = /\/tag\/v([^\s/?#]+)$/.exec(loc)
    const latest = m?.[1] || APP_VERSION
    mkdirSync(getHomeDir(), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({ checkedAt: now, latest }), { mode: 0o600 })
    return isNewerVersion(latest, APP_VERSION) ? latest : null
  } catch {
    return null
  }
}

export async function runDoctor(cwd: string, modelSpec?: string, live = false): Promise<void> {
  const env = probeEnvironment(cwd)
  const parsed = parseModelSpec(modelSpec)
  const configured = hasConfiguredModel(modelSpec)
  const skills = listSkillSummaries(cwd)
  const safeProfiles = listSafeStorageProfiles()
  const userCfg = readUserConfig()

  const ok = (msg: string) => console.log(`  ${c.green('✓')} ${msg}`)
  const warn = (msg: string) => console.log(`  ${c.yellow('!')} ${msg}`)
  const dim = (msg: string) => console.log(`  ${c.dim('○')} ${c.dim(msg)}`)

  console.log('')
  console.log(c.bold(`Storage Agent Doctor  v${APP_VERSION}${live ? '  (live check)' : ''}`))
  console.log(
    c.dim(
      `  Binary : ${process.execPath} (${isStandaloneBinary() ? 'standalone native' : 'Node.js runtime'})`,
    ),
  )
  console.log(c.dim(`  Shell  : ${env.shell}   Home: ${getHomeDir()}`))
  console.log('')

  console.log(c.bold('AI Model'))
  if (configured && parsed) {
    if (live) {
      const apiKey =
        process.env.SAGENT_API_KEY ||
        (parsed.provider === 'anthropic'
          ? process.env.ANTHROPIC_API_KEY
          : parsed.provider === 'openai'
            ? process.env.OPENAI_API_KEY
            : parsed.provider === 'gemini'
              ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY
              : undefined) ||
        userCfg.apiKeys?.[parsed.provider]
      const baseUrl =
        process.env.SAGENT_BASE_URL || userCfg.baseUrls?.[parsed.provider] || userCfg.baseUrl
      const res = await verifyModelConnection({ provider: parsed.provider, apiKey, baseUrl })
      if (res.ok) {
        ok(
          `${parsed.provider}/${parsed.modelId} reachable (${res.latencyMs}ms · ${res.models.length} models)`,
        )
      } else {
        warn(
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

  console.log(c.bold('Built-In S3-Compatible Profiles (Zero-CLI)'))
  if (safeProfiles.length > 0) {
    for (const p of safeProfiles) {
      if (live) {
        const full =
          p.source === 'sagent-config'
            ? userCfg.storageProfiles?.find((x) => x.name === p.name)
            : undefined
        if (full) {
          const r = await testStorageProfile(full)
          if (r.ok) {
            const detail = r.buckets
              ? `${r.buckets.length} bucket(s)`
              : `bucket "${r.checkedBucket}"`
            ok(`${p.name} [${p.provider}/${p.region}] reachable (${r.latencyMs}ms · ${detail})`)
          } else {
            warn(`${p.name} [${p.provider}] failed: ${r.error}${r.hint ? ` (${r.hint})` : ''}`)
          }
          continue
        }
      }
      ok(
        `${p.name} [${p.provider}] region=${p.region}${p.endpoint ? ` endpoint=${p.endpoint}` : ''}${p.isDefault ? ' (default)' : ''}`,
      )
    }
  } else {
    dim(
      'None saved yet -> run "sagent storage" (or /storage in TUI/Web) to connect S3/R2/OSS/COS/MinIO',
    )
  }
  console.log('')

  console.log(c.bold('Ambient Cloud Credentials & CLIs'))
  if (env.awsProfiles.length || env.awsEnvActive) {
    ok(
      `AWS S3: ${env.awsProfiles.length ? `profiles [${env.awsProfiles.join(', ')}]` : 'env credentials active'}`,
    )
  } else {
    dim('AWS S3: no ambient ~/.aws credentials')
  }
  if (env.gcpAdc) {
    ok(`Google Cloud Storage: ADC active${env.gcpProject ? ` (project: ${env.gcpProject})` : ''}`)
  } else {
    dim('Google Cloud Storage: no ADC detected')
  }
  if (env.azureCli) ok('Azure Blob Storage: Azure CLI logged in')
  if (env.rcloneRemotes.length) ok(`rclone remotes: ${env.rcloneRemotes.join(', ')}`)
  if (env.minioAliases.length) ok(`MinIO mc aliases: ${env.minioAliases.join(', ')}`)
  if (env.tools.length) {
    ok(`CLIs on PATH: ${env.tools.join(', ')}`)
  } else {
    dim('No external cloud CLIs on PATH — built-in "sagent s3" & "sagent audit" work without them!')
  }
  console.log('')

  console.log(c.bold('Knowledge & Skills'))
  ok(`${skills.length} Object Storage skills loaded (${skills.map((s) => s.name).join(', ')})`)
  if (!live) {
    console.log('')
    console.log(
      c.dim('Tip: run "sagent doctor --live" to test live AI & S3/R2/OSS/COS connectivity.'),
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
  console.log(
    c.dim(
      'Exposes 9 deterministic Object Storage tools (audit, 9-layer 403, URL X-Ray, cost math, Lakehouse, S3 read).',
    ),
  )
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

export async function runSelfUpdate(): Promise<void> {
  if (!isStandaloneBinary()) {
    console.log(
      `sagent v${APP_VERSION} is running via Node.js (${process.execPath}).\nTo install or update the zero-dependency native binary, run:\n  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh | sh`,
    )
    return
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

  const workDir = mkdtempSync(join(tmpdir(), 'sagent-update-'))
  try {
    const archivePath = join(workDir, asset)
    writeFileSync(archivePath, archiveBuf)
    if (isZip) {
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${archivePath}' -DestinationPath '${workDir}' -Force`,
      ])
    } else {
      execFileSync('tar', ['-xzf', archivePath, '-C', workDir])
    }
    const binName = isZip ? 'sagent.exe' : 'sagent'
    const extracted = join(workDir, binName)
    if (!existsSync(extracted)) throw new Error(`Archive did not contain ${binName}`)

    const target = process.execPath
    const staged = join(dirname(target), `.${binName}.new.${process.pid}`)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(extracted, staged)
    if (!isZip) chmodSync(staged, 0o755)
    if (isZip) {
      const old = `${target}.old`
      try {
        unlinkSync(old)
      } catch {
        // ignore
      }
      renameSync(target, old)
    }
    renameSync(staged, target)
    console.log(`${c.green('✓')} Updated sagent: v${APP_VERSION} -> ${latestTag}`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

export function runUninstall(): void {
  if (!isStandaloneBinary()) {
    console.log(
      `sagent is running via Node.js (${process.execPath}). If installed via npm, run:\n  npm uninstall -g storage-agent`,
    )
    return
  }
  const target = process.execPath
  unlinkSync(target)
  console.log(`${c.green('✓')} Removed ${target}`)
  console.log(
    c.dim(`Your config & sessions remain at ${getHomeDir()} (delete manually if desired).`),
  )
}

export function openBrowserUrl(url: string): boolean {
  try {
    const cmd =
      process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
    child.unref()
    return true
  } catch {
    return false
  }
}
