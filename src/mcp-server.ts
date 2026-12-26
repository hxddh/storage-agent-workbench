/**
 * Domain Object Storage MCP Server (`sagent mcp`) powered by `@modelcontextprotocol/sdk`.
 *
 * Exposes our deterministic Object Storage engines directly to Claude Code / Cursor / Codex / OpenCode:
 *   - `storage_audit`        : Zero-LLM deterministic bucket security & cost scorecard
 *   - `storage_eval_access`  : Deterministic 9-layer AWS S3 403 + KMS :root + ACL evaluator
 *   - `storage_explain_url`  : Offline Presigned URL X-Ray (expiry, STS token, signed headers)
 *   - `storage_cost_simulate`: Deterministic 128 KiB IA / transition fee / early-deletion calculator
 *   - `lakehouse_inspect`    : Fail-closed Iceberg Avro OCF / Delta 7d tombstone / Hudi inspector
 *   - `storage_s3_read`      : Built-in zero-CLI S3-compatible reader (AWS/R2/OSS/COS/MinIO)
 *   - `storage_shell_read`   : Strictly read-only shell (plan mode; all writes/deletes hard-blocked)
 *   - `storage_skills`       : Progressive-disclosure Object Storage Skills
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { APP_VERSION } from './generated/assets.js'
import { evaluateAccess } from './generated/eval-access.mjs'
import { inspectLocalTable } from './generated/inspect-table.mjs'
import { PermissionGate } from './safety/policy.js'
import { probeEnvironment } from './state/files.js'
import { listSkillSummaries, loadSkill } from './state/skills.js'
import { runStorageAudit } from './storage/audit.js'
import { type StorageTier, simulateStorageTransition } from './storage/cost.js'
import { explainPresignedUrl } from './storage/presigned.js'
import {
  resolveStorageProfile,
  s3HeadBytes,
  s3InspectBucket,
  s3List,
  s3Stat,
} from './storage/s3.js'
import { runBashCommand } from './tools/bash.js'

const textResult = (payload: unknown) => ({
  content: [
    {
      type: 'text' as const,
      text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
    },
  ],
})

export async function startMcpServer(cwd: string): Promise<void> {
  const server = new McpServer({
    name: 'storage-agent',
    version: APP_VERSION,
  })
  const readOnlyGate = new PermissionGate('plan', cwd)

  server.registerTool(
    'storage_audit',
    {
      description:
        'Run deterministic security & cost audit across accessible S3/R2/OSS/COS/MinIO buckets (BPA, public policies, encryption, ObjectWriter ACL, incomplete multiparts, 128 KiB IA traps).',
      inputSchema: {
        profile: z.string().optional().describe('Optional storage profile name'),
        bucket: z.string().optional().describe('Optional single bucket name'),
        maxObjects: z.number().int().min(10).max(20000).optional(),
      },
    },
    async ({ profile, bucket, maxObjects }) =>
      textResult(await runStorageAudit({ profileName: profile, bucket, maxObjects })),
  )

  server.registerTool(
    'storage_eval_access',
    {
      description:
        'Deterministic 9-layer AWS S3 403 AccessDenied evaluator (SCP, VPCe, Permission Boundary, Session Policy, Account+Bucket BPA, Bucket Policy, ObjectWriter ACL, IAM Identity, KMS :root delegation).',
      inputSchema: {
        request: z.record(z.string(), z.unknown()),
        state: z.record(z.string(), z.unknown()),
      },
    },
    async ({ request, state }) => textResult(evaluateAccess(request, state)),
  )

  server.registerTool(
    'storage_explain_url',
    {
      description:
        'Offline Presigned URL X-Ray for AWS S3 / R2 / OSS / COS / GCS: diagnoses expiration, missing STS X-Amz-Security-Token, region mismatch, and required X-Amz-SignedHeaders.',
      inputSchema: {
        url: z.string().describe('Presigned URL to diagnose'),
      },
    },
    async ({ url }) => textResult(explainPresignedUrl(url)),
  )

  server.registerTool(
    'storage_cost_simulate',
    {
      description:
        'Deterministic object storage tier transition math: calculates 128 KiB minimum billable size amplification, transition PUT fees, payback months, and early-deletion traps.',
      inputSchema: {
        objectCount: z.number().int().min(1),
        avgObjectBytes: z.number().min(1),
        fromTier: z.string().optional(),
        toTier: z.string(),
        expectedRetentionDays: z.number().optional(),
      },
    },
    async ({ objectCount, avgObjectBytes, fromTier, toTier, expectedRetentionDays }) =>
      textResult(
        simulateStorageTransition({
          objectCount,
          avgObjectBytes,
          fromTier: (fromTier as StorageTier) || 'STANDARD',
          toTier: toTier as StorageTier,
          expectedRetentionDays,
        }),
      ),
  )

  server.registerTool(
    'lakehouse_inspect',
    {
      description:
        'Fail-closed Apache Iceberg (Avro OCF), Delta Lake (7-day tombstone protection), and Apache Hudi local table metadata & orphan inspector.',
      inputSchema: {
        format: z.enum(['delta', 'iceberg', 'hudi']),
        dir: z.string().describe('Local mirrored table directory'),
        retentionDays: z.number().optional(),
      },
    },
    async ({ format, dir, retentionDays }) =>
      textResult(
        inspectLocalTable(format, dir, {
          retentionMs: (retentionDays ?? 7) * 864e5,
        }),
      ),
  )

  server.registerTool(
    'storage_s3_read',
    {
      description:
        'Built-in zero-CLI read-only S3-compatible reader (AWS S3, Cloudflare R2, Aliyun OSS, Tencent COS, MinIO).',
      inputSchema: {
        action: z.enum(['ls', 'stat', 'head', 'inspect-bucket']),
        target: z.string().optional().describe('s3://bucket/prefix or bucket name'),
        profile: z.string().optional(),
        limit: z.number().int().min(1).max(10000).optional(),
      },
    },
    async ({ action, target, profile, limit }) => {
      const prof = resolveStorageProfile(profile)
      if (action === 'ls') return textResult(await s3List(prof, target, limit ?? 500))
      if (action === 'stat') return textResult(await s3Stat(prof, target || ''))
      if (action === 'head') return textResult(await s3HeadBytes(prof, target || '', 4096))
      return textResult(await s3InspectBucket(prof, target || prof.defaultBucket || ''))
    },
  )

  server.registerTool(
    'storage_shell_read',
    {
      description:
        'Run a strictly read-only object storage CLI or DuckDB command. All write/destructive commands and credential paths are hard-blocked.',
      inputSchema: {
        command: z.string().describe('Read-only shell command'),
      },
    },
    async ({ command }) => {
      const res = await runBashCommand({ command, cwd, gate: readOnlyGate })
      return textResult(`exit_code=${res.exitCode ?? 'null'}\n${res.output}`)
    },
  )

  server.registerTool(
    'storage_skills',
    {
      description: 'List or load expert Object Storage domain skills (SKILL.md).',
      inputSchema: { name: z.string().optional() },
    },
    async ({ name }) => {
      if (!name?.trim()) return textResult(listSkillSummaries(cwd))
      const sk = loadSkill(cwd, name.trim())
      if (!sk) return textResult(`Skill "${name}" not found.`)
      return textResult(`# ${sk.name}\n${sk.description}\n\n${sk.body}`)
    },
  )

  server.registerTool(
    'storage_env',
    {
      description: 'Inspect detected cloud CLIs, ambient profiles, and sagent storage profiles.',
      inputSchema: {},
    },
    async () => textResult(probeEnvironment(cwd)),
  )

  const transport = new StdioServerTransport()
  await server.connect(transport)
}
