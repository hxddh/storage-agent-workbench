#!/usr/bin/env node
/**
 * `sagent` v52 — Pure Agent-First CLI, Interactive TUI, HTTP+SSE Runtime, and MCP Server.
 *
 * Primary Verbs:
 *   sagent                  Interactive Agent TUI (/learn, /fork, /cost, /plan, /doctor, Ctrl+C cancel)
 *   sagent "<question>"     Direct one-shot Agent investigation (alias: `sagent ask`)
 *   sagent serve            Local 127.0.0.1 HTTP+SSE Agent Runtime + Generative Canvas (0600 session file)
 *   sagent mcp              Policy-scoped read-only MCP server (stdio)
 *   sagent ci review <path> Shift-left Terraform / CloudFormation PR gate (SARIF/MD/JSON)
 *   sagent approve ...      Unified L2 Change Plan & L3 Batch Job out-of-band governance
 *   sagent init [--auto]    Day-0 local AWS/GCP/Azure/Ollama discovery (alias of `sagent config init`)
 *   sagent config / doctor
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  type AuthKind,
  buildGitOpsPrBundle,
  createLlmClient,
  discoverLocalEnvironment,
  type EnvironmentTier,
  formatIacReviewMarkdown,
  formatIacReviewSarif,
  type IacSeverity,
  type LlmModelConfig,
  type LlmProviderKind,
  type ProviderKind,
  reviewIacPath,
  StorageAgentCore,
  shouldFailOnSeverity,
  startRpcServer,
} from '@storage-agent/core'
import { startMcpStdio } from './mcp.js'

const defaultDataDir = () => process.env.SAGENT_DATA_DIR || join(homedir(), '.sagent')

function resolveModelFromEnv(): LlmModelConfig | null {
  const explicitProvider = process.env.SAGENT_PROVIDER?.trim() as LlmProviderKind | ''
  const provider = (explicitProvider ||
    (process.env.ANTHROPIC_API_KEY
      ? 'anthropic'
      : process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY
        ? 'gemini'
        : process.env.OPENAI_API_KEY
          ? 'openai'
          : '')) as LlmProviderKind | ''
  if (!provider) return null
  const providerKey =
    provider === 'anthropic'
      ? process.env.ANTHROPIC_API_KEY
      : provider === 'gemini'
        ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY
        : provider === 'openai'
          ? process.env.OPENAI_API_KEY
          : process.env.OPENAI_API_KEY
  const apiKey = process.env.SAGENT_API_KEY || providerKey || ''
  const modelId =
    process.env.SAGENT_MODEL ||
    (provider === 'anthropic'
      ? 'claude-sonnet-4-5'
      : provider === 'gemini'
        ? 'gemini-2.5-pro'
        : 'gpt-4.1')
  return { provider, modelId, apiKey, baseUrl: process.env.SAGENT_BASE_URL || undefined }
}

function parseCliArgs(argv: string[]): {
  positional: string[]
  flags: Record<string, string | boolean | undefined>
} {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      auto: { type: 'boolean' },
      'no-probe': { type: 'boolean' },
      host: { type: 'string' },
      port: { type: 'string' },
      token: { type: 'string' },
      'web-dir': { type: 'string' },
      format: { type: 'string' },
      'fail-on': { type: 'string' },
      session: { type: 'string' },
      approver: { type: 'string' },
      name: { type: 'string' },
      kind: { type: 'string' },
      region: { type: 'string' },
      endpoint: { type: 'string' },
      env: { type: 'string' },
      auth: { type: 'string' },
      profile: { type: 'string' },
      'access-key': { type: 'string' },
      'secret-key': { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      'api-key': { type: 'string' },
      'fast-model': { type: 'string' },
      'base-url': { type: 'string' },
      command: { type: 'string' },
      args: { type: 'string' },
      url: { type: 'string' },
    },
  })
  return {
    positional: positionals,
    flags: values as Record<string, string | boolean | undefined>,
  }
}

function printHelp(): void {
  console.log(`Storage Agent v52 (sagent) — Frontier Agent-Native Object Storage Specialist

Primary Verbs:
  sagent                                      Interactive Agent TUI (/learn, /fork, /cost, /plan, Ctrl+C cancel)
  sagent "<question>"                         One-shot Agent investigation (alias: \`sagent ask "<q>" [--json]\`)
  sagent serve [--host 127.0.0.1] [--port 7420]
                                              Start HTTP+SSE Agent Runtime & Generative Canvas
  sagent mcp                                  Start policy-scoped read-only MCP server (stdio)
  sagent ci review <path> [--format sarif|md] Shift-left Terraform / CloudFormation security gate
  sagent approve [list|plan|job|simulate|reject|rollback|iac] <id> [--approver <name>]
                                              Out-of-band human governance for L2 plans & L3 batch jobs
  sagent init [--auto] [--no-probe]           Day-0 local cloud & Ollama auto-discovery
  sagent config [init|account|llm|skills|mcp|vault] ...
                                              Manage clouds, LLM/failover, Living Skills, MCP & Vault
  sagent doctor                               Check runtime, DuckDB, Vault, Audit chain & clouds`)
}

const PRIMARY_VERBS = new Set([
  'help',
  'chat',
  'ask',
  'serve',
  'mcp',
  'ci',
  'approve',
  'init',
  'config',
  'doctor',
])

function toConnectableLocalUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    if (u.hostname === '0.0.0.0') u.hostname = '127.0.0.1'
    else if (u.hostname === '[::]' || u.hostname === '::') u.hostname = '[::1]'
    return u.toString().replace(/\/$/, '')
  } catch {
    return rawUrl
  }
}

function writeDesktopSessionFile(dataDir: string, baseUrl: string, token: string): () => void {
  mkdirSync(dataDir, { recursive: true })
  const sessionFile = join(dataDir, 'desktop-session.json')
  const tmpFile = `${sessionFile}.${process.pid}.tmp`
  writeFileSync(
    tmpFile,
    `${JSON.stringify({ baseUrl: toConnectableLocalUrl(baseUrl), token, pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  )
  try {
    chmodSync(tmpFile, 0o600)
  } catch {
    // chmod is best-effort on Windows
  }
  renameSync(tmpFile, sessionFile)
  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    try {
      const current = JSON.parse(readFileSync(sessionFile, 'utf8')) as { pid?: number }
      if (current.pid === process.pid) rmSync(sessionFile, { force: true })
    } catch {
      // already removed or replaced
    }
  }
}

async function main(): Promise<void> {
  const { positional, flags } = parseCliArgs(process.argv.slice(2))
  let cmd = positional[0]

  if (cmd === 'help' || flags.help) {
    printHelp()
    return
  }
  if (!cmd) {
    cmd = 'chat'
  } else if (!PRIMARY_VERBS.has(cmd)) {
    positional.unshift('ask')
    cmd = 'ask'
  }

  const dataDir = defaultDataDir()
  const core = new StorageAgentCore({ dataDir })
  try {
    if (cmd === 'mcp') {
      await startMcpStdio(core)
      return
    }

    if (cmd === 'serve') {
      const portRaw = flags.port ?? '7420'
      const port = Number(portRaw)
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid --port "${String(portRaw)}": expected integer 0–65535.`)
      }
      const host =
        typeof flags.host === 'string' && flags.host.trim() ? flags.host.trim() : undefined
      const explicitWeb = typeof flags['web-dir'] === 'string' ? flags['web-dir'] : undefined
      const defaultWeb = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')
      const webDistDir = explicitWeb ?? (existsSync(defaultWeb) ? defaultWeb : undefined)
      const envToken = process.env.SAGENT_RPC_TOKEN?.trim() || undefined
      const rpc = await startRpcServer(core, {
        host,
        port,
        token: typeof flags.token === 'string' ? flags.token : envToken,
        defaultModel: resolveModelFromEnv() ?? undefined,
        webDistDir,
      })
      const removeSessionFile = writeDesktopSessionFile(dataDir, rpc.url, rpc.token)
      const shutdown = async () => {
        removeSessionFile()
        await rpc.close().catch(() => {})
        core.close()
        process.exit(0)
      }
      process.once('SIGINT', () => void shutdown())
      process.once('SIGTERM', () => void shutdown())

      const canvasBase = toConnectableLocalUrl(rpc.url)
      console.log(`Storage Agent v52 listening on ${rpc.url}`)
      console.log(`Bearer token: ${rpc.token}`)
      if (webDistDir) console.log(`Agent Canvas: ${canvasBase}/#token=${rpc.token}`)
      await new Promise(() => {})
    }

    if (cmd === 'doctor') {
      await printDoctor(core, dataDir)
      return
    }

    if (cmd === 'ci') {
      const sub = positional[1]
      const targetPath = positional[2]
      if (sub !== 'review' || !targetPath) {
        throw new Error('Usage: sagent ci review <path> [--format sarif|md|json] [--fail-on high]')
      }
      const report = reviewIacPath(targetPath)
      const fmt = String(flags.format ?? 'md').toLowerCase()
      if (fmt === 'sarif') console.log(JSON.stringify(formatIacReviewSarif(report), null, 2))
      else if (fmt === 'json') console.log(JSON.stringify(report, null, 2))
      else console.log(formatIacReviewMarkdown(report))
      const failOn = (typeof flags['fail-on'] === 'string' ? flags['fail-on'] : 'high') as
        | IacSeverity
        | 'none'
      if (failOn !== 'none' && shouldFailOnSeverity(report, failOn)) process.exitCode = 1
      return
    }

    if (cmd === 'approve') {
      const action = positional[1] ?? 'list'
      const id = positional[2]
      if (action === 'list') {
        const pendingPlans = core.plans
          .list()
          .filter((p) => p.status === 'pending_approval' || p.status === 'awaiting_second_approval')
        const pendingJobs = core.jobs
          .list()
          .filter(
            (j) =>
              j.status === 'pending_approval' || j.status === 'dry_run' || j.status === 'running',
          )
        console.log(`Pending L2 Plans (${pendingPlans.length}):`)
        for (const p of pendingPlans)
          console.log(`  ${p.id}  ${p.title} (${p.steps.length} steps, ${p.status})`)
        console.log(`Pending L3 Jobs (${pendingJobs.length}):`)
        for (const j of pendingJobs)
          console.log(
            `  ${j.id}  [${j.kind}] ${j.title} (${j.manifest.objectCount} objs, ${j.status})`,
          )
        return
      }
      if (!id) throw new Error(`Usage: sagent approve ${action} <id> [--approver <name>]`)
      if (action === 'plan') {
        const approver =
          typeof flags.approver === 'string' && flags.approver.trim()
            ? flags.approver.trim()
            : 'operator'
        const res = await core.plans.approve(id, approver)
        console.log(`Plan ${res.status} (approver=${approver})`)
      } else if (action === 'job') {
        const j = await core.jobs.approveAndRun(id)
        console.log(`Job ${j.id} -> ${j.status} (ok=${j.succeeded}, failed=${j.failed})`)
      } else if (action === 'simulate')
        console.log(JSON.stringify(core.plans.simulateImpact(id), null, 2))
      else if (action === 'reject') console.log(`Plan ${core.plans.reject(id).id} rejected.`)
      else if (action === 'rollback') console.log(`Plan ${(await core.plans.rollback(id)).status}`)
      else if (action === 'iac') {
        const plan = core.plans.get(id)
        if (!plan) throw new Error(`Plan "${id}" not found.`)
        const b = buildGitOpsPrBundle(
          plan,
          flags.format === 'cloudformation' ? 'cloudformation' : 'terraform',
        )
        console.log(`Branch: ${b.branchName}\n${b.files[0]?.content ?? ''}`)
      } else throw new Error(`Unknown approve action "${action}".`)
      return
    }

    if (cmd === 'init') {
      await handleConfig(core, ['init'], flags)
      return
    }

    if (cmd === 'config') {
      await handleConfig(core, positional.slice(1), flags)
      return
    }

    if (cmd === 'ask') {
      const prompt = positional.slice(1).join(' ').trim()
      if (!prompt) throw new Error('Usage: sagent "<question>" [--json]')
      const resolved = core.llmSettings.resolveClients()
      const envCfg = resolveModelFromEnv()
      const llm = resolved?.primary ?? (envCfg ? createLlmClient(envCfg) : null)
      if (!llm)
        throw new Error(
          'No LLM configured. Run `sagent config llm set ...` or set ANTHROPIC_API_KEY.',
        )
      const sess = core.kernel.createSession(prompt.slice(0, 60))
      const res = await core.kernel.runTurn({
        sessionId: sess.id,
        prompt,
        llm,
        fastLlm: resolved?.fast,
        emit: flags.json
          ? undefined
          : (e) => {
              if (e.type === 'tool_end') console.error(`  ✓ ${e.tool}: ${e.summary}`)
            },
      })
      if (flags.json) console.log(JSON.stringify(res, null, 2))
      else console.log(res.answer)
      return
    }

    if (cmd === 'chat') {
      await runInteractiveChat(
        core,
        dataDir,
        typeof flags.session === 'string' ? flags.session : undefined,
      )
      return
    }
  } finally {
    core.close()
  }
}

async function printDoctor(core: StorageAgentCore, dataDir: string): Promise<void> {
  const duckOk = await core.duckdb.query({ sql: 'SELECT 1 AS ok', sessionId: 'doctor' }).then(
    () => ({ ok: true }),
    (e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  )
  const llm = core.llmSettings.getSummary()
  console.log(
    JSON.stringify(
      {
        ok: duckOk.ok,
        version: '52.0.0',
        nodeVersion: process.version,
        dataDir,
        vaultBackend: core.vault.keyBackend,
        duckdb: duckOk,
        auditChain: core.audit.verifyChain(),
        skillsLoaded: core.playbooks.list().length,
        accountsCount: core.accounts.list().length,
        llmConfigured: llm.configured ? `${llm.provider}/${llm.modelId}` : null,
      },
      null,
      2,
    ),
  )
}

async function handleConfig(
  core: StorageAgentCore,
  args: string[],
  flags: Record<string, string | boolean | undefined>,
): Promise<void> {
  const area = args[0] ?? 'init'
  const sub = args[1] ?? 'list'

  if (area === 'init') {
    const disc = await discoverLocalEnvironment({ probeNetwork: flags['no-probe'] !== true })
    console.log(JSON.stringify(disc, null, 2))
    if (flags.auto && disc.awsProfiles[0]) {
      const p = disc.awsProfiles[0]
      core.accounts.save({
        name: `aws-${p.name}`,
        kind: 'aws-s3',
        region: p.region || 'us-east-1',
        env: 'readonly',
        auth: 'profile',
        profile: p.name,
      })
      console.log(`Imported AWS profile "${p.name}" as read-only account.`)
    }
    return
  }

  if (area === 'account') {
    if (sub === 'list') {
      console.log(JSON.stringify(core.accounts.list(), null, 2))
      return
    }
    if (sub === 'add') {
      const defaultAuth: AuthKind = flags['access-key']
        ? 'keys'
        : flags.profile
          ? 'profile'
          : 'default_chain'
      const acct = core.accounts.save({
        name: String(flags.name ?? 'default'),
        kind: String(flags.kind ?? 'aws-s3') as ProviderKind,
        region: String(flags.region ?? 'us-east-1'),
        endpoint: typeof flags.endpoint === 'string' ? flags.endpoint : undefined,
        env: String(flags.env ?? 'readonly') as EnvironmentTier,
        auth: String(flags.auth ?? defaultAuth) as AuthKind,
        profile: typeof flags.profile === 'string' ? flags.profile : undefined,
        accessKeyId: typeof flags['access-key'] === 'string' ? flags['access-key'] : undefined,
        secretAccessKey: typeof flags['secret-key'] === 'string' ? flags['secret-key'] : undefined,
      })
      console.log(`Saved account ${acct.name} (${acct.id})`)
      return
    }
    if (sub === 'rm' || sub === 'remove') {
      core.accounts.remove(String(args[2] ?? ''))
      console.log(`Removed account ${String(args[2] ?? '')}`)
      return
    }
  }

  if (area === 'llm') {
    if (sub === 'set') {
      const saved = core.llmSettings.save({
        provider: String(flags.provider ?? 'anthropic') as LlmProviderKind,
        modelId: String(flags.model ?? 'claude-sonnet-4-5'),
        apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
        fastModelId: typeof flags['fast-model'] === 'string' ? flags['fast-model'] : undefined,
        baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
      })
      console.log(JSON.stringify(saved, null, 2))
      return
    }
    if (sub === 'clear') {
      core.llmSettings.clear()
      console.log('Cleared stored LLM settings.')
      return
    }
    console.log(JSON.stringify(core.llmSettings.getSummary(), null, 2))
    return
  }

  if (area === 'skills') {
    if (sub === 'rm' || sub === 'delete') {
      console.log(`Deleted: ${core.playbooks.deleteUserSkill(String(args[2] ?? ''))}`)
      return
    }
    console.log(JSON.stringify(core.playbooks.list(), null, 2))
    return
  }

  if (area === 'mcp') {
    if (sub === 'add') {
      const rawCmd = typeof flags.command === 'string' ? flags.command.trim() : undefined
      const rawArgs = typeof flags.args === 'string' ? flags.args.trim() : undefined
      let command = rawCmd
      let cmdArgs: string[] | undefined = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : undefined
      if (!cmdArgs && rawCmd && /\s/.test(rawCmd)) {
        const parts = rawCmd.split(/\s+/).filter(Boolean)
        command = parts[0]
        cmdArgs = parts.slice(1)
      }
      const s = core.mcpClient.addServer({
        name: String(flags.name ?? 'mcp'),
        transport: flags.url ? 'http' : 'stdio',
        command,
        ...(cmdArgs && cmdArgs.length > 0 ? { args: cmdArgs } : {}),
        url: typeof flags.url === 'string' ? flags.url : undefined,
      })
      console.log(JSON.stringify(s, null, 2))
      return
    }
    if (sub === 'rm') {
      console.log(`Removed: ${core.mcpClient.removeServer(String(args[2] ?? ''))}`)
      return
    }
    console.log(JSON.stringify(core.mcpClient.listServers(), null, 2))
    return
  }

  if (area === 'vault' && sub === 'rotate') {
    console.log(JSON.stringify(core.rotateVaultKey(), null, 2))
    return
  }

  throw new Error('Usage: sagent config [init|account|llm|skills|mcp|vault] ...')
}

async function runInteractiveChat(
  core: StorageAgentCore,
  dataDir: string,
  resumeId?: string,
): Promise<void> {
  const resolved = core.llmSettings.resolveClients()
  const envCfg = resolveModelFromEnv()
  const llm = resolved?.primary ?? (envCfg ? createLlmClient(envCfg) : null)
  const fastLlm = resolved?.fast
  const activeCfg = resolved?.config ?? envCfg
  if (!llm || !activeCfg) {
    console.error(
      'No LLM configured. Run `sagent config llm set --provider anthropic --model claude-sonnet-4-5 --api-key ...` or set ANTHROPIC_API_KEY.',
    )
    process.exitCode = 1
    return
  }

  let session =
    (resumeId
      ? core.kernel.listSessions(100).find((s) => s.id === resumeId || s.id.startsWith(resumeId))
      : undefined) ?? core.kernel.createSession('Interactive CLI')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let exitRequested = false
  const onSigint = () => {
    if (core.kernel.isTurnActive(session.id)) {
      core.kernel.cancelTurn(session.id, 'Interrupted by Ctrl+C')
      console.log('\n  [!] Cancelling active turn...')
    } else {
      exitRequested = true
      rl.close()
    }
  }
  process.on('SIGINT', onSigint)

  console.log(
    `Storage Agent v52 — ${activeCfg.provider}/${activeCfg.modelId} (session ${session.id.slice(0, 8)})`,
  )
  console.log(
    'Slash commands: /learn [name]  /fork [title]  /cost  /plan  /doctor  /init  /new  /exit\n',
  )

  try {
    let queuedPrompt: string | null = null
    while (!exitRequested) {
      let rawLine: string
      if (queuedPrompt !== null) {
        rawLine = queuedPrompt
        queuedPrompt = null
      } else {
        try {
          rawLine = await rl.question(`sagent[${session.id.slice(0, 6)}]> `)
        } catch {
          // stdin EOF or rl.close() on idle Ctrl+C
          break
        }
      }
      const line = rawLine.trim()
      if (!line) continue
      if (line === '/exit' || line === '/quit') break
      try {
        if (line === '/new') {
          session = core.kernel.createSession('Interactive CLI')
          console.log(`New session: ${session.id.slice(0, 8)}\n`)
          continue
        }
        if (line === '/doctor') {
          await printDoctor(core, dataDir)
          console.log('')
          continue
        }
        if (line === '/init') {
          await handleConfig(core, ['init'], { auto: true })
          console.log('')
          continue
        }
        if (line.startsWith('/fork')) {
          session = core.kernel.forkSession(session.id, {
            title: line.slice(5).trim() || undefined,
          })
          console.log(`Forked session: ${session.id.slice(0, 8)}\n`)
          continue
        }
        if (line === '/cost') {
          const s = core.kernel.getSession(session.id)
          if (s)
            console.log(
              `Tokens: ${s.inputTokens}+${s.outputTokens} (cached ${s.cacheReadTokens}) | ~$${s.estimatedCostUsd.toFixed(5)}\n`,
            )
          continue
        }
        if (line === '/plan') {
          for (const p of core.plans.list().slice(0, 10))
            console.log(`  ${p.id} [${p.status}] ${p.title}`)
          console.log('')
          continue
        }
        if (line === '/learn' || line.startsWith('/learn ')) {
          const skill = await core.kernel.distillSkillFromSession(session.id, {
            name: line.slice(6).trim() || undefined,
            llm: fastLlm ?? llm,
          })
          console.log(
            `${skill.evolved ? 'Evolved' : 'Distilled'} Living Skill "${skill.name}" -> ${skill.path}\n`,
          )
          continue
        }

        let proposedPlanId: string | null = null
        let proposedJobId: string | null = null
        let pendingAsk: { question: string; options: string[] } | null = null
        let streamedText = ''
        const res = await core.kernel.runTurn({
          sessionId: session.id,
          prompt: line,
          llm,
          fastLlm,
          emit: (e) => {
            if (e.type === 'tool_end') console.log(`  ✓ ${e.tool} [${e.status}] ${e.summary}`)
            else if (e.type === 'subagent_start') console.log(`  ⇢ [swarm:${e.role}] ${e.title}`)
            else if (e.type === 'subagent_end')
              console.log(`  ⇠ [swarm:${e.role}] ${e.status} (${e.ms}ms)`)
            else if (e.type === 'plan_progress') {
              const done = e.steps.filter((s) => s.status === 'done').length
              console.log(`  ≡ [plan] ${done}/${e.steps.length} steps complete`)
            } else if (e.type === 'cost_update') {
              console.log(
                `  $ [${e.modelId}] ~$${e.estimatedCostUsd.toFixed(5)} (cache ${e.cacheHitRatioPct}%)`,
              )
            } else if (e.type === 'ui_view')
              console.log(`  ◆ [view:${e.view.kind}] ${e.view.title}`)
            else if (e.type === 'ask') {
              pendingAsk = { question: e.question, options: e.options }
            } else if (e.type === 'text_delta') {
              if (!streamedText) process.stdout.write('\n')
              streamedText += e.delta
              process.stdout.write(e.delta)
            } else if (e.type === 'plan_proposed') {
              proposedPlanId = e.planId
              console.log(
                `\n  [L2 PLAN PROPOSED] ${e.title} (${e.stepCount} steps) — id: ${e.planId}`,
              )
            } else if (e.type === 'job_proposed') {
              proposedJobId = e.jobId
              console.log(
                `\n  [L3 JOB DRY-RUN] ${e.title} (${e.manifest.objectCount} objs) — id: ${e.jobId}`,
              )
            }
          },
        })
        if (streamedText) {
          process.stdout.write('\n\n')
          if (res.answer && !streamedText.includes(res.answer.trim())) {
            console.log(`${res.answer}\n`)
          }
        } else if (res.answer) {
          console.log(`\n${res.answer}\n`)
        }

        if (pendingAsk) {
          const askInfo = pendingAsk as { question: string; options: string[] }
          const opts = askInfo.options.length > 0 ? ` [${askInfo.options.join(' / ')}]` : ''
          const ans = (await rl.question(`? ${askInfo.question}${opts}: `)).trim()
          if (ans) queuedPrompt = ans
        }
        if (proposedPlanId) {
          const d = (await rl.question('Approve L2 Plan? (approve/reject/skip): '))
            .trim()
            .toLowerCase()
          if (d === 'approve') {
            const approved = await core.plans.approve(proposedPlanId)
            console.log(`Plan -> ${approved.status}\n`)
            if (approved.status === 'awaiting_second_approval') {
              const reviewer2 = (
                await rl.question('2nd distinct reviewer name to apply (or blank to skip): ')
              ).trim()
              if (reviewer2) {
                const finalPlan = await core.plans.approve(proposedPlanId, reviewer2)
                console.log(`Plan -> ${finalPlan.status}\n`)
              }
            }
          } else if (d === 'reject') {
            core.plans.reject(proposedPlanId)
            console.log('Rejected.\n')
          }
        }
        if (proposedJobId) {
          const d = (await rl.question('Approve L3 Batch Job? (approve/cancel/skip): '))
            .trim()
            .toLowerCase()
          if (d === 'approve') {
            const j = await core.jobs.approveAndRun(proposedJobId)
            console.log(`Job -> ${j.status} (ok=${j.succeeded}, failed=${j.failed})\n`)
          } else if (d === 'cancel') {
            core.jobs.cancel(proposedJobId)
            console.log('Cancelled.\n')
          }
        }
      } catch (err) {
        if (exitRequested) break
        console.error(`\n  [error] ${err instanceof Error ? err.message : String(err)}\n`)
      }
    }
  } finally {
    process.off('SIGINT', onSigint)
    rl.close()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
