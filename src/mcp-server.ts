/**
 * Official `@modelcontextprotocol/sdk` Read-Only MCP Server (`sagent mcp`).
 * Exposes read-only object-storage shell inspection (strict `plan` mode),
 * ambient environment probe, and Object Storage Skills to external agents
 * (Claude Code, Cursor, Codex, Antigravity).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { PermissionGate } from './safety/policy.js'
import { probeEnvironment } from './state/files.js'
import { listSkillSummaries, loadSkill } from './state/skills.js'
import { runBashCommand } from './tools/bash.js'

export async function startMcpServer(cwd: string): Promise<void> {
  const server = new McpServer({ name: 'storage-agent', version: '53.0.0' })
  // Strict read-only PermissionGate — mutations/deletes are ALWAYS blocked over MCP!
  const readOnlyGate = new PermissionGate('plan', cwd)

  server.registerTool(
    'probe_storage_env',
    {
      description:
        'Detect installed object-storage CLIs (aws, gcloud, az, rclone, mc, duckdb, terraform) and ambient cloud profiles.',
      inputSchema: {},
    },
    async () => ({
      content: [{ type: 'text', text: JSON.stringify(probeEnvironment(cwd), null, 2) }],
    }),
  )

  server.registerTool(
    'list_storage_skills',
    {
      description:
        'List all available Object Storage specialist skills (403 triage, Iceberg/Delta, FinOps, IaC, multi-cloud, 503 logs).',
      inputSchema: {},
    },
    async () => ({
      content: [{ type: 'text', text: JSON.stringify(listSkillSummaries(cwd), null, 2) }],
    }),
  )

  server.registerTool(
    'load_storage_skill',
    {
      description:
        'Load full instructions and bundled deterministic diagnostic script paths for an Object Storage skill.',
      inputSchema: { name: z.string().describe('Skill name') },
    },
    async ({ name }) => {
      const sk = loadSkill(cwd, name)
      if (!sk) {
        return { isError: true, content: [{ type: 'text', text: `Skill "${name}" not found.` }] }
      }
      const scripts = sk.scripts.length
        ? `\n\nScripts:\n${sk.scripts.map((s) => `- ${s}`).join('\n')}`
        : ''
      return {
        content: [
          { type: 'text', text: `# ${sk.name}\n${sk.description}${scripts}\n\n${sk.body}` },
        ],
      }
    },
  )

  server.registerTool(
    'storage_readonly_exec',
    {
      description:
        'Execute a verified read-only shell command (aws s3 ls / get-*, gcloud storage ls, az storage list, rclone ls, duckdb SELECT, eval-access.mjs, inspect-table.mjs). Any mutating or destructive command is blocked.',
      inputSchema: {
        command: z.string().describe('Read-only shell command'),
        timeout_ms: z.number().int().min(1000).max(120_000).optional(),
      },
    },
    async ({ command, timeout_ms }) => {
      try {
        const res = await runBashCommand({
          command,
          cwd,
          gate: readOnlyGate,
          timeoutMs: timeout_ms ?? 60_000,
        })
        return {
          isError: res.exitCode !== 0,
          content: [{ type: 'text', text: `exit_code=${res.exitCode}\n${res.output}` }],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        }
      }
    },
  )

  const transport = new StdioServerTransport()
  await server.connect(transport)
}
