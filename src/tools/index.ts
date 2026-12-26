/**
 * Orthogonal Agent Primitives (Zero god-tools, zero subprocess overhead for built-in engines):
 *   1. inspect_storage       — Direct in-process read-only S3/audit/cost/URL/403/Lakehouse engine
 *   2. propose_bucket_change — Safe Mutation Protocol (snapshot, lossless merge, LCS diff, HCL, rollback)
 *   3. bash                  — Real shell execution (aws/gcloud/az/rclone/mc/duckdb/python/terraform)
 *   4. read_file             — Read file lines (symlink-safe credential boundary)
 *   5. write_file            — Create/overwrite files (gated)
 *   6. edit_file             — Exact search-replace edits (gated)
 *   7. load_skill            — Progressive-disclosure Object Storage Skills + bundled scripts
 *   8. spawn_agent           — Dynamic parallel subagent delegation (root turns only)
 */
import { type ToolSet, tool } from 'ai'
import { z } from 'zod'
import { evaluateAccess } from '../generated/eval-access.mjs'
import { inspectLocalTable } from '../generated/inspect-table.mjs'
import type { PermissionGate } from '../safety/policy.js'
import { redactSecrets } from '../safety/redact.js'
import { listSkillSummaries, loadSkill } from '../state/skills.js'
import { runStorageAudit } from '../storage/audit.js'
import { type StorageTier, simulateStorageTransition } from '../storage/cost.js'
import { applyBucketMutation, listSnapshots, proposeBucketMutation } from '../storage/mutate.js'
import { explainPresignedUrl } from '../storage/presigned.js'
import {
  resolveStorageProfile,
  s3HeadBytes,
  s3InspectBucket,
  s3List,
  s3Stat,
} from '../storage/s3.js'
import { runBashCommand } from './bash.js'
import { execEditFile, execReadFile, execWriteFile } from './files.js'

export interface ToolRuntimeContext {
  cwd: string
  gate: PermissionGate
  signal?: AbortSignal
  isSubagent?: boolean
  onBashOutput?: (callId: string, chunk: string) => void
  onSpawnSubagent?: (task: {
    role: string
    prompt: string
    allowWrites?: boolean
  }) => Promise<string>
  extraTools?: ToolSet
}

