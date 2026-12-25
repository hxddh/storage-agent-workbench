/**
 * The 6 Truly Orthogonal Agent Primitives (Zero god-tools, zero action enums):
 *   1. bash         — Real shell execution (aws/gcloud/az/rclone/mc/duckdb/python/terraform)
 *   2. read_file    — Read file lines
 *   3. write_file   — Create/overwrite files (gated)
 *   4. edit_file    — Exact search-replace edits (gated)
 *   5. load_skill   — Progressive-disclosure Object Storage Skills + bundled deterministic scripts
 *   6. spawn_agent  — Dynamic parallel subagent delegation (root turns only)
 */
import { type ToolSet, tool } from 'ai'
import { z } from 'zod'
import type { PermissionGate } from '../safety/policy.js'
import { listSkillSummaries, loadSkill } from '../state/skills.js'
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
    bash: tool({
      description:
        'Execute a shell command in the working directory. Use this for aws/gcloud/az/rclone/mc CLIs, DuckDB SQL (`duckdb -c "..."`), Python/Node scripts, bundled skill scripts, terraform plan, rg, jq, etc. Read-only commands auto-run; writes/deletes require human approval.',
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
