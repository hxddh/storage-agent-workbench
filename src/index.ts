#!/usr/bin/env node
/**
 * `sagent` — Storage Agent: Frontier Code-as-Action Object Storage Agent.
 *
 * Verbs:
 *   sagent                         Flagship Ink TUI (/audit, /explain-url, /storage, /connect)
 *   sagent "<question>"            One-shot streaming investigation (CI/pipe friendly)
 *   sagent audit [--report file]   5-second zero-key deterministic security & cost audit
 *   sagent explain-url "<url>"     Offline Presigned URL X-Ray (expiry, STS token, headers)
 *   sagent cost --objects ...      Deterministic storage tier & 128 KiB trap calculator
 *   sagent web [--port 7420]       Local Web Chat UI (incremental DOM, zero-key Audit, cookie auth)
 *   sagent s3 <action>             Zero-CLI S3-compatible reader (AWS/R2/OSS/COS/MinIO)
 *   sagent snapshots / rollback    List pre-flight mutation snapshots & 1-command rollback
 *   sagent setup / connect-storage Interactive AI & Object Storage setup with live verification
 *   sagent doctor / update / uninstall
 *   sagent mcp                     Domain Object Storage MCP server (deterministic engines)
 *   sagent eval-access / inspect-table
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { runAgentTurn } from './agent/loop.js'
import { formatFriendlyError, hasConfiguredModel, parseModelSpec } from './agent/model.js'
import {
  openBrowserUrl,
  printMcpConfig,
  runDoctor,
  runSelfUpdate,
  runSetupWizard,
  runStorageSetupWizard,
  runUninstall,
} from './cli/manage.js'
import { getDriver } from './drivers/registry.js'
import {
  listUnifiedSnapshots,
  loadUnifiedSnapshot,
  previewRollbackSafeFix,
  rollbackUnifiedSnapshot,
} from './engine/ops.js'
import { APP_VERSION } from './generated/assets.js'
import { evaluateAccess } from './generated/eval-access.mjs'
import { inspectLocalTable } from './generated/inspect-table.mjs'
import { startMcpServer } from './mcp-server.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
  type SafetyMode,
} from './safety/policy.js'
import { createSession, listSessions, loadSession, probeEnvironment } from './state/files.js'
import { listSkillSummaries } from './state/skills.js'
import {
  formatAuditTerminal,
  renderAuditHtml,
  runDemoStorageAudit,
  runStorageAudit,
} from './storage/audit.js'
import { formatCostTerminal, type StorageTier, simulateStorageTransition } from './storage/cost.js'
import {
  explainPresignedUrl,
  formatPresignedReport,
  isLikelyPresignedUrl,
} from './storage/presigned.js'
import {
  formatS3BucketInspectTerminal,
  formatS3ListTerminal,
  formatS3ProfilesTerminal,
  formatS3StatTerminal,
  listSafeStorageProfiles,
  resolveStorageProfile,
  s3HeadBytes,
  s3InspectBucket,
  s3List,
  s3Stat,
  testStorageProfile,
} from './storage/s3.js'
import { connectMcpServers } from './tools/mcp.js'
import { startWebServer } from './web/server.js'

function printHelp(): void {
  console.log(`Storage Agent v${APP_VERSION} (sagent) — Cursor / TablePlus for Object Storage

Daily Essentials:
  sagent [--port 7420] [--no-open]          Launch Modern Storage Workbench (auto-opens browser)
  sagent audit [--demo] [--bucket b] [--report out.html] [--fail-on critical|high]
                                            Zero-key multi-cloud security & cost audit
  sagent explain-url "<presigned-url>"      Offline Presigned URL 403 X-Ray
  sagent "<question>"                       One-shot AI investigation (with interactive TTY approval)

Storage & Safe Mutation Tools:
  sagent cost --objects N --avg-kb K --to STANDARD_IA [--from STANDARD] [--days 30]
                                            Deterministic tier transition & 128 KiB trap calculator
  sagent s3 <profiles|test|ls|stat|head|inspect-bucket> [uri] [--profile p]
                                            Zero-CLI S3-compatible reader (AWS/R2/OSS/COS/MinIO)
  sagent snapshots / rollback <id> [--yes]  List pre-flight mutation snapshots or revert in 1 command

Setup & Maintenance:
  sagent setup | storage | doctor [--live]  Connect AI model, connect S3/R2/OSS/COS/MinIO, or run live diagnostics
  sagent update | uninstall | mcp [config]  Self-update (SHA256 verified), remove binary, or start/configure MCP server

Common Flags:
  --model <provider/model>   Override LLM (e.g. anthropic/claude-sonnet-4-5, openai/gpt-4.1)
  --mode <mode>              Safety mode: default | plan | auto-edit | yolo (shorthands: --plan, --yolo)
  --resume <session-id>      Resume a previous JSONL session
  --json                     Emit machine-readable JSON output
  -v, --version | -h, --help Show version or help`)
}

function createTerminalApprovalPrompter() {
  return async (req: ApprovalRequest): Promise<ApprovalDecision> => {
    const red = (s: string) => `\x1b[31m${s}\x1b[0m`
    const yel = (s: string) => `\x1b[33m${s}\x1b[0m`
    const grn = (s: string) => `\x1b[32m${s}\x1b[0m`
    const dim = (s: string) => `\x1b[2m${s}\x1b[0m`
    const header =
      req.risk === 'destructive'
        ? red(`\n⚠ DESTRUCTIVE APPROVAL REQUIRED [${req.category}]`)
        : yel(`\n? APPROVAL REQUIRED [${req.risk.toUpperCase()} · ${req.category}]`)
    process.stderr.write(`${header}\n  ${req.reason}\n`)
    for (const ln of req.preview.split('\n').slice(0, 32)) {
      if (ln.startsWith('+ ')) process.stderr.write(`  ${grn(ln)}\n`)
      else if (ln.startsWith('- ')) process.stderr.write(`  ${red(ln)}\n`)
      else process.stderr.write(`  ${dim(ln)}\n`)
    }
    const choices =
      req.risk === 'destructive'
        ? '[y] Allow once / [n] Deny (default n): '
        : '[y] Allow once / [s] Allow category this session / [n] Deny (default n): '
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      const ans = (await rl.question(choices)).trim().toLowerCase()
      if (ans === 'y' || ans === 'yes') return 'allow-once'
      if ((ans === 's' || ans === 'session') && req.risk !== 'destructive') return 'allow-session'
      return 'deny'
    } finally {
      rl.close()
    }
  }
}

async function handleS3Subcommand(
  args: string[],
  values: Record<string, string | boolean | undefined>,
): Promise<void> {
  const action = (args[0] || 'ls').toLowerCase()
  const target = args[1]
  const profileName = typeof values.profile === 'string' ? values.profile : undefined
  const asJson = Boolean(values.json)

  if (action === 'profiles') {
    const profiles = listSafeStorageProfiles()
    console.log(asJson ? JSON.stringify(profiles, null, 2) : formatS3ProfilesTerminal(profiles))
    return
  }

  const profile = resolveStorageProfile(profileName)
  if (action === 'test') {
    const res = await testStorageProfile(profile)
    if (asJson) {
      console.log(
        JSON.stringify({ profile: profile.name, provider: profile.provider, ...res }, null, 2),
      )
    } else if (res.ok) {
      const detail = res.buckets
        ? `${res.buckets.length} bucket(s) visible`
        : `bucket "${res.checkedBucket}" reachable`
      console.log(
        `✓ Connected to ${profile.name} (${profile.provider}) in ${res.latencyMs}ms — ${detail}`,
      )
    } else {
      console.error(`✗ ${profile.name} (${profile.provider}) failed: ${res.error}`)
      if (res.hint) console.error(`  Hint: ${res.hint}`)
    }
    if (!res.ok) process.exitCode = 1
    return
  }
  if (action === 'ls') {
    const limit = typeof values.limit === 'string' ? Number(values.limit) : 1000
    const res = await s3List(profile, target, limit)
    console.log(asJson ? JSON.stringify(res, null, 2) : formatS3ListTerminal(res))
    return
  }
  if (action === 'stat') {
    if (!target) throw new Error('Usage: sagent s3 stat s3://<bucket>/<key> [--profile <name>]')
    const res = await s3Stat(profile, target)
    console.log(asJson ? JSON.stringify(res, null, 2) : formatS3StatTerminal(res))
    return
  }
  if (action === 'head') {
    if (!target) throw new Error('Usage: sagent s3 head s3://<bucket>/<key> [--bytes 4096]')
    const bytes = typeof values.bytes === 'string' ? Number(values.bytes) : 4096
    const res = await s3HeadBytes(profile, target, bytes)
    console.log(asJson ? JSON.stringify(res, null, 2) : res.preview)
    return
  }
  if (action === 'inspect-bucket') {
    const bucket = target || profile.defaultBucket
    if (!bucket) throw new Error('Usage: sagent s3 inspect-bucket <bucket> [--profile <name>]')
    const res = await s3InspectBucket(profile, bucket)
    console.log(asJson ? JSON.stringify(res, null, 2) : formatS3BucketInspectTerminal(res))
    return
  }
  throw new Error(
    `Unknown sagent s3 action "${action}". Expected: profiles | test | ls | stat | head | inspect-bucket`,
  )
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      json: { type: 'boolean' },
      demo: { type: 'boolean' },
      live: { type: 'boolean' },
      yolo: { type: 'boolean' },
      plan: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      'no-open': { type: 'boolean' },
      mode: { type: 'string' },
      model: { type: 'string' },
      resume: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      token: { type: 'string' },
      input: { type: 'string' },
      format: { type: 'string' },
      dir: { type: 'string' },
      'retention-days': { type: 'string' },
      profile: { type: 'string' },
      bucket: { type: 'string' },
      report: { type: 'string' },
      'fail-on': { type: 'string' },
      'max-objects': { type: 'string' },
      limit: { type: 'string' },
      bytes: { type: 'string' },
      objects: { type: 'string' },
      'avg-kb': { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      days: { type: 'string' },
    },
  })

  if (values.version || positionals[0] === 'version') {
    console.log(`sagent ${APP_VERSION}`)
    return
  }

  if (values.help || positionals[0] === 'help') {
    printHelp()
    return
  }

  const cwd = process.cwd()
  const rawMode = values.yolo
    ? 'yolo'
    : values.plan
      ? 'plan'
      : typeof values.mode === 'string'
        ? values.mode
        : 'default'
  if (!['default', 'plan', 'auto-edit', 'yolo'].includes(rawMode)) {
    throw new Error(`Invalid --mode "${rawMode}". Expected: default | plan | auto-edit | yolo`)
  }
  const mode = rawMode as SafetyMode
  const modelSpec = typeof values.model === 'string' ? values.model : undefined
  const resumeId = typeof values.resume === 'string' ? values.resume : undefined
  const cmd = positionals[0]

  if (cmd === 'audit') {
    const profileName = typeof values.profile === 'string' ? values.profile : undefined
    const bucket = typeof values.bucket === 'string' ? values.bucket : positionals[1] || undefined
    const maxObjects =
      typeof values['max-objects'] === 'string' ? Number(values['max-objects']) : 2000

    let report: Awaited<ReturnType<typeof runStorageAudit>>
    if (values.demo) {
      report = runDemoStorageAudit()
    } else {
      try {
        report = await runStorageAudit({ profileName, bucket, maxObjects })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (
          !values.json &&
          process.stdin.isTTY &&
          /No storage profile or AWS credentials found/i.test(msg)
        ) {
          console.log('\nNo storage profile or AWS credentials detected yet.')
          console.log('Tip: Run "sagent audit --demo" to preview with zero credentials.\n')
          const rl = createInterface({ input: process.stdin, output: process.stdout })
          let choice = ''
          try {
            choice = (
              await rl.question(
                'Connect S3/R2/OSS/COS/MinIO now (c) or run offline Demo (d)? [c/d/N]: ',
              )
            )
              .trim()
              .toLowerCase()
          } finally {
            rl.close()
          }
          if (choice === 'd' || choice === 'demo') {
            report = runDemoStorageAudit()
          } else if (choice === 'c' || choice === 'y' || choice === 'yes') {
            const ok = await runStorageSetupWizard()
            if (!ok) return
            report = await runStorageAudit({ profileName, bucket, maxObjects })
          } else {
            return
          }
        } else {
          throw err
        }
      }
    }

    if (typeof values.report === 'string' && values.report.trim()) {
      const outPath = values.report.trim()
      writeFileSync(outPath, renderAuditHtml(report), 'utf8')
      if (!values.json) console.log(`✓ Saved interactive HTML audit report -> ${outPath}`)
    }
    if (values.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(formatAuditTerminal(report))
    }

    const failOn = typeof values['fail-on'] === 'string' ? values['fail-on'].toLowerCase() : ''
    if (failOn === 'critical' && report.summary.critical > 0) process.exitCode = 2
    if (failOn === 'high' && (report.summary.critical > 0 || report.summary.high > 0))
      process.exitCode = 2
    return
  }

  if (cmd === 'explain-url') {
    const rawUrl = positionals[1]
    if (!rawUrl) throw new Error('Usage: sagent explain-url "<presigned-url>" [--json]')
    const diag = explainPresignedUrl(rawUrl)
    if (values.json) console.log(JSON.stringify(diag, null, 2))
    else console.log(formatPresignedReport(diag))
    if (!diag.valid) process.exitCode = 1
    return
  }

  if (cmd === 'cost') {
    const count = Number(values.objects || 0)
    const avgKb = Number(values['avg-kb'] || 0)
    const toTier = String(values.to || 'STANDARD_IA').toUpperCase() as StorageTier
    const fromTier = String(values.from || 'STANDARD').toUpperCase() as StorageTier
    const days = typeof values.days === 'string' ? Number(values.days) : undefined
    if (!count || !avgKb) {
      throw new Error(
        'Usage: sagent cost --objects 1000000 --avg-kb 20 --to STANDARD_IA [--from STANDARD] [--days 30] [--json]',
      )
    }
    const sim = simulateStorageTransition({
      objectCount: count,
      avgObjectBytes: avgKb * 1024,
      fromTier,
      toTier,
      expectedRetentionDays: days,
    })
    console.log(values.json ? JSON.stringify(sim, null, 2) : formatCostTerminal(sim))
    return
  }

  if (cmd === 'snapshots') {
    const snaps = listUnifiedSnapshots(40)
    if (values.json) {
      console.log(JSON.stringify(snaps, null, 2))
      return
    }
    if (snaps.length === 0) {
      console.log('No pre-flight bucket snapshots saved yet.')
      return
    }
    for (const s of snaps) {
      console.log(
        `${s.id}  s3://${s.bucket} [${s.actionId}]  ${s.applied ? 'applied' : 'proposed'}${s.rolledBackAt ? ' (rolled back)' : ''}  ${s.createdAt.slice(0, 19)}`,
      )
    }
    return
  }

  if (cmd === 'rollback') {
    const snapId = positionals[1]
    if (!snapId) throw new Error('Usage: sagent rollback <snapshot-id> [--yes]')
    const loaded = loadUnifiedSnapshot(snapId)
    if (!loaded) throw new Error(`Snapshot "${snapId}" not found. Run "sagent snapshots" to list.`)
    const snap = loaded.snapshot
    const preview = previewRollbackSafeFix(snap)
    console.log(`Rollback s3://${snap.bucket} (${snap.actionId}) -> pre-flight snapshot ${snap.id}`)
    console.log(preview.diff)
    if (!values.yes) {
      if (!process.stdin.isTTY) {
        throw new Error('Non-interactive terminal: pass --yes to confirm rollback.')
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const ans = (await rl.question('\nConfirm rollback? [y/N]: ')).trim()
        if (!/^y(es)?$/i.test(ans)) {
          console.log('Cancelled.')
          return
        }
      } finally {
        rl.close()
      }
    }
    const driver = loaded.source === 'ops' ? getDriver(snap.connectionId) : undefined
    const rolled = await rollbackUnifiedSnapshot(snapId, driver)
    console.log(`✓ Rollback complete for s3://${rolled.bucket} (${rolled.id})`)
    return
  }

  if (cmd === 'setup' || cmd === 'login' || cmd === 'init' || cmd === 'connect') {
    await runSetupWizard(false)
    return
  }

  if (cmd === 'connect-storage' || cmd === 'storage') {
    await runStorageSetupWizard()
    return
  }

  if (cmd === 's3') {
    await handleS3Subcommand(positionals.slice(1), values)
    return
  }

  if (cmd === 'doctor') {
    await runDoctor(cwd, modelSpec, Boolean(values.live))
    return
  }

  if (cmd === 'update' || cmd === 'upgrade') {
    await runSelfUpdate()
    return
  }

  if (cmd === 'uninstall') {
    runUninstall()
    return
  }

  if (cmd === 'eval-access') {
    const inputPath = typeof values.input === 'string' ? values.input : undefined
    const raw = inputPath ? readFileSync(inputPath, 'utf8') : readFileSync(0, 'utf8')
    const parsed = JSON.parse(raw) as {
      request: Record<string, unknown>
      state: Record<string, unknown>
    }
    console.log(JSON.stringify(evaluateAccess(parsed.request, parsed.state), null, 2))
    return
  }

  if (cmd === 'inspect-table') {
    const format = typeof values.format === 'string' ? values.format : ''
    const dir = typeof values.dir === 'string' ? values.dir : ''
    if (!format || !dir) {
      throw new Error(
        'Usage: sagent inspect-table --format <delta|iceberg|hudi> --dir <local-table-dir> [--retention-days 7]',
      )
    }
    const retDays =
      typeof values['retention-days'] === 'string' ? Number(values['retention-days']) : 7
    const retentionMs = Number.isFinite(retDays) && retDays > 0 ? retDays * 864e5 : 7 * 864e5
    console.log(JSON.stringify(inspectLocalTable(format, dir, { retentionMs }), null, 2))
    return
  }

  if (cmd === 'env') {
    const env = probeEnvironment(cwd)
    const model = parseModelSpec(modelSpec)
    console.log(
      JSON.stringify(
        {
          ok: true,
          version: APP_VERSION,
          nodeVersion: process.version,
          model: model ? `${model.provider}/${model.modelId}` : null,
          configured: hasConfiguredModel(modelSpec),
          skillsCount: listSkillSummaries(cwd).length,
          sessionsCount: listSessions(100).length,
          ...env,
        },
        null,
        2,
      ),
    )
    return
  }

  if (cmd === 'skills') {
    console.log(JSON.stringify(listSkillSummaries(cwd), null, 2))
    return
  }

  if (cmd === 'mcp') {
    if (positionals[1] === 'config') {
      printMcpConfig()
      return
    }
    await startMcpServer(cwd)
    return
  }

  if (!cmd || cmd === 'web' || cmd === 'ui') {
    const explicitPort = values.port !== undefined
    const requestedPort = Number(values.port ?? '7420')
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      throw new Error(`Invalid --port "${String(values.port)}": expected integer 0-65535`)
    }
    const host =
      typeof values.host === 'string' && values.host.trim() ? values.host.trim() : '127.0.0.1'
    const token =
      (typeof values.token === 'string' && values.token.trim() ? values.token.trim() : undefined) ||
      process.env.SAGENT_TOKEN?.trim() ||
      undefined

    let srv: Awaited<ReturnType<typeof startWebServer>> | null = null
    const maxAttempts = explicitPort ? 1 : 10
    for (let i = 0; i < maxAttempts; i++) {
      const candidatePort = requestedPort === 0 ? 0 : requestedPort + i
      try {
        srv = await startWebServer({ cwd, mode, modelSpec, host, port: candidatePort, token })
        if (i > 0) {
          console.log(`Note: Port ${requestedPort} was busy; using ${candidatePort} instead.`)
        }
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'EADDRINUSE' && i + 1 < maxAttempts) continue
        throw err
      }
    }
    if (!srv) throw new Error('Failed to bind local Workbench port.')

    let shuttingDown = false
    const shutdown = async () => {
      if (shuttingDown) return
      shuttingDown = true
      await srv.close().catch(() => {})
      process.exit(0)
    }
    process.once('SIGINT', () => void shutdown())
    process.once('SIGTERM', () => void shutdown())
    // When spawned by the native desktop app, exit gracefully if parent dies (stdin EOF)
    if (process.env.SAGENT_DESKTOP_PARENT === '1') {
      process.stdin.resume()
      process.stdin.once('end', () => void shutdown())
      process.stdin.once('close', () => void shutdown())
    }
    const openUrl = `${srv.url}/?token=${srv.token}`
    console.log(`Storage Agent v${APP_VERSION} Workbench listening on ${srv.url}`)
    if (process.env.SAGENT_DESKTOP_PARENT !== '1') {
      console.log(`Open (auto-authenticates browser): ${openUrl}`)
    }
    if (!values['no-open'] && process.stdout.isTTY && !process.env.CI) {
      openBrowserUrl(openUrl)
    }
    await new Promise(() => {})
  }

  // Zero-friction auto-detect: pasting a Presigned URL directly runs instant offline X-Ray (zero AI key!)
  const prompt = positionals.join(' ').trim()
  if (isLikelyPresignedUrl(prompt)) {
    const diag = explainPresignedUrl(prompt)
    if (values.json) console.log(JSON.stringify(diag, null, 2))
    else console.log(formatPresignedReport(diag))
    if (!diag.valid) process.exitCode = 1
    return
  }

  // One-shot streaming investigation (`sagent "audit bucket X"`) with real interactive TTY approval!
  const session =
    (resumeId ? loadSession(resumeId) : null) ?? createSession(cwd, prompt.slice(0, 60), modelSpec)
  const ttyPrompter =
    process.stdin.isTTY && !values.json ? createTerminalApprovalPrompter() : undefined
  const mcp = await connectMcpServers(cwd, new PermissionGate(mode, cwd, ttyPrompter))
  const ac = new AbortController()
  process.once('SIGINT', () => ac.abort('sigint'))

  try {
    let streamed = false
    const res = await runAgentTurn({
      session,
      prompt,
      cwd,
      mode,
      modelSpec,
      prompter: ttyPrompter,
      signal: ac.signal,
      extraTools: mcp.tools,
      onEvent: values.json
        ? undefined
        : (ev) => {
            if (ev.type === 'tool_start') {
              const c =
                typeof ev.input === 'object' && ev.input && 'command' in ev.input
                  ? String((ev.input as { command: unknown }).command)
                  : ''
              process.stderr.write(`▸ ${ev.name}${c ? `: ${c.slice(0, 100)}` : ''}\n`)
            } else if (ev.type === 'tool_end') {
              process.stderr.write(`${ev.ok ? '✓' : '✗'} ${ev.name}: ${ev.summary}\n`)
            } else if (ev.type === 'text') {
              streamed = true
              process.stdout.write(ev.delta)
            }
          },
    })
    if (values.json) {
      console.log(JSON.stringify({ sessionId: session.meta.id, ...res }, null, 2))
    } else if (streamed) {
      process.stdout.write('\n')
    } else if (res.answer) {
      console.log(res.answer)
    }
  } finally {
    await mcp.close()
  }
}

main().catch((err) => {
  console.error(formatFriendlyError(err))
  process.exitCode = 1
})
