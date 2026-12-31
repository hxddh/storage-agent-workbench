/** One agent turn: stream the model, run tools, keep the transcript true to what really happened. */

import { type ModelMessage, stepCountIs, streamText, type ToolSet } from 'ai'
import type { ChangeView } from '../change/kernel.js'
import { listConnections } from '../drivers/registry.js'
import { PermissionGate, type SafetyMode } from '../safety/policy.js'
import { redactSecrets } from '../safety/redact.js'
import {
  appendSessionMessage,
  loadMemory,
  probeEnvironment,
  rewriteSession,
  type SessionData,
} from '../state/files.js'
import { listSkillSummaries } from '../state/skills.js'
import { buildCoreTools } from '../tools/index.js'
import { type AgentActionCard, cardsFromToolResult } from './cards.js'
import { modelMessages, sizeOf, summariseIfLong, TRIM_ABOVE, trimToolResults } from './context.js'
import { isContextLengthError, type ResolvedModel, resolveLanguageModel } from './model.js'
import { buildSystemPrompt } from './prompt.js'

/** Why the turn ended. Anything but `complete` means the answer is unfinished. */
export type StopReason =
  'complete' | 'step_limit' | 'length' | 'blocked' | 'interrupted' | 'cancelled'

export type AgentEvent =
  | { type: 'thinking'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; callId: string; name: string; input: unknown }
  | { type: 'tool_end'; callId: string; name: string; ok: boolean; summary: string }
  | { type: 'action_card'; callId: string; card: AgentActionCard }
  | { type: 'change'; change: ChangeView }
  | { type: 'subagent_start'; role: string; prompt: string }
  | { type: 'subagent_end'; role: string; summary: string }
  | { type: 'notice'; message: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }

export interface RunTurnOptions {
  session: SessionData
  prompt: string
  cwd: string
  mode: SafetyMode
  /** Asks a person. Without one nothing that needs approval happens. */
  gate?: PermissionGate
  model?: ResolvedModel
  modelSpec?: string
  signal?: AbortSignal
  extraTools?: ToolSet
  workbenchContext?: string
  /** The connection that is meant when a tool call names none. */
  connection?: string
  onEvent?: (event: AgentEvent) => void
  steerQueue?: string[]
  isSubagent?: boolean
}

export interface RunTurnResult {
  answer: string
  inputTokens: number
  outputTokens: number
  stopReason: StopReason
}

const MAX_STEPS = 40
const MAX_SUBAGENT_STEPS = 16

/** The step in progress, kept so that a cancelled or failed turn still records what tools did. */
class OpenStep {
  text = ''
  private readonly calls = new Map<string, { toolName: string; input: unknown }>()
  private readonly results = new Map<string, string>()

  reset(): void {
    this.text = ''
    this.calls.clear()
    this.results.clear()
  }
  call(id: string, toolName: string, input: unknown): void {
    this.calls.set(id, { toolName, input })
  }
  result(id: string, text: string): void {
    this.results.set(id, text)
  }
  messages(): ModelMessage[] {
    if (!this.text && this.calls.size === 0) return []
    const calls = [...this.calls].map(([toolCallId, c]) => ({
      type: 'tool-call' as const,
      toolCallId,
      ...c,
    }))
    const out: ModelMessage[] = [
      {
        role: 'assistant',
        content: [...(this.text ? [{ type: 'text' as const, text: this.text }] : []), ...calls],
      },
    ]
    if (calls.length > 0) {
      out.push({
        role: 'tool',
        content: calls.map((c) => ({
          type: 'tool-result' as const,
          toolCallId: c.toolCallId,
          toolName: c.toolName,
          output: {
            type: 'text' as const,
            value:
              this.results.get(c.toolCallId) ??
              '[The turn stopped before this returned. If it was a change, check its status before doing anything else.]',
          },
        })),
      })
    }
    return out
  }
}

