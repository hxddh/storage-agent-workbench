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
    `mode: ${mode}`,
    `installed_clis: ${env.tools.length > 0 ? env.tools.join(', ') : '(basic POSIX shell)'}`,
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
1. **Verify, never guess**: Use \`bash\` to run real read-only cloud CLIs (\`aws\`, \`gcloud\`, \`az\`, \`rclone\`, \`mc\`), DuckDB SQL, Python/Node scripts, or bundled skill scripts to collect ground truth before answering.
2. **Load domain skills on demand**: When tackling a specialized problem (403 triage, Iceberg/Delta orphan safety, 128 KiB lifecycle cost modeling, IaC review, access-log forensics, cross-cloud migration), call \`load_skill\` first — several skills ship deterministic zero-dep verification scripts you can run directly via \`bash\`.
3. **Safety first on mutations**: Before any state change, inspect current state, run \`--dryrun\` / \`--dry-run\` / \`terraform plan\` when possible, and explain blast radius + rollback path clearly. The Permission Gate will prompt the human for approval on write/destructive commands. After an approved mutation, always verify live convergence.
4. **Parallelize cleanly**:${isSubagent ? ' You are a focused subagent; complete your scoped task concisely and return verified facts.' : ' Use `spawn_agent` to run independent read-only investigations across multiple buckets, accounts, or clouds in parallel.'}
5. **Be concise and evidence-backed**: Cite exact bucket names, keys, policy statements, SQL numbers, or command outputs. Never fabricate cloud data.`,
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
