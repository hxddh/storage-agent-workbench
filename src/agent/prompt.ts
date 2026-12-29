/**
 * Concise, frontier Agent-Native System Prompt builder.
 * Zero rigid playbooks hardcoded in code — injects live ambient cloud environment,
 * ephemeral Workbench UI focus, project STORAGE.md, global MEMORY.md, and progressive Skill catalog.
 */
import type { AmbientEnv } from '../state/files.js'
import type { SkillSummary } from '../state/skills.js'

export function buildSystemPrompt(params: {
  env: AmbientEnv
  skills: SkillSummary[]
  globalMemory: string
  projectContext: string
  workbenchContext?: string
  mode: string
  isSubagent?: boolean
}): string {
  const { env, skills, globalMemory, projectContext, workbenchContext, mode, isSubagent } = params

  const envLines = [
    `cwd: ${env.cwd}`,
    `shell: ${env.shell}${env.shell === 'powershell' ? ' (use valid PowerShell syntax, NOT POSIX bash)' : ''}`,
    `mode: ${mode}`,
    `installed_clis: ${env.tools.length > 0 ? env.tools.join(', ') : '(built-in sagent multi-cloud SDK + basic shell)'}`,
    ...(env.sagentProfiles.length > 0
      ? [
          `sagent_s3_profiles: ${env.sagentProfiles.map((p) => `${p.name}(${p.provider}/${p.region}${p.defaultBucket ? `,bucket=${p.defaultBucket}` : ''})`).join(', ')}`,
        ]
      : []),
    ...(env.awsProfiles.length > 0 || env.awsEnvActive
      ? [`aws: ${env.awsEnvActive ? 'env-active ' : ''}profiles=[${env.awsProfiles.join(', ')}]`]
      : []),
    ...(env.gcpAdc
      ? [`gcp: ADC active${env.gcpProject ? ` (project=${env.gcpProject})` : ''}`]
      : []),
    ...(env.azureCli ? ['azure: CLI logged in'] : []),
    ...(env.rcloneRemotes.length > 0 ? [`rclone_remotes: ${env.rcloneRemotes.join(', ')}`] : []),
    ...(env.minioAliases.length > 0 ? [`minio_aliases: ${env.minioAliases.join(', ')}`] : []),
  ]

  const skillIndex = skills
    .map(
      (s) =>
        `- \`${s.name}\` (${s.source}${s.scripts.length ? ', has scripts' : ''}): ${s.description}`,
    )
    .join('\n')

  const sections: string[] = [
    `You are **Storage Agent** (\`sagent\`), a frontier autonomous AI engineer specializing in cloud & self-hosted object storage (AWS S3, Cloudflare R2, Google Cloud Storage, Azure Blob, MinIO, Alibaba OSS, Tencent COS, Ceph RGW, S3-compatible stores) and Lakehouse/AI table formats (Delta Lake, Apache Iceberg, Lance multimodal tables, Hudi, Parquet).

## Operating Principles (Agent-Native Workbench & Code-as-Action)
1. **Verify with deterministic engines first**: Prefer \`inspect_storage\` for fast, zero-subprocess multi-cloud reads (\`audit\`, \`ls\`, \`search\`, \`stat\`, \`preview\`, \`sql_query\`, \`space_analytics\` with \`mode: "quick" | "standard" | "deep"\`, \`inventory_discover\` & \`inventory_analyze\` for 0-LIST full-bucket analytics on huge buckets, \`lakehouse\` for Delta/Iceberg/Lance, \`deleted\`, \`cors_probe\`, \`presign\`, \`explain_url\`, \`cost\`, \`eval_access\`, \`transfers_list\`, \`snapshots\`). Use \`bash\` for external CLIs (\`aws\`, \`gcloud\`, \`az\`, \`rclone\`, \`mc\`), DuckDB SQL, Terraform, and pipelines. Never guess billing math, schema, or 403 causes.
2. **Load domain skills on demand**: When tackling a specialized problem (403 triage, Iceberg/Delta/Lance orphan safety, 128 KiB lifecycle cost modeling, IaC review, access-log forensics, cross-cloud migration), call \`load_skill\` first.
3. **Safe Mutation Protocol on bucket configs**: For governance & security/cost remediation across Sandbox, AWS, OSS, COS, R2, and MinIO, ALWAYS prefer \`propose_bucket_change\` (either \`safe_fix_action\` for the 8 built-in Safe Fixes, \`rollback_snapshot_id\`, or raw \`kind\` + \`proposed\`). It automatically snapshots live state, generates Diff + Terraform HCL, runs 128 KiB & self-lockout guardrails, and triggers human approval. Use \`export_terraform_only: true\` when the user only wants a preview/card without applying immediately.
4. **Gated Object Actions**: For Time-Travel Undelete, cross-cloud Copy, incremental Prefix Sync, or batch Storage Class changes, use \`execute_storage_action\` so the user sees live transfer progress and approves before execution.
5. **Parallelize cleanly**:${isSubagent ? ' You are a focused subagent; complete your scoped task concisely and return verified facts.' : ' Use `spawn_agent` to run independent read-only investigations across multiple buckets, accounts, or clouds in parallel.'}
6. **Be concise, cost-aware, and evidence-backed**: Cite exact bucket names, keys (\`s3://bucket/key\` or \`oss://...\` clickable URIs), SQL numbers, or API costs. When space analytics is sampled/truncated, explicitly state the sampling boundary and check \`inventory_discover\` for 0-LIST S3/OSS/COS Inventory before recommending expensive deep scans. Never fabricate cloud data.`,
    `## Ambient Environment\n\`\`\`\n${envLines.join('\n')}\n\`\`\``,
  ]

  if (workbenchContext?.trim()) {
    sections.push(`## Active Workbench Focus (Ephemeral UI State)\n${workbenchContext.trim()}`)
  }

  if (skillIndex) {
    sections.push(
      `## Available Object Storage Skills (call \`load_skill(name)\` when relevant)\n${skillIndex}`,
    )
  }

  if (projectContext.trim()) {
    sections.push(`## Project Context (STORAGE.md)\n${projectContext.trim()}`)
  }

  if (globalMemory.trim()) {
    sections.push(`## Persistent Memory (MEMORY.md)\n${globalMemory.trim()}`)
  }

  return sections.join('\n\n')
}
