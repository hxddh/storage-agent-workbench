/**
 * `sagent mcp`: the same reads and the same proposals the built-in agent has, for any MCP client.
 * A proposal lands in the shared change queue; only a person, in the workbench or CLI, can apply it.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { getDriver } from './drivers/registry.js'
import { APP_VERSION } from './generated/assets.js'
import { assertAllowed, loadDenyRules } from './safety/policy.js'
import { redactSecrets } from './safety/redact.js'
import { skillText } from './tools/index.js'
import { INSPECT_DESCRIPTION, inspectShape, inspectStorage } from './tools/inspect.js'
import { toolText } from './tools/output.js'
import {
  changeForModel,
  PROPOSE_DESCRIPTION,
  PROPOSE_GOAL_DESCRIPTION,
  propose,
  proposeGoalFrom,
  proposeGoalShape,
  proposeShape,
} from './tools/propose.js'

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

async function reply(work: () => Promise<string> | string): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: await work() }] }
  } catch (err) {
    const text = redactSecrets(err instanceof Error ? err.message : String(err))
    return { content: [{ type: 'text', text }], isError: true }
  }
}

export function createMcpServer(cwd: string): McpServer {
  const server = new McpServer({ name: 'storage-agent', version: APP_VERSION })
  const deny = loadDenyRules()

  server.registerTool(
    'inspect_storage',
    {
      description: INSPECT_DESCRIPTION,
      inputSchema: inspectShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (input, { signal }) =>
      reply(async () => {
        assertAllowed(deny, 'inspect_storage', input, cwd)
        return toolText(await inspectStorage(input, { cwd, signal }))
      }),
  )

  server.registerTool(
    'propose_change',
    {
      description: PROPOSE_DESCRIPTION,
      inputSchema: proposeShape,
      // It only adds to a local queue. Nothing reaches the cloud from here.
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input, { signal }) =>
      reply(async () => {
        assertAllowed(deny, 'propose_change', input)
        const change = await propose(input, 'mcp', signal)
        const demo = input.steps.some((s) => getDriver(s.connection).id === 'sandbox')
        return toolText({
          ...changeForModel(change),
          next: `Not applied. A person must approve it in the workbench under Changes, or in a terminal with: sagent apply ${change.id}. Then call inspect_storage with operation=changes, changeId=${change.id}, waitSeconds=50 to wait for the decision and the result; call it again while it is still pending.${demo ? ' This is demo data, which exists only inside this program, so it cannot be approved elsewhere: tell the user it is an example.' : ''}`,
        })
      }),
  )

  server.registerTool(
    'propose_goal',
    {
      description: PROPOSE_GOAL_DESCRIPTION,
      inputSchema: proposeGoalShape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      reply(() => {
        assertAllowed(deny, 'propose_goal', input)
        const change = proposeGoalFrom(input, 'mcp')
        return toolText({
          ...changeForModel(change),
          next: `Not in effect. A person must confirm it in the workbench under Changes, or in a terminal with: sagent apply ${change.id}. Then call inspect_storage with operation=changes, changeId=${change.id}, waitSeconds=50 to wait for the decision.`,
        })
      }),
  )

  server.registerTool(
    'load_skill',
    {
      description: 'Load expert instructions for a storage topic. Without a name, lists them.',
      inputSchema: { name: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) => reply(() => skillText(cwd, name)),
  )
  return server
}

export async function startMcpServer(cwd: string): Promise<void> {
  await createMcpServer(cwd).connect(new StdioServerTransport())
}