export async function runAgentTurn(opts: RunTurnOptions): Promise<RunTurnResult> {
  const { session, prompt, cwd, mode, signal, onEvent, steerQueue, isSubagent = false } = opts
  const maxSteps = isSubagent ? MAX_SUBAGENT_STEPS : MAX_STEPS
  const resolved = opts.model ?? resolveLanguageModel(opts.modelSpec ?? session.meta.model)
  const gate = opts.gate ?? new PermissionGate(mode)

  const remember = (message: ModelMessage) => {
    session.messages.push(message)
    if (!isSubagent) appendSessionMessage(session.meta.id, message)
  }

  try {
    if (await summariseIfLong(session, resolved, signal)) {
      onEvent?.({ type: 'notice', message: 'Earlier messages were summarised for the model.' })
    }
  } catch (err) {
    if (signal?.aborted)
      return { answer: '', inputTokens: 0, outputTokens: 0, stopReason: 'cancelled' }
    // The turn can still work with trimmed tool results; the user should know the summary failed.
    const why = redactSecrets(err instanceof Error ? err.message : String(err))
    onEvent?.({ type: 'notice', message: `Earlier messages could not be summarised: ${why}` })
  }

  const { globalMemory, projectContext } = loadMemory(cwd)
  const system = buildSystemPrompt({
    env: {
      ...probeEnvironment(cwd),
      connections: listConnections().filter((c) => !c.builtIn),
    },
    skills: listSkillSummaries(cwd),
    globalMemory,
    projectContext,
    workbenchContext: opts.workbenchContext,
    connection: opts.connection,
    mode,
    isSubagent,
  })

  const tools = buildCoreTools({
    cwd,
    gate,
    signal,
    connection: opts.connection,
    extraTools: opts.extraTools,
    onChange: (change) => onEvent?.({ type: 'change', change }),
    onSpawnSubagent: isSubagent
      ? undefined
      : async ({ role, prompt: task }) => {
          onEvent?.({ type: 'subagent_start', role, prompt: task.slice(0, 140) })
          const now = new Date().toISOString()
          const child: SessionData = {
            meta: { id: 'subagent', title: role, createdAt: now, updatedAt: now, cwd },
            messages: [],
          }
          try {
            const res = await runAgentTurn({
              session: child,
              prompt: task,
              cwd,
              mode: 'plan',
              model: resolved,
              signal,
              workbenchContext: opts.workbenchContext,
              connection: opts.connection,
              isSubagent: true,
            })
            onEvent?.({ type: 'subagent_end', role, summary: res.answer.slice(0, 180) })
            return res.stopReason === 'complete'
              ? res.answer
              : `[Unfinished (${res.stopReason}); treat as partial]\n${res.answer}`
          } catch (err) {
            const why = err instanceof Error ? err.message : String(err)
            onEvent?.({ type: 'subagent_end', role, summary: `error: ${why.slice(0, 120)}` })
            throw err
          }
        },
  })

  if (session.messages.length === 0 && session.meta.title === 'New Session') {
    session.meta.title = prompt.slice(0, 60)
    if (!isSubagent) rewriteSession(session)
  }
  remember({ role: 'user', content: prompt })

  let answer = ''
  let lastCall = ''
  let repeats = 0
  let steps = 0
  let streamError: unknown
  const open = new OpenStep()
  const inputs = new Map<string, unknown>()
  const totals = { inputTokens: 0, outputTokens: 0 }
  let finishReason = ''
  let trimAbove = TRIM_ABOVE

  const consume = async () => {
    const result = streamText({
      model: resolved.model,
      system,
      messages: modelMessages(session),
      tools,
      stopWhen: stepCountIs(maxSteps - steps),
      abortSignal: signal,
      providerOptions: resolved.providerOptions,
      onError: () => {},
      onStepFinish: (step) => {
        for (const m of step.response.messages) remember(m as ModelMessage)
        open.reset()
        steps++
        finishReason = step.finishReason
        totals.inputTokens += step.usage.inputTokens ?? 0
        totals.outputTokens += step.usage.outputTokens ?? 0
      },
      prepareStep: ({ messages }) => {
        const extra: ModelMessage[] = []
        if (steerQueue?.length) {
          const note: ModelMessage = {
            role: 'user',
            content: `[Live user steering note]\n${steerQueue.splice(0).join('\n')}`,
          }
          remember(note)
          extra.push(note)
        }
        if (repeats >= 3) {
          repeats = 0
          extra.push({
            role: 'user',
            content:
              '[System guard] You made the same tool call 3 times. Change approach, or say what you have verified so far.',
          })
        }
        const trimmed = trimToolResults(messages, trimAbove)
        return extra.length > 0 || trimmed !== messages
          ? { messages: [...trimmed, ...extra] }
          : undefined
      },
    })
    for await (const part of result.fullStream) {
      if (part.type === 'reasoning-delta') onEvent?.({ type: 'thinking', delta: part.text })
      else if (part.type === 'text-delta') {
        answer += part.text
        open.text += part.text
        onEvent?.({ type: 'text', delta: part.text })
      } else if (part.type === 'tool-call') {
        inputs.set(part.toolCallId, part.input)
        open.call(part.toolCallId, part.toolName, part.input)
        const signature = `${part.toolName}:${JSON.stringify(part.input ?? {})}`
        repeats = signature === lastCall ? repeats + 1 : 1
        lastCall = signature
        onEvent?.({
          type: 'tool_start',
          callId: part.toolCallId,
          name: part.toolName,
          input: part.input,
        })
      } else if (part.type === 'tool-result') {
        const text = typeof part.output === 'string' ? part.output : JSON.stringify(part.output)
        open.result(part.toolCallId, text)
        onEvent?.({
          type: 'tool_end',
          callId: part.toolCallId,
          name: part.toolName,
          ok: true,
          summary: text.replace(/\s+/g, ' ').slice(0, 140),
        })
        for (const card of cardsFromToolResult(part.toolName, inputs.get(part.toolCallId), text)) {
          onEvent?.({ type: 'action_card', callId: part.toolCallId, card })
        }
      } else if (part.type === 'tool-error') {
        const why = redactSecrets(
          part.error instanceof Error ? part.error.message : String(part.error),
        )
        open.result(part.toolCallId, `Error: ${why}`)
        onEvent?.({
          type: 'tool_end',
          callId: part.toolCallId,
          name: part.toolName,
          ok: false,
          summary: why.slice(0, 300),
        })
      } else if (part.type === 'error') streamError = part.error
    }
  }

  try {
    await consume()
  } catch (err) {
    streamError ??= err
  }
  if (isContextLengthError(streamError) && open.messages().length === 0 && !signal?.aborted) {
    // The limit differs by model and is only known once it is hit. Finished steps are kept.
    trimAbove = Math.floor(sizeOf(modelMessages(session)) * 0.6)
    onEvent?.({
      type: 'notice',
      message: 'The conversation is longer than this model can read. Older results were left out.',
    })
    streamError = undefined
    try {
      await consume()
    } catch (err) {
      streamError ??= err
    }
  }
  const unfinished = open.messages()
  for (const m of unfinished) remember(m)
  onEvent?.({ type: 'usage', ...totals })

  if (signal?.aborted) return { answer, ...totals, stopReason: 'cancelled' }
  if (streamError) throw streamError

  const stopReason: StopReason =
    finishReason === 'length'
      ? 'length'
      : finishReason === 'content-filter'
        ? 'blocked'
        : finishReason === 'tool-calls' && steps >= maxSteps
          ? 'step_limit'
          : finishReason === 'stop'
            ? 'complete'
            : 'interrupted'
  return { answer, ...totals, stopReason }
}
