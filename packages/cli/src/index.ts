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
  discoverLocalEnvironment,
  type EnvironmentTier,
  formatIacReviewMarkdown,
  formatIacReviewSarif,
  type IacSeverity,
  type LlmModelConfig,
  type LlmProviderKind,
  type MemoryCategory,
  type ProviderKind,
  renderFleetPostureMarkdown,
  reviewIacPath,
  runFleetPostureAudit,
  runLiveChangeForensics,
  runNetProbe,
  StorageAgentCore,
  shouldFailOnSeverity,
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
  console.log(`Storage Agent v50 (sagent) — Frontier Agent-Native Object Storage Specialist

Primary Agent-First Verbs:
  sagent                                      Start interactive Agent TUI (with /learn, /fork, Ctrl+C cancel)
  sagent "<question>"                         Ask the Agent directly (alias: \`sagent ask "<question>" [--json]\`)
  sagent serve [--port 7420]                  Start local 127.0.0.1 HTTP+SSE daemon & 3-Column Agent Canvas
  sagent mcp                                  Start policy-scoped read-only MCP server (stdio)
  sagent ci review <path> [--format sarif|md] Shift-left Terraform / CloudFormation / Policy PR security gate
  sagent approve [list|plan|job|simulate|reject|rollback] <id>
                                              Unified L2 Change Plan & L3 Batch Job out-of-band governance
  sagent config [init|account|llm|skills|mcp-client|vault|memory] ...
                                              Day-0 discovery, clouds, LLM/failover, Living Skills & Vault
  sagent doctor [--probe]                     Check runtime, DuckDB, Vault, Audit chain & connected clouds

Legacy Aliases (still supported):
  init, chat, ask, sql, fleet, diagnose, account, llm, memory, mcp-client, skills, watch, plan, job, audit, vault

Env vars:
  SAGENT_DATA_DIR     Data directory (default ~/.sagent)
  SAGENT_USE_KEYCHAIN Set to 1 to store Vault master key in OS native Keychain
  SAGENT_PROVIDER     anthropic | openai | gemini | compatible
  SAGENT_MODEL        Model id
  SAGENT_API_KEY      API key (or ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY)
  SAGENT_BASE_URL     Optional custom endpoint (e.g. Ollama http://127.0.0.1:11434/v1)`)
}

const KNOWN_COMMANDS = new Set([
  'help',
  'init',
  'chat',
  'ask',
  'serve',
  'mcp',
  'ci',
  'approve',
  'config',
  'doctor',
  'sql',
  'fleet',
  'diagnose',
  'account',
  'llm',
  'memory',
  'mcp-client',
  'skills',
  'watch',
  'plan',
  'job',
  'audit',
  'vault',
])