export function buildCoreTools(ctx: ToolRuntimeContext): ToolSet {
  const tools: ToolSet = {
    inspect_storage: tool({
      description:
        'Fast, zero-subprocess in-process read-only Object Storage engine (shares cross-region cache; zero shell quoting bugs). Supports: audit, ls, stat, head, inspect_bucket, explain_url, cost, eval_access, inspect_table, snapshots.',
      inputSchema: z.object({
        operation: z.enum([
          'audit',
          'ls',
          'stat',
          'head',
          'inspect_bucket',
          'explain_url',
          'cost',
          'eval_access',
          'inspect_table',
          'snapshots',
        ]),
        target: z
          .string()
          .optional()
          .describe('Bucket name, s3://bucket/prefix, URL, or local dir'),
        profile: z.string().optional().describe('Optional saved storage profile name'),
        limit: z.number().int().min(1).max(20000).optional(),
        params: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Structured params for cost ({objectCount,avgObjectBytes,fromTier,toTier,expectedRetentionDays}), eval_access ({request,state}), or inspect_table ({format,retentionDays})',
          ),
      }),
      execute: async ({ operation, target, profile, limit, params }) => {
        let out: unknown
        if (operation === 'audit') {
          out = await runStorageAudit({
            profileName: profile,
            bucket: target || undefined,
            maxObjects: limit ?? 2000,
          })
        } else if (operation === 'ls') {
          const prof = resolveStorageProfile(profile)
          out = await s3List(prof, target, limit ?? 500)
        } else if (operation === 'stat') {
          const prof = resolveStorageProfile(profile)
          out = await s3Stat(prof, target || '')
        } else if (operation === 'head') {
          const prof = resolveStorageProfile(profile)
          out = await s3HeadBytes(prof, target || '', limit ?? 4096)
        } else if (operation === 'inspect_bucket') {
          const prof = resolveStorageProfile(profile)
          out = await s3InspectBucket(prof, target || prof.defaultBucket || '')
        } else if (operation === 'explain_url') {
          out = explainPresignedUrl(target || '')
        } else if (operation === 'cost') {
          const p = params || {}
          out = simulateStorageTransition({
            objectCount: Number(p.objectCount ?? 1),
            avgObjectBytes: Number(p.avgObjectBytes ?? 1024),
            fromTier: ((p.fromTier as string) || 'STANDARD') as StorageTier,
            toTier: ((p.toTier as string) || 'STANDARD_IA') as StorageTier,
            expectedRetentionDays:
              p.expectedRetentionDays !== undefined ? Number(p.expectedRetentionDays) : undefined,
          })
        } else if (operation === 'eval_access') {
          const p = params || {}
          out = evaluateAccess(
            (p.request as Record<string, unknown>) || {},
            (p.state as Record<string, unknown>) || {},
          )
        } else if (operation === 'inspect_table') {
          const p = params || {}
          const fmt = String(p.format || 'delta') as 'delta' | 'iceberg' | 'hudi'
          out = inspectLocalTable(fmt, target || ctx.cwd, {
            retentionMs: Number(p.retentionDays ?? 7) * 864e5,
          })
        } else {
          out = listSnapshots(limit ?? 20)
        }
        return redactSecrets(JSON.stringify(out, null, 2))
      },
    }),

    bash: tool({
      description:
        'Execute a shell command in the working directory. Use this for aws/gcloud/az/rclone/mc CLIs, DuckDB SQL (`duckdb -c "..."`), terraform plan, rg, jq, and pipelines. Read-only commands auto-run; writes/deletes require human approval.',
      inputSchema: z.object({
        command: z.string().describe('Shell command to execute'),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(600_000)
          .optional()
          .describe('Optional timeout in ms (default 120000)'),
      }),
      execute: async ({ command, timeout_ms }, opts) => {
        const res = await runBashCommand({
          command,
          cwd: ctx.cwd,
          gate: ctx.gate,
          timeoutMs: timeout_ms,
          signal: opts.abortSignal ?? ctx.signal,
          onOutput: (chunk) => ctx.onBashOutput?.(opts.toolCallId, chunk),
        })
        return `exit_code=${res.exitCode ?? 'null'}\n${res.output}`
      },
    }),

    propose_bucket_change: tool({
      description:
        'Safe Mutation Protocol for high-risk bucket configs (policy, lifecycle, public-access-block, encryption). Automatically fetches live state, saves a pre-flight rollback snapshot, losslessly merges lifecycle rules without stripping existing tags/transitions, runs 128 KiB & self-lockout guardrails, shows a real LCS unified diff + Terraform HCL, checks for concurrent drift, and asks human approval before applying.',
      inputSchema: z.object({
        bucket: z.string().describe('Target bucket name (e.g. prod-data)'),
        kind: z
          .enum(['policy', 'lifecycle', 'public-access-block', 'encryption'])
          .describe('Bucket configuration type'),
        proposed: z
          .unknown()
          .describe(
            'Proposed config object (policy JSON, lifecycle rule or rule array, BPA flags, or encryption spec)',
          ),
        profile: z.string().optional().describe('Optional saved storage profile name'),
        merge: z
          .boolean()
          .optional()
          .describe(
            'For lifecycle: losslessly merge with existing live rules by ID (default true)',
          ),
        export_terraform_only: z
          .boolean()
          .optional()
          .describe('Only generate diff, guardrails & Terraform HCL without applying live'),
      }),
      execute: async ({ bucket, kind, proposed, profile, merge, export_terraform_only }) => {
        const plan = await proposeBucketMutation({
          bucket,
          kind,
          proposed,
          profileName: profile,
          merge,
        })
        if (export_terraform_only) {
          return JSON.stringify(
            {
              mode: 'terraform-only',
              snapshotId: plan.snapshot.id,
              summary: plan.summary,
              warnings: plan.warnings,
              diff: plan.diff,
              terraformHcl: plan.terraformHcl,
            },
            null,
            2,
          )
        }
        const warnBlock =
          plan.warnings.length > 0
            ? `\nGUARDRAIL WARNINGS:\n${plan.warnings.map((w) => `  [${w.severity.toUpperCase()}] ${w.code}: ${w.message}`).join('\n')}\n`
            : ''
        await ctx.gate.check({
          tool: 'propose_bucket_change',
          risk: plan.risk,
          category: `s3-${kind}`,
          reason: `${plan.summary} (snapshot: ${plan.snapshot.id}, rollback: ${plan.rollbackCommand})`,
          preview: `${warnBlock}--- STRUCTURAL DIFF ---\n${plan.diff.slice(0, 1800)}\n\n--- TERRAFORM EQUIVALENT ---\n${plan.terraformHcl.slice(0, 900)}`,
        })
        const applied = await applyBucketMutation(plan.snapshot.id)
        return JSON.stringify(
          {
            ...applied,
            summary: plan.summary,
            warnings: plan.warnings,
            terraformHcl: plan.terraformHcl,
          },
          null,
          2,
        )
      },
    }),

    read_file: tool({
      description: 'Read a local file with optional 1-based line offset and line limit.',
      inputSchema: z.object({
        path: z.string().describe('Absolute or cwd-relative file path'),
        offset: z.number().int().min(1).optional().describe('1-based starting line number'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe('Max lines to read (default 250)'),
      }),
      execute: async ({ path, offset, limit }) =>
        execReadFile({ cwd: ctx.cwd, path, offset, limit }),
    }),

    write_file: tool({
      description:
        'Create or overwrite a local file (e.g., Terraform, Python/SQL script, report, SKILL.md).',
      inputSchema: z.object({
        path: z.string().describe('Target file path'),
        content: z.string().describe('Full file contents'),
      }),
      execute: async ({ path, content }) =>
        execWriteFile({ cwd: ctx.cwd, path, content, gate: ctx.gate }),
    }),

    edit_file: tool({
      description: 'Surgically replace an exact substring in an existing file.',
      inputSchema: z.object({
        path: z.string().describe('Existing file path'),
        old_string: z.string().describe('Exact text to find'),
        new_string: z.string().describe('Replacement text'),
        replace_all: z
          .boolean()
          .optional()
          .describe('Replace all matches instead of requiring uniqueness'),
      }),
      execute: async ({ path, old_string, new_string, replace_all }) =>
        execEditFile({
          cwd: ctx.cwd,
          path,
          oldString: old_string,
          newString: new_string,
          replaceAll: replace_all,
          gate: ctx.gate,
        }),
    }),

    load_skill: tool({
      description:
        'Load full expert instructions and bundled deterministic script paths for an Object Storage domain skill (call without a name to list all available skills).',
      inputSchema: z.object({
        name: z.string().optional().describe('Skill name from Available Skills list'),
      }),
      execute: async ({ name }) => {
        if (!name?.trim()) {
          return JSON.stringify(listSkillSummaries(ctx.cwd), null, 2)
        }
        const sk = loadSkill(ctx.cwd, name.trim())
        if (!sk) {
          const avail = listSkillSummaries(ctx.cwd)
            .map((s) => s.name)
            .join(', ')
          return `Skill "${name}" not found. Available: ${avail}`
        }
        const scriptLines =
          sk.scripts.length > 0
            ? `\n\n## Bundled Executable Scripts (run via bash)\n${sk.scripts.map((p) => `- \`${p}\``).join('\n')}`
            : ''
        return `# Skill: ${sk.name} (${sk.source})\n${sk.description}${scriptLines}\n\n${sk.body}`
      },
    }),
  }

  if (!ctx.isSubagent && ctx.onSpawnSubagent) {
    const spawn = ctx.onSpawnSubagent
    tools.spawn_agent = tool({
      description:
        'Spawn a focused parallel subagent with its own clean context window (e.g., to audit one bucket, account, or table independently). Defaults to read-only safety mode.',
      inputSchema: z.object({
        role: z.string().describe('Short role label, e.g. "bucket-auditor" or "log-analyst"'),
        prompt: z.string().describe('Self-contained task instructions and expected findings'),
        allow_writes: z
          .boolean()
          .optional()
          .describe('Inherit write permission gate instead of read-only plan mode (default false)'),
      }),
      execute: async ({ role, prompt, allow_writes }) =>
        spawn({ role, prompt, allowWrites: Boolean(allow_writes) }),
    })
  }

  return ctx.extraTools ? { ...tools, ...ctx.extraTools } : tools
}
