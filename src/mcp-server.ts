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
import { toolArgs } from './tools/args.js'
import { skillText } from './tools/index.js'
import { INSPECT_DESCRIPTION, inspectArgs, inspectStorage } from './tools/inspect.js'
import { toolText } from './tools/output.js'
import {
  changeForModel,
  PROPOSE_DESCRIPTION,
  PROPOSE_GOAL_DESCRIPTION,
  propose,
  proposeArgs,
  proposeGoalArgs,
  proposeGoalFrom,
  withFoundKeys,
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
  const server = new McpServer(
    { name: 'storage-agent', version: APP_VERSION },
    {
      instructions:
        'Object storage of the person, by connection. Call inspect_storage with operation=connections for the names and providers; without a "connection", tools use the default one. Changes are only proposed: a person applies them.',
    },
  )
  const deny = loadDenyRules()

  server.registerTool(
    'inspect_storage',
    {
      description: INSPECT_DESCRIPTION,
      inputSchema: inspectArgs,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (input, { signal }) =>
      reply(async () => {
        assertAllowed(deny, 'inspect_storage', input, cwd)
        return toolText(await inspectStorage(input, { cwd, signal }), input.offset)
      }),
  )

  server.registerTool(
    'propose_change',
    {
      description: PROPOSE_DESCRIPTION,
      inputSchema: proposeArgs,
      // It only adds to a local queue. Nothing reaches the cloud from here.
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input, { signal }) =>
      reply(async () => {
        const { input: exact, judged, leftOut } = await withFoundKeys(input, signal)
        assertAllowed(deny, 'propose_change', judged)
        const change = await propose(exact, 'mcp', signal)
        const demo = exact.steps.some((s) => getDriver(s.connection).id === 'sandbox')
        return toolText({
          ...leftOut,
          ...changeForModel(change),
          next: `Not applied. A person must approve it in the workbench under Changes, or in a terminal with: sagent apply ${change.id}. Then call inspect_storage with operation=changes, changeId=${change.id}, waitSeconds=50 to wait for the decision and the result; call it again while it is still pending.${demo ? ' This is demo data, which exists only inside this program, so it cannot be approved elsewhere: tell the user it is an example.' : ''}`,
        })
      }),
  )

  server.registerTool(
    'propose_goal',
    {
      description: PROPOSE_GOAL_DESCRIPTION,
      inputSchema: proposeGoalArgs,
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
      inputSchema: toolArgs({ name: z.string().optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) => reply(() => skillText(cwd, name)),
  )
  return server
}

export async function startMcpServer(cwd: string): Promise<void> {
  await createMcpServer(cwd).connect(new StdioServerTransport())
}
