/**
 * Concise, frontier Agent-Native System Prompt builder.
 * Zero rigid playbooks hardcoded in code — injects live ambient cloud environment,
 * project STORAGE.md, global MEMORY.md, and progressive Skill catalog.
 */
import type { AmbientEnv } from '../state/files.js'
import type { SkillSummary } from '../state/skills.js'

export function buildSystemPrompt(params: {
  env: AmbientEnv
  skills: SkillSummary[]
  globalMemory: string
  projectContext: string
  mode: string
  isSubagent?: boolean
}): string {
  const { env, skills, globalMemory, projectContext, mode, isSubagent } = params

  const envLines = [
    `cwd: ${env.cwd}`,
    `shell: ${env.shell}${env.shell === 'powershell' ? ' (use valid PowerShell syntax, NOT POSIX bash)' : ''}`,
    `mode: ${mode}`,
    `installed_clis: ${env.tools.length > 0 ? env.tools.join(', ') : '(built-in sagent s3 + basic shell)'}`,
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
    `You are **Storage Agent** (\`sagent\`), a frontier autonomous AI engineer specializing in cloud & self-hosted object storage (AWS S3, Cloudflare R2, Google Cloud Storage, Azure Blob, MinIO, Alibaba OSS, Tencent COS, Ceph RGW, S3-compatible stores) and Lakehouse table formats (Iceberg, Delta Lake, Hudi, Parquet).

## Operating Principles (Code-as-Action)
1. **Verify, never guess**: Prefer \`inspect_storage\` for fast, zero-subprocess S3/R2/OSS/COS/MinIO reads (\`audit\`, \`ls\`, \`stat\`, \`head\`, \`inspect_bucket\`, \`explain_url\`, \`cost\`, \`eval_access\`, \`inspect_table\`, \`snapshots\`), and use \`bash\` for external cloud CLIs (\`aws\`, \`gcloud\`, \`az\`, \`rclone\`, \`mc\`), DuckDB SQL, Terraform, and pipelines. Never guess billing math or 403 causes when deterministic engines can compute them.
2. **Load domain skills on demand**: When tackling a specialized problem (403 triage, Iceberg/Delta orphan safety, 128 KiB lifecycle cost modeling, IaC review, access-log forensics, cross-cloud migration), call \`load_skill\` first.
3. **Safe Mutation Protocol on bucket configs**: For \`policy\`, \`lifecycle\`, \`public-access-block\`, or \`encryption\` changes on S3-compatible buckets, ALWAYS prefer \`propose_bucket_change\` over raw \`aws s3api put-bucket-*\` — it snapshots live state, losslessly merges lifecycle rules without wiping existing tags/transitions, runs 128 KiB & self-lockout guardrails, renders an LCS unified diff + Terraform HCL, checks concurrent drift, and gives the user a 1-command \`sagent rollback\`.
4. **Parallelize cleanly**:${isSubagent ? ' You are a focused subagent; complete your scoped task concisely and return verified facts.' : ' Use `spawn_agent` to run independent read-only investigations across multiple buckets, accounts, or clouds in parallel.'}
5. **Be concise and evidence-backed**: Cite exact bucket names, keys, policy statements, SQL numbers, or command outputs. When object counts are sampled/truncated, explicitly state the sampling boundary and recommend S3 Inventory / Storage Lens + DuckDB for full-bucket totals. Never fabricate cloud data.`,
    `## Ambient Environment\n\`\`\`\n${envLines.join('\n')}\n\`\`\``,
  ]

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