async function main(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2))
  let cmd = positional[0]

  if (cmd === 'help' || flags.help || flags.h) {
    printHelp()
    return
  }

  // Agent-First ergonomics: `sagent` with no args opens interactive chat;
  // `sagent "<natural language question>"` dispatches straight to `ask`.
  if (!cmd) {
    cmd = 'chat'
  } else if (cmd === 'config') {
    const sub = positional[1]
    if (!sub || sub === 'help') {
      printHelp()
      return
    }
    positional.shift()
    cmd = positional[0]!
  } else if (!KNOWN_COMMANDS.has(cmd)) {
    positional.unshift('ask')
    cmd = 'ask'
  }

  const core = new StorageAgentCore({ dataDir: defaultDataDir() })

  try {
    if (cmd === 'approve') {
      const action = positional[1] ?? 'list'
      const targetId = positional[2]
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
        console.log(`Pending L2 Change Plans (${pendingPlans.length}):`)
        for (const p of pendingPlans) {
          console.log(`  ${p.id}  ${p.title} (${p.steps.length} steps, ${p.status})`)
        }
        console.log(`Pending L3 Batch Jobs (${pendingJobs.length}):`)
        for (const j of pendingJobs) {
          console.log(
            `  ${j.id}  [${j.kind}] ${j.title} (${j.manifest.objectCount} objs, ${j.status})`,
          )
        }
        return
      }
      if (!targetId) throw new Error(`Usage: sagent approve ${action} <planId|jobId>`)
      if (action === 'plan') {
        const applied = await core.plans.approve(targetId)
        console.log(`Plan ${applied.id} -> ${applied.status}`)
        return
      }
      if (action === 'job') {
        const done = await core.jobs.approveAndRun(targetId)
        console.log(
          `Job ${done.id} -> ${done.status} (ok=${done.succeeded}, failed=${done.failed})`,
        )
        return
      }
      if (action === 'simulate') {
        const sim = core.plans.simulateImpact(targetId)
        console.log(JSON.stringify(sim, null, 2))
        return
      }
      if (action === 'reject') {
        core.plans.reject(targetId)
        console.log(`Plan ${targetId} rejected.`)
        return
      }
      if (action === 'rollback') {
        const rolled = await core.plans.rollback(targetId)
        console.log(`Plan ${rolled.id} -> ${rolled.status}`)
        return
      }
      throw new Error(
        `Unknown approve action "${action}". Use list|plan|job|simulate|reject|rollback.`,
      )
    }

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
      if (sub === 'forensics') {
        const bucket = typeof flags.bucket === 'string' ? flags.bucket : positional[2]
        const lookbackHours = flags.hours ? Number(flags.hours) : 24
        const rep = await runLiveChangeForensics(core.broker, {
          accountId: typeof flags.account === 'string' ? flags.account : undefined,
          bucket,
          lookbackHours,
          sessionId: 'cli-forensics',
          actor: 'user',
        })
        console.log(JSON.stringify(rep, null, 2))
        return
      }
      throw new Error(
        `Unknown diagnose subcommand "${sub}". Use presigned, probe, logs, access-live, or forensics.`,
      )
    }

    if (cmd === 'plan') {
      const sub = positional[1] ?? 'list'
      const id = positional[2] ?? ''
      if (sub === 'list') console.log(JSON.stringify(core.plans.list(), null, 2))
      else if (sub === 'show') console.log(JSON.stringify(core.plans.get(id), null, 2))
      else if (sub === 'simulate')
        console.log(JSON.stringify(core.plans.simulateImpact(id), null, 2))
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

    if (cmd === 'init') {
      const discovered = await discoverLocalEnvironment({ probeNetwork: !flags['no-probe'] })
      const imported: string[] = []
      if (flags.auto) {
        for (const prof of discovered.awsProfiles) {
          const existing = core.accounts.list().some((a) => a.name === `aws-${prof.name}`)
          if (!existing) {
            core.accounts.save({
              name: `aws-${prof.name}`,
              kind: 'aws-s3',
              region: prof.region || 'us-east-1',
              env: 'readonly',
              auth: 'profile',
              profile: prof.name,
            })
            imported.push(`account:aws-${prof.name}`)
          }
        }
        if (
          !core.llmSettings.getSummary().configured &&
          discovered.ollama.reachable &&
          discovered.ollama.models[0]
        ) {
          core.llmSettings.save({
            provider: 'compatible',
            modelId: discovered.ollama.models[0],
            baseUrl: discovered.ollama.baseUrl,
            apiKey: 'ollama',
          })
          imported.push(`llm:ollama/${discovered.ollama.models[0]}`)
        }
      }
      console.log(JSON.stringify({ discovered, imported }, null, 2))
      return
    }

    if (cmd === 'mcp-client') {
      const sub = positional[1] ?? 'list'
      if (sub === 'list') {
        console.log(
          JSON.stringify(
            {
              servers: core.mcpClient.listServers(),
              tools: core.mcpClient.getAgentTools().map((t) => t.name),
            },
            null,
            2,
          ),
        )
        return
      }
      if (sub === 'add') {
        const transport = flags.url ? 'http' : 'stdio'
        const srv = core.mcpClient.addServer({
          name: String(flags.name ?? positional[2] ?? 'external-mcp'),
          transport,
          url: typeof flags.url === 'string' ? flags.url : undefined,
          command: typeof flags.command === 'string' ? flags.command : undefined,
          args: typeof flags.args === 'string' ? flags.args.split(' ').filter(Boolean) : [],
          allowLoopback: Boolean(flags['allow-loopback']),
          allowWriteTools: Boolean(flags['allow-write']),
        })
        console.log(JSON.stringify(srv, null, 2))
        return
      }
      if (sub === 'sync') {
        console.log(JSON.stringify(await core.syncExternalMcpTools(), null, 2))
        return
      }
      if (sub === 'rm' || sub === 'remove') {
        console.log(
          JSON.stringify({ deleted: core.mcpClient.removeServer(String(positional[2] ?? '')) }),
        )
        return
      }
      throw new Error(`Unknown mcp-client subcommand "${sub}". Use list, add, sync, or rm.`)
    }

    if (cmd === 'skills') {
      const sub = positional[1] ?? 'list'
      if (sub === 'list') {
        console.log(
          JSON.stringify(
            core.playbooks.list().map((p) => ({
              name: p.name,
              source: p.source,
              description: p.description,
            })),
            null,
            2,
          ),
        )
        return
      }
      if (sub === 'add') {
        const name = String(flags.name ?? positional[2] ?? '').trim()
        const desc = String(flags.description ?? name)
        const body = String(flags.body ?? positional[3] ?? '')
        if (!name || !body)
          throw new Error('Usage: sagent skills add <name> "<body...>" [--description "..."]')
        console.log(JSON.stringify(core.playbooks.saveUserSkill(name, desc, body), null, 2))
        return
      }
      if (sub === 'rm' || sub === 'remove') {
        console.log(
          JSON.stringify({ deleted: core.playbooks.deleteUserSkill(String(positional[2] ?? '')) }),
        )
        return
      }
      throw new Error(`Unknown skills subcommand "${sub}". Use list, add, or rm.`)
    }

    if (cmd === 'ci') {
      const sub = positional[1] ?? 'review'
      if (sub !== 'review') {
        throw new Error(`Unknown ci subcommand "${sub}". Use \`sagent ci review <path>\`.`)
      }
      const target = positional[2] || '.'
      const fmt = String(flags.format ?? 'md').toLowerCase()
      const failOn = String(flags['fail-on'] ?? 'high').toLowerCase()
      const report = reviewIacPath(target)

      if (fmt === 'sarif') {
        console.log(JSON.stringify(formatIacReviewSarif(report), null, 2))
      } else if (fmt === 'json') {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(formatIacReviewMarkdown(report))
      }

      if (flags.ai) {
        const resolved = core.llmSettings.resolveClients()
        const envCfg = resolveModelFromEnv()
        const llm = resolved?.primary ?? (envCfg ? createLlmClient(envCfg) : null)
        if (llm) {
          const aiRes = await llm.complete({
            systemPrompt:
              'You are a Principal Cloud Storage Architect reviewing an automated Shift-Left IaC report. Provide concise executive guidance and prioritized remediation order.',
            messages: [
              {
                role: 'user',
                content: `Review this deterministic storage IaC report:\n${formatIacReviewMarkdown(report)}`,
              },
            ],
            tools: [],
          })
          if (fmt === 'md') {
            console.log(`\n### AI Architect Summary\n\n${aiRes.text}\n`)
          }
        }
      }

      if (failOn !== 'none' && ['critical', 'high', 'medium', 'low'].includes(failOn)) {
        if (shouldFailOnSeverity(report, failOn as IacSeverity)) {
          process.exitCode = 2
        }
      }
      return
    }

    if (cmd === 'vault') {
      const sub = positional[1] ?? ''
      if (sub === 'rotate') {
        console.log(JSON.stringify(core.rotateVaultKey(), null, 2))
        return
      }
      throw new Error(`Unknown vault subcommand "${sub}". Use \`sagent vault rotate\`.`)
    }

    if (cmd === 'session') {
      const sub = positional[1] ?? 'list'
      if (sub === 'list') {
        console.log(JSON.stringify(core.kernel.listSessions(), null, 2))
        return
      }
      if (sub === 'search') {
        const q = positional.slice(2).join(' ').trim()
        if (!q) throw new Error('Usage: sagent session search "<query>"')
        console.log(JSON.stringify(core.kernel.searchSessions(q), null, 2))
        return
      }
      if (sub === 'postmortem') {
        const sid = positional[2] ?? ''
        if (!sid) throw new Error('Usage: sagent session postmortem <session-id>')
        const relatedPlans = core.plans
          .list()
          .filter((p) => p.sessionId === sid)
          .map((p) => ({ id: p.id, title: p.title, status: p.status, stepsCount: p.steps.length }))
        const relatedJobs = core.jobs
          .list()
          .filter((j) => j.sessionId === sid)
          .map((j) => ({
            id: j.id,
            kind: j.kind,
            bucket: String(j.spec.bucket ?? j.spec.sourceBucket ?? ''),
            status: j.status,
          }))
        const pm = core.kernel.generatePostmortem(sid, { plans: relatedPlans, jobs: relatedJobs })
        console.log(flags.json ? JSON.stringify(pm, null, 2) : pm.markdown)
        return
      }
      throw new Error(`Unknown session subcommand "${sub}". Use list, search, or postmortem.`)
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
  const fastLlm = resolved?.fast
  const activeCfg = resolved?.config ?? envCfg
  if (!llm || !activeCfg) {
    console.error(
      'Run `sagent init --auto` or `sagent llm set --provider anthropic --model claude-sonnet-4-5 --api-key ...` before running `sagent chat`.',
    )
    process.exitCode = 1
    return
  }
  let session =
    (resumeId
      ? core.kernel.listSessions(100).find((s) => s.id === resumeId || s.id.startsWith(resumeId))
      : undefined) ?? core.kernel.createSession('Interactive CLI')
  const rl = createInterface({ input: process.stdin, output: process.stdout })

  // Ctrl+C cancels ONLY the active turn when investigating, instead of killing the session
  const onSigint = () => {
    if (core.kernel.isTurnActive(session.id)) {
      core.kernel.cancelTurn(session.id, 'Interrupted by Ctrl+C')
      console.log('\n  [!] Cancelling current turn...')
    } else {
      rl.close()
      process.exit(0)
    }
  }
  process.on('SIGINT', onSigint)

  console.log(
    `Storage Agent v50 — model ${activeCfg.provider}/${activeCfg.modelId}${fastLlm ? ` (fast: ${fastLlm.modelId ?? 'configured'})` : ''}`,
  )
  console.log(`Session: ${session.id.slice(0, 8)} (${session.title})`)
  console.log(
    `Accounts: ${
      core.accounts
        .list()
        .map((a) => `${a.name}(${a.env})`)
        .join(', ') || '(none — run sagent config init)'
    }`,
  )
  console.log(
    'Commands: /help /learn [name] /sessions /resume <id> /new /fork [title] /cost /traces /plan /gitops <id> /fleet /alerts /exit\n',
  )

  try {
    while (true) {
      const line = (await rl.question(`sagent[${session.id.slice(0, 6)}]> `)).trim()
      if (!line) continue
      if (line === '/exit' || line === '/quit') break
      if (line === '/help') {
        console.log(
          [
            '  /learn [name]   Distill this solved investigation into a reusable Living Skill (SKILL.md)',
            '  /sessions       List saved sessions with token & $USD cost',
            '  /resume <id>    Switch to an existing session',
            '  /new [title]    Start a new session',
            '  /fork [title]   Fork current session into an independent branch',
            '  /cost           Show session token usage, prompt cache hit ratio & $USD spend',
            '  /traces         Show recent OTel trace spans for current session',
            '  /plan           List pending/applied L2 Change Plans',
            '  /gitops <id>    Render Terraform 1.5 import GitOps PR bundle for a plan',
            '  /fleet          Run zero-LLM multi-account Fleet Posture Audit',
            '  /alerts         List unread Watch Daemon alerts',
            '  Ctrl+C          Cancel active turn without exiting chat',
          ].join('\n'),
        )
        continue
      }
      if (line === '/learn' || line.startsWith('/learn ')) {
        const customName = line.slice('/learn'.length).trim() || undefined
        const skill = await core.kernel.distillSkillFromSession(session.id, {
          name: customName,
        })
        console.log(`Distilled Living Skill "${skill.name}" -> ${skill.path}\n`)
        continue
      }
      if (line === '/sessions') {
        for (const s of core.kernel.listSessions(20)) {
          const mark = s.id === session.id ? '*' : ' '
          console.log(
            `${mark} ${s.id.slice(0, 8)}  ${s.title}  (${s.inputTokens + s.outputTokens} tok, $${s.estimatedCostUsd.toFixed(4)}, ${s.updatedAt.slice(0, 19)})`,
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
      if (line === '/fork' || line.startsWith('/fork ')) {
        const title = line.slice('/fork'.length).trim() || undefined
        session = core.kernel.forkSession(session.id, { title })
        console.log(`Forked into branch session ${session.id.slice(0, 8)} (${session.title}).`)
        continue
      }
      if (line === '/cost') {
        const fresh = core.kernel.getSession(session.id) ?? session
        console.log(
          `Session ${fresh.id.slice(0, 8)}: input=${fresh.inputTokens} (cached=${fresh.cacheReadTokens}), output=${fresh.outputTokens}, est_cost=$${fresh.estimatedCostUsd.toFixed(5)}`,
        )
        continue
      }
      if (line === '/traces') {
        const spans = core.telemetry.listBySession(session.id, 30)
        for (const sp of spans.slice(-15)) {
          console.log(`  [${sp.kind}] ${sp.name} (${sp.status}, ${sp.durationMs}ms)`)
        }
        continue
      }
      if (line === '/plan') {
        for (const p of core.plans.list().slice(0, 10)) {
          console.log(`  ${p.id.slice(0, 8)} [${p.status}] ${p.title} (${p.steps.length} step(s))`)
        }
        continue
      }
      if (line.startsWith('/gitops ')) {
        const pid = line.slice('/gitops '.length).trim()
        const found = core.plans.list().find((p) => p.id === pid || p.id.startsWith(pid))
        if (!found) {
          console.log(`Plan "${pid}" not found.`)
        } else {
          const bundle = buildGitOpsPrBundle(found, 'terraform')
          console.log(
            `Branch: ${bundle.branchName}\nPR: ${bundle.prTitle}\n${bundle.files[0]?.content ?? ''}`,
          )
        }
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
      let streamedText = false

      const res = await core.kernel.runTurn({
        sessionId: session.id,
        prompt: line,
        llm,
        fastLlm,
        emit: (e) => {
          if (e.type === 'plan_progress') {
            console.log('\n  [Plan-Act-Verify]')
            for (const s of e.steps) {
              console.log(`    [${s.status}] ${s.title}${s.note ? ` — ${s.note}` : ''}`)
            }
          } else if (e.type === 'subagent_start') {
            console.log(`  ⇢ [swarm:${e.role}] ${e.title}`)
          } else if (e.type === 'subagent_end') {
            console.log(`  ⇠ [swarm:${e.role}] ${e.status} (${e.toolCalls} calls, ${e.ms}ms)`)
          } else if (e.type === 'tool_start') {
            console.log(`  ▸ ${e.tool} ${e.target}`)
          } else if (e.type === 'tool_end') {
            console.log(`  ✓ ${e.tool} [${e.status}] ${e.summary} (${e.ms}ms)`)
          } else if (e.type === 'text_delta') {
            if (!streamedText) process.stdout.write('\n')
            streamedText = true
            process.stdout.write(e.delta)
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
          } else if (e.type === 'ask') {
            console.log(`\n  [?] ${e.question}`)
            for (const [i, opt] of e.options.entries()) {
              console.log(`    ${i + 1}. ${opt}`)
            }
          }
        },
      })

      if (streamedText) {
        process.stdout.write('\n\n')
      } else if (res.answer) {
        console.log(`\n${res.answer}\n`)
      }
      console.log(
        `  [turn: ${res.toolCalls} tools, ${res.usage.inputTokens}+${res.usage.outputTokens} tok (cached ${res.usage.cacheReadTokens}), ~$${res.estimatedCostUsd.toFixed(5)}]\n`,
      )

      // Out-of-band interactive approval right in the terminal
      if (proposedPlanId) {
        const decision = (
          await rl.question('Approve L2 Change Plan? (approve/reject/gitops/skip): ')
        )
          .trim()
          .toLowerCase()
        if (decision === 'approve') {
          const applied = await core.plans.approve(proposedPlanId)
          console.log(`Plan status: ${applied.status}\n`)
        } else if (decision === 'reject') {
          core.plans.reject(proposedPlanId)
          console.log('Plan rejected.\n')
        } else if (decision === 'gitops') {
          const planObj = core.plans.get(proposedPlanId)
          if (planObj) {
            const b = buildGitOpsPrBundle(planObj, 'terraform')
            console.log(`Branch: ${b.branchName}\n${b.files[0]?.content ?? ''}\n`)
          }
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
    process.off('SIGINT', onSigint)
    rl.close()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
