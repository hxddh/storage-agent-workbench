#!/usr/bin/env node
/**
 * `sagent` — Storage Agent v2 CLI, Interactive TUI, RPC Daemon, and MCP Server.
 *
 * Works seamlessly on developer laptops, SSH bastion hosts inside private VPCs,
 * Kubernetes pods, and CI/CD pipelines.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  type AgentEvent,
  type AlertChannelKind,
  type AlertSeverity,
  type AuthKind,
  analyzeAccessLogAttribution,
  buildGitOpsPrBundle,
  createLlmClient,
  diagnoseLiveAccess,
  diagnosePresignedUrl,
  type EnvironmentTier,
  type LlmModelConfig,
  type LlmProviderKind,
  type MemoryCategory,
  type ProviderKind,
  renderFleetPostureMarkdown,
  runFleetPostureAudit,
  runNetProbe,
  StorageAgentCore,
  startRpcServer,
  type WatchKind,
} from '@storage-agent/core'
import { startMcpStdio } from './mcp.js'

function defaultDataDir(): string {
  return process.env.SAGENT_DATA_DIR || join(homedir(), '.sagent')
}

function resolveModelFromEnv(): LlmModelConfig | null {
  const provider = (process.env.SAGENT_PROVIDER ||
    (process.env.ANTHROPIC_API_KEY
      ? 'anthropic'
      : process.env.GEMINI_API_KEY
        ? 'gemini'
        : process.env.OPENAI_API_KEY
          ? 'openai'
          : '')) as LlmProviderKind | ''
  if (!provider) return null
  const apiKey =
    process.env.SAGENT_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    ''
  const modelId =
    process.env.SAGENT_MODEL ||
    (provider === 'anthropic'
      ? 'claude-sonnet-4-5'
      : provider === 'gemini'
        ? 'gemini-2.5-pro'
        : 'gpt-4.1')
  return {
    provider,
    modelId,
    apiKey,
    baseUrl: process.env.SAGENT_BASE_URL || undefined,
  }
}

function parseFlags(args: string[]): {
  positional: string[]
  flags: Record<string, string | boolean>
} {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const next = args[i + 1]
        if (next && !next.startsWith('--')) {
          flags[a.slice(2)] = next
          i++
        } else {
          flags[a.slice(2)] = true
        }
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function printHelp(): void {
  console.log(`Storage Agent v2 (sagent) — Top-Tier Object Storage Agent

Usage:
  sagent chat [--session <id>]                Interactive terminal workbench (live traces + approvals)
  sagent ask "<question>" [--json]            Run one investigation turn (pipe/CI-friendly)
  sagent sql "<SELECT ...>" [--bucket B]      Run DuckDB SQL over S3 or live bucket listing
  sagent fleet audit [--md] [--accounts a,b]  Multi-account cross-cloud posture audit & report
  sagent diagnose presigned <url>             Decode & diagnose a SigV4 presigned URL
  sagent diagnose probe <url> [--method GET]  Run DNS-pinned unsigned HTTP/CORS/TLS probe
  sagent diagnose access-live --bucket B      Auto-collect 8-layer evidence & diagnose 403
  sagent account list|add|remove|probe        Manage encrypted/keyless storage accounts
  sagent llm show|set|test|clear              Configure Vault-sealed primary & fast LLM models
  sagent memory list|set|exempt|rm            Manage topology memory & compliance exemptions
  sagent watch list|add|run|remove|alerts|ack|channel  Zero-LLM drift watches, alerts & webhooks
  sagent plan list|show|approve|reject|rollback|gitops  Manage L2 plans & GitOps PR bundles
  sagent job list|show|approve|retry|cancel|dlq  Manage L3 data-plane batch jobs
  sagent audit [verify]                       Inspect or verify tamper-evident audit chain
  sagent doctor [--probe]                     Check runtime, DuckDB, Vault, Audit chain & accounts
  sagent serve [--port 7420]                  Start local 127.0.0.1 HTTP+SSE RPC daemon
  sagent mcp                                  Start policy-scoped read-only MCP server (stdio)

Env vars:
  SAGENT_DATA_DIR    Data directory (default ~/.sagent)
  SAGENT_USE_KEYCHAIN Set to 1 to store Vault master key in OS native Keychain
  SAGENT_PROVIDER    anthropic | openai | gemini | compatible
  SAGENT_MODEL       Model id
  SAGENT_API_KEY     API key (or ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY)
  SAGENT_BASE_URL    Optional custom endpoint (e.g. Ollama http://127.0.0.1:11434/v1)`)
}

async function main(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2))
  const cmd = positional[0]

  if (!cmd || cmd === 'help' || flags.help) {
    printHelp()
    return
  }

  const core = new StorageAgentCore({ dataDir: defaultDataDir() })

  try {
    if (cmd === 'mcp') {
      await startMcpStdio(core)
      return
    }

    if (cmd === 'serve') {
      const port = Number(flags.port ?? 7420)
      const { existsSync } = await import('node:fs')
      const { dirname, resolve } = await import('node:path')
      const { fileURLToPath } = await import('node:url')
      const defaultWebDir = resolve(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        'web',
        'dist',
      )
      const staticDir =
        typeof flags['web-dir'] === 'string'
          ? flags['web-dir']
          : existsSync(defaultWebDir)
            ? defaultWebDir
            : undefined
      const running = await startRpcServer(core, {
        host: typeof flags.host === 'string' ? flags.host : '127.0.0.1',
        port,
        token: typeof flags.token === 'string' ? flags.token : undefined,
        defaultModel: resolveModelFromEnv,
        staticDir,
        enableWatchLoop: !flags['no-watch'],
      })
      console.log(`Storage Agent RPC daemon listening on ${running.url}`)
      if (staticDir) {
        console.log(`Web Workbench: ${running.url}/#token=${running.token}`)
      } else {
        console.log(`Bearer token: ${running.token}`)
      }
      await new Promise(() => undefined)
    }

    if (cmd === 'account') {
      const sub = positional[1] ?? 'list'
      if (sub === 'list') {
        console.log(JSON.stringify(core.accounts.list(), null, 2))
        return
      }
      if (sub === 'add') {
        const auth: AuthKind =
          (flags.auth as AuthKind | undefined) ??
          (flags['role-arn']
            ? 'assume_role'
            : flags.profile
              ? 'profile'
              : flags['sas-token']
                ? 'azure_sas'
                : 'keys')
        const acct = core.accounts.save({
          name: String(flags.name ?? positional[2] ?? 'default'),
          kind: flags.kind as ProviderKind | undefined,
          endpoint: typeof flags.endpoint === 'string' ? flags.endpoint : '',
          region: typeof flags.region === 'string' ? flags.region : undefined,
          env: (flags.env as EnvironmentTier | undefined) ?? 'readonly',
          auth,
          profile: typeof flags.profile === 'string' ? flags.profile : undefined,
          roleArn: typeof flags['role-arn'] === 'string' ? flags['role-arn'] : undefined,
          externalId: typeof flags['external-id'] === 'string' ? flags['external-id'] : undefined,
          accessKeyId: typeof flags['access-key'] === 'string' ? flags['access-key'] : undefined,
          secretAccessKey:
            typeof flags['secret-key'] === 'string' ? flags['secret-key'] : undefined,
          sessionToken:
            typeof flags['session-token'] === 'string' ? flags['session-token'] : undefined,
          sasToken: typeof flags['sas-token'] === 'string' ? flags['sas-token'] : undefined,
          scope: {
            buckets:
              typeof flags.buckets === 'string' ? flags.buckets.split(',').filter(Boolean) : [],
          },
          allowControlPlaneChanges: Boolean(flags['allow-l2']),
          allowDataPlaneJobs: Boolean(flags['allow-l3']),
          requireDualApproval: Boolean(flags['dual-approval']),
        })
        console.log(JSON.stringify(acct, null, 2))
        return
      }
      if (sub === 'remove') {
        core.accounts.remove(String(positional[2] ?? ''))
        console.log('Removed account.')
        return
      }
      if (sub === 'probe') {
        const acct = core.accounts.resolve(positional[2])
        const caps = await core.broker.probeCapabilities(acct.id)
        console.log(JSON.stringify(caps, null, 2))
        return
      }
      throw new Error(`Unknown account subcommand "${sub}".`)
    }

    if (cmd === 'llm') {
      const sub = positional[1] ?? 'show'
      if (sub === 'show') {
        console.log(JSON.stringify(core.llmSettings.getSummary(), null, 2))
        return
      }
      if (sub === 'set') {
        const provider = (flags.provider as LlmProviderKind | undefined) ?? 'anthropic'
        const modelId = String(flags.model ?? positional[2] ?? '').trim()
        if (!modelId) throw new Error('Provide --model <model-id>')
        const saved = core.llmSettings.save({
          provider,
          modelId,
          apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
          baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
          fastModelId: typeof flags['fast-model'] === 'string' ? flags['fast-model'] : undefined,
        })
        console.log(JSON.stringify(saved, null, 2))
        return
      }
      if (sub === 'test') {
        console.log(JSON.stringify(await core.llmSettings.testConnection(), null, 2))
        return
      }
      if (sub === 'clear') {
        core.llmSettings.clear()
        console.log('Cleared Vault LLM settings.')
        return
      }
      throw new Error(`Unknown llm subcommand "${sub}". Use show, set, test, or clear.`)
    }

    if (cmd === 'memory') {
      const sub = positional[1] ?? 'list'
      if (sub === 'list') {
        console.log(JSON.stringify(core.memory.list(), null, 2))
        return
      }
      if (sub === 'set' || sub === 'exempt') {
        const category: MemoryCategory =
          sub === 'exempt'
            ? 'exemption'
            : ((flags.category as MemoryCategory | undefined) ?? 'note')
        const key = String(flags.key ?? positional[2] ?? '').trim()
        const value = String(
          flags.value ?? (sub === 'exempt' ? 'exempt' : (positional[3] ?? '')),
        ).trim()
        if (!key) throw new Error('Provide --key <key>')
        const item = core.memory.upsert({
          accountId: typeof flags.account === 'string' ? flags.account : undefined,
          bucket: typeof flags.bucket === 'string' ? flags.bucket : undefined,
          category,
          key,
          value,
          reason: typeof flags.reason === 'string' ? flags.reason : undefined,
        })
        console.log(JSON.stringify(item, null, 2))
        return
      }
      if (sub === 'rm' || sub === 'remove') {
        console.log(JSON.stringify({ deleted: core.memory.remove(String(positional[2] ?? '')) }))
        return
      }
      throw new Error(`Unknown memory subcommand "${sub}". Use list, set, exempt, or rm.`)
    }

    if (cmd === 'sql') {
      const sql = positional[1] ?? ''
      const accountId = typeof flags.account === 'string' ? flags.account : undefined
      const bucket = typeof flags.bucket === 'string' ? flags.bucket : undefined
      const res = bucket
        ? await core.duckdb.queryObjectsListing({
            objects: (
              await core.broker.listObjectsParallel({
                accountId,
                bucket,
                prefix: typeof flags.prefix === 'string' ? flags.prefix : undefined,
                sessionId: 'cli-sql',
              })
            ).objects,
            sql,
            sessionId: 'cli-sql',
          })
        : await core.duckdb.query({ sql, accountId, sessionId: 'cli-sql' })
      console.log(JSON.stringify(res, null, 2))
      return
    }

    if (cmd === 'diagnose') {
      const sub = positional[1]
      if (sub === 'presigned') {
        console.log(JSON.stringify(diagnosePresignedUrl(positional[2] ?? ''), null, 2))
        return
      }
      if (sub === 'probe') {
        const res = await runNetProbe({
          url: positional[2] ?? '',
          method: (flags.method as 'HEAD' | 'GET' | 'OPTIONS' | undefined) ?? 'HEAD',
        })
        console.log(JSON.stringify(res, null, 2))
        return
      }
      if (sub === 'logs') {
        const rep = await analyzeAccessLogAttribution({
          duckdb: core.duckdb,
          filePathOrGlob: positional[2] ?? '',
          accountId: typeof flags.account === 'string' ? flags.account : undefined,
          sessionId: 'cli-logs',
        })
        console.log(JSON.stringify(rep, null, 2))
        return
      }
      if (sub === 'access-live') {
        const bucket = String(flags.bucket ?? positional[2] ?? '').trim()
        if (!bucket) throw new Error('Provide --bucket <bucket-name>')
        const liveRes = await diagnoseLiveAccess(core.broker, {
          accountId: typeof flags.account === 'string' ? flags.account : undefined,
          bucket,
          key: typeof flags.key === 'string' ? flags.key : undefined,
          request: {
            principalArn: typeof flags.principal === 'string' ? flags.principal : '*',
            action: typeof flags.action === 'string' ? flags.action : 's3:GetObject',
          },
          sessionId: 'cli-access-live',
          actor: 'user',
        })
        console.log(JSON.stringify(liveRes, null, 2))
        return
      }
      throw new Error(
        `Unknown diagnose subcommand "${sub}". Use presigned, probe, logs, or access-live.`,
      )
    }

    if (cmd === 'plan') {
      const sub = positional[1] ?? 'list'
      const id = positional[2] ?? ''
      if (sub === 'list') console.log(JSON.stringify(core.plans.list(), null, 2))
      else if (sub === 'show') console.log(JSON.stringify(core.plans.get(id), null, 2))
      else if (sub === 'iac') {
        const fmt =
          flags.format === 'cloudformation' || flags.format === 'cfn'
            ? 'cloudformation'
            : 'terraform'
        const exp = await core.plans.exportIac(id, fmt)
        console.log(exp.content)
      } else if (sub === 'gitops') {
        const plan = core.plans.get(id)
        if (!plan) throw new Error(`Change plan "${id}" not found.`)
        const fmt =
          flags.format === 'cloudformation' || flags.format === 'cfn'
            ? 'cloudformation'
            : 'terraform'
        console.log(JSON.stringify(buildGitOpsPrBundle(plan, fmt), null, 2))
      } else if (sub === 'approve') {
        const approver = typeof flags.approver === 'string' ? flags.approver : undefined
        console.log(JSON.stringify(await core.plans.approve(id, approver), null, 2))
      } else if (sub === 'reject') console.log(JSON.stringify(core.plans.reject(id), null, 2))
      else if (sub === 'rollback')
        console.log(JSON.stringify(await core.plans.rollback(id), null, 2))
      else throw new Error(`Unknown plan subcommand "${sub}".`)
      return
    }

    if (cmd === 'job') {
      const sub = positional[1] ?? 'list'
      const id = positional[2] ?? ''
      if (sub === 'list') console.log(JSON.stringify(core.jobs.list(), null, 2))
      else if (sub === 'show') console.log(JSON.stringify(core.jobs.get(id), null, 2))
      else if (sub === 'approve')
        console.log(JSON.stringify(await core.jobs.approveAndRun(id), null, 2))
      else if (sub === 'retry') {
        core.jobs.resetFailedForRetry(id)
        console.log(JSON.stringify(await core.jobs.approveAndRun(id), null, 2))
      } else if (sub === 'cancel') console.log(JSON.stringify(core.jobs.cancel(id), null, 2))
      else if (sub === 'dlq') console.log(JSON.stringify(core.jobs.deadLetters(id), null, 2))
      else throw new Error(`Unknown job subcommand "${sub}".`)
      return
    }

    if (cmd === 'watch') {
      const sub = positional[1] ?? 'list'
      if (sub === 'list') {
        console.log(JSON.stringify(core.watches.list(), null, 2))
        return
      }
      if (sub === 'add') {
        const name = String(flags.name ?? positional[2] ?? '').trim()
        const kind = (flags.kind as WatchKind | undefined) ?? 'public_exposure'
        if (!name) throw new Error('Provide --name <watch-name>')
        const options: Record<string, unknown> = {}
        if (typeof flags.days === 'string') options.olderThanDays = Number(flags.days)
        if (typeof flags['max-markers'] === 'string') {
          options.maxDeleteMarkers = Number(flags['max-markers'])
        }
        const watch = core.watches.create({
          name,
          kind,
          accountId: typeof flags.account === 'string' ? flags.account : undefined,
          intervalMinutes: typeof flags.interval === 'string' ? Number(flags.interval) : 60,
          buckets:
            typeof flags.buckets === 'string' ? flags.buckets.split(',').filter(Boolean) : [],
          options,
        })
        console.log(JSON.stringify(watch, null, 2))
        return
      }
      if (sub === 'run') {
        if (flags.due) {
          console.log(JSON.stringify(await core.watches.runDue(), null, 2))
        } else {
          const target = positional[2] ?? ''
          if (!target) throw new Error('Provide watch id/name or --due')
          console.log(JSON.stringify(await core.watches.runOnce(target), null, 2))
        }
        return
      }
      if (sub === 'remove') {
        core.watches.remove(String(positional[2] ?? ''))
        console.log('Removed watch.')
        return
      }
      if (sub === 'alerts') {
        console.log(JSON.stringify(core.watches.listAlerts(Boolean(flags.unread)), null, 2))
        return
      }
      if (sub === 'ack') {
        if (flags.all) {
          core.watches.acknowledgeAll()
        } else {
          core.watches.acknowledgeAlert(String(positional[2] ?? ''))
        }
        console.log('Acknowledged.')
        return
      }
      if (sub === 'channel') {
        const chSub = positional[2] ?? 'list'
        if (chSub === 'list') {
          console.log(JSON.stringify(core.watches.listChannels(), null, 2))
          return
        }
        if (chSub === 'add') {
          const name = String(flags.name ?? positional[3] ?? '').trim()
          const url = String(flags.url ?? '').trim()
          if (!name || !url) throw new Error('Provide --name <name> --url <webhook-url>')
          const ch = core.watches.addChannel({
            name,
            kind: (flags.kind as AlertChannelKind | undefined) ?? 'webhook',
            url,
            minSeverity: (flags['min-severity'] as AlertSeverity | undefined) ?? 'medium',
            signingSecret: typeof flags.secret === 'string' ? flags.secret : undefined,
            allowLoopback: Boolean(flags['allow-loopback']),
          })
          console.log(JSON.stringify(ch, null, 2))
          return
        }
        if (chSub === 'test') {
          console.log(
            JSON.stringify(await core.watches.testChannel(String(positional[3] ?? '')), null, 2),
          )
          return
        }
        if (chSub === 'remove') {
          core.watches.removeChannel(String(positional[3] ?? ''))
          console.log('Removed alert channel.')
          return
        }
        throw new Error(`Unknown watch channel subcommand "${chSub}".`)
      }
      throw new Error(`Unknown watch subcommand "${sub}".`)
    }

    if (cmd === 'fleet') {
      const sub = positional[1] ?? 'audit'
      if (sub !== 'audit') throw new Error(`Unknown fleet subcommand "${sub}". Use \`audit\`.`)
      const report = await runFleetPostureAudit({
        broker: core.broker,
        nativeAdmin: core.nativeAdmin,
        accountIds:
          typeof flags.accounts === 'string'
            ? flags.accounts.split(',').filter(Boolean)
            : undefined,
        staleMultipartDays: typeof flags.days === 'string' ? Number(flags.days) : undefined,
        sessionId: 'cli-fleet',
      })
      if (flags.md || flags.markdown) {
        console.log(renderFleetPostureMarkdown(report))
      } else {
        console.log(JSON.stringify(report, null, 2))
      }
      return
    }

    if (cmd === 'audit') {
      if (positional[1] === 'verify') {
        console.log(JSON.stringify(core.audit.verifyChain(), null, 2))
      } else {
        console.log(JSON.stringify(core.audit.list(50), null, 2))
      }
      return
    }

    if (cmd === 'doctor') {
      const { existsSync, statSync } = await import('node:fs')
      const dataDir = defaultDataDir()
      const keyFile = join(dataDir, 'vault.key')
      let vaultPerm = 'not-created-yet'
      if (existsSync(keyFile)) {
        const mode = statSync(keyFile).mode & 0o777
        vaultPerm = `0${mode.toString(8)}${mode === 0o600 ? ' (ok)' : ' (WARN: expected 0600)'}`
      }
      let duckdbOk = false
      let duckdbError: string | undefined
      try {
        const r = await core.duckdb.query({ sql: 'SELECT 1 AS ok', sessionId: 'doctor' })
        duckdbOk = Number(r.rows[0]?.ok) === 1
      } catch (err) {
        duckdbError = err instanceof Error ? err.message : String(err)
      }
      const auditChain = core.audit.verifyChain()
      const llmSummary = core.llmSettings.getSummary()
      const accounts = core.accounts.list()
      const probes: Array<{ name: string; ok: boolean; detail?: string }> = []
      if (flags.probe) {
        for (const a of accounts) {
          try {
            const caps = await core.broker.probeCapabilities(a.id)
            const enabledCount = Object.values(caps).filter((v) => v === true).length
            probes.push({ name: a.name, ok: true, detail: `${a.kind} (${enabledCount} caps)` })
          } catch (err) {
            probes.push({
              name: a.name,
              ok: false,
              detail: err instanceof Error ? err.message : String(err),
            })
          }
        }
      }
      const report = {
        ok: duckdbOk && auditChain.valid,
        nodeVersion: process.version,
        dataDir,
        vaultBackend: core.vault.keyBackend,
        vaultKeyPermissions: vaultPerm,
        duckdb: duckdbOk ? { ok: true } : { ok: false, error: duckdbError },
        auditChain,
        playbooksLoaded: core.playbooks.list().length,
        llmConfigured: llmSummary.configured
          ? `${llmSummary.provider}/${llmSummary.modelId} (${llmSummary.source})`
          : null,
        accountsCount: accounts.length,
        memoryItemsCount: core.memory.list().length,
        watchesCount: core.watches.list().length,
        unreadAlerts: core.watches.listAlerts(true).length,
        ...(flags.probe ? { accountProbes: probes } : {}),
      }
      console.log(JSON.stringify(report, null, 2))
      if (!report.ok) process.exitCode = 1
      return
    }

    if (cmd === 'ask') {
      const prompt = positional.slice(1).join(' ').trim()
      if (!prompt) throw new Error('Provide a question: sagent ask "Which buckets are public?"')
      const resolved = core.llmSettings.resolveClients()
      const envCfg = resolveModelFromEnv()
      const primaryLlm = resolved?.primary ?? (envCfg ? createLlmClient(envCfg) : null)
      if (!primaryLlm) {
        throw new Error(
          'No model configured. Run `sagent llm set --provider anthropic --model claude-sonnet-4-5 --api-key ...` or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY.',
        )
      }
      const session = core.kernel.createSession(prompt.slice(0, 60))
      const events: AgentEvent[] = []
      let streamedAny = false
      const res = await core.kernel.runTurn({
        sessionId: session.id,
        prompt,
        llm: primaryLlm,
        fastLlm: resolved?.fast,
        emit: (e) => {
          events.push(e)
          if (!flags.json && e.type === 'tool_end') {
            console.error(`  [${e.status}] ${e.tool}: ${e.summary} (${e.ms}ms)`)
          } else if (!flags.json && e.type === 'text_delta') {
            streamedAny = true
            process.stdout.write(e.delta)
          }
        },
      })
      if (flags.json) {
        console.log(JSON.stringify({ ...res, events }, null, 2))
      } else if (streamedAny) {
        process.stdout.write('\n')
      } else {
        console.log(res.answer)
      }
      return
    }

    if (cmd === 'chat') {
      await runInteractiveChat(core, typeof flags.session === 'string' ? flags.session : undefined)
      return
    }

    throw new Error(`Unknown command "${cmd}". Run \`sagent help\`.`)
  } finally {
    if (cmd !== 'mcp' && cmd !== 'serve') {
      core.close()
    }
  }
}

async function runInteractiveChat(core: StorageAgentCore, resumeId?: string): Promise<void> {
  const resolved = core.llmSettings.resolveClients()
  const envCfg = resolveModelFromEnv()
  const llm = resolved?.primary ?? (envCfg ? createLlmClient(envCfg) : null)
  const activeCfg = resolved?.config ?? envCfg
  if (!llm || !activeCfg) {
    console.error(
      'Run `sagent llm set --provider anthropic --model claude-sonnet-4-5 --api-key ...` or set API key env vars before running `sagent chat`.',
    )
    process.exitCode = 1
    return
  }
  let session =
    (resumeId
      ? core.kernel.listSessions(100).find((s) => s.id === resumeId || s.id.startsWith(resumeId))
      : undefined) ?? core.kernel.createSession('Interactive CLI')
  const rl = createInterface({ input: process.stdin, output: process.stdout })

  console.log(`Storage Agent v47 — model ${activeCfg.provider}/${activeCfg.modelId}`)
  console.log(`Session: ${session.id.slice(0, 8)} (${session.title})`)
  console.log(
    `Accounts: ${
      core.accounts
        .list()
        .map((a) => `${a.name}(${a.env})`)
        .join(', ') || '(none)'
    }`,
  )
  console.log('Commands: /sessions, /resume <id>, /new [title], /fleet, /alerts, /exit\n')

  try {
    while (true) {
      const line = (await rl.question(`sagent[${session.id.slice(0, 6)}]> `)).trim()
      if (!line) continue
      if (line === '/exit' || line === '/quit') break
      if (line === '/sessions') {
        for (const s of core.kernel.listSessions(20)) {
          const mark = s.id === session.id ? '*' : ' '
          console.log(
            `${mark} ${s.id.slice(0, 8)}  ${s.title}  (${s.inputTokens + s.outputTokens} tok, ${s.updatedAt.slice(0, 19)})`,
          )
        }
        continue
      }
      if (line.startsWith('/resume ')) {
        const prefix = line.slice('/resume '.length).trim()
        const match = core.kernel
          .listSessions(100)
          .find((s) => s.id === prefix || s.id.startsWith(prefix))
        if (!match) {
          console.log(`Session matching "${prefix}" not found.`)
        } else {
          session = match
          const msgs = core.kernel.getMessages(session.id)
          console.log(`Resumed session ${session.id.slice(0, 8)} (${msgs.length} messages).`)
        }
        continue
      }
      if (line === '/new' || line.startsWith('/new ')) {
        const title = line.slice('/new'.length).trim() || 'Interactive CLI'
        session = core.kernel.createSession(title)
        console.log(`Started new session ${session.id.slice(0, 8)} (${session.title}).`)
        continue
      }
      if (line === '/fleet') {
        const rep = await runFleetPostureAudit({
          broker: core.broker,
          nativeAdmin: core.nativeAdmin,
          sessionId: session.id,
          actor: 'user',
        })
        console.log(renderFleetPostureMarkdown(rep))
        continue
      }
      if (line === '/alerts') {
        const alerts = core.watches.listAlerts(true, 20)
        if (alerts.length === 0) {
          console.log('No unread alerts.')
        } else {
          for (const a of alerts) {
            console.log(`  [${a.severity.toUpperCase()}] ${a.title} (${a.watchName})`)
          }
        }
        continue
      }

      let proposedPlanId: string | null = null
      let proposedJobId: string | null = null

      const res = await core.kernel.runTurn({
        sessionId: session.id,
        prompt: line,
        llm,
        emit: (e) => {
          if (e.type === 'tool_start') {
            console.log(`  ▸ ${e.tool} ${e.target}`)
          } else if (e.type === 'tool_end') {
            console.log(`  ✓ ${e.tool} [${e.status}] ${e.summary} (${e.ms}ms)`)
          } else if (e.type === 'plan_proposed') {
            proposedPlanId = e.planId
            console.log(
              `\n  [L2 CHANGE PLAN PROPOSED] ${e.title} (${e.stepCount} step(s)) — id: ${e.planId}`,
            )
          } else if (e.type === 'job_proposed') {
            proposedJobId = e.jobId
            console.log(
              `\n  [L3 BATCH JOB DRY-RUN] ${e.title} — ${e.manifest.objectCount} objects (${e.manifest.totalBytes} bytes) — id: ${e.jobId}`,
            )
          }
        },
      })

      if (res.answer) {
        console.log(`\n${res.answer}\n`)
      }

      // Out-of-band interactive approval right in the terminal
      if (proposedPlanId) {
        const decision = (await rl.question('Approve L2 Change Plan? (approve/reject/skip): '))
          .trim()
          .toLowerCase()
        if (decision === 'approve') {
          const applied = await core.plans.approve(proposedPlanId)
          console.log(`Plan status: ${applied.status}\n`)
        } else if (decision === 'reject') {
          core.plans.reject(proposedPlanId)
          console.log('Plan rejected.\n')
        }
      }

      if (proposedJobId) {
        const decision = (await rl.question('Approve & Run L3 Batch Job? (approve/cancel/skip): '))
          .trim()
          .toLowerCase()
        if (decision === 'approve') {
          const finished = await core.jobs.approveAndRun(proposedJobId)
          console.log(
            `Job ${finished.status}: succeeded=${finished.succeeded}, failed=${finished.failed}\n`,
          )
        } else if (decision === 'cancel') {
          core.jobs.cancel(proposedJobId)
          console.log('Job cancelled.\n')
        }
      }
    }
  } finally {
    rl.close()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
