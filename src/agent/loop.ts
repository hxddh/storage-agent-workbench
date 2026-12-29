/**
 * Frontier Agent Loop powered by official Vercel AI SDK `streamText`.
 *
 * Features in ~250 clean lines:
 * - True token-by-token text & extended-thinking streaming
 * - Multi-step tool execution (`stepCountIs`) + 6 orthogonal primitives + MCP
 * - Semantic Permission Gate on every write/destructive operation
 * - Parallel subagent spawning (`spawn_agent`) with isolated context & read-only default
 * - Mid-turn steering queue (`steer()`) + Ctrl+C / AbortSignal cancellation
 * - Automatic doom-loop guard (3 identical failing tool calls -> course correction)
 * - Context compaction (`/compact`) + self-evolving skill distillation (`/learn`)
 */
import { generateText, type ModelMessage, stepCountIs, streamText, type ToolSet } from 'ai'
import { type ApprovalPrompter, PermissionGate, type SafetyMode } from '../safety/policy.js'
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
import {
  type AgentActionCard,
  type AgentUiEffect,
  extractActionCardsFromToolResult,
} from './cards.js'
import { type ResolvedModel, resolveLanguageModel } from './model.js'
import { buildSystemPrompt } from './prompt.js'

export type AgentEvent =
  | { type: 'thinking'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; callId: string; name: string; input: unknown }
  | { type: 'tool_output'; callId: string; chunk: string }
  | { type: 'tool_end'; callId: string; name: string; ok: boolean; summary: string }
  | { type: 'action_card'; callId: string; card: AgentActionCard }
  | { type: 'ui_effect'; effect: AgentUiEffect }
  | { type: 'subagent_start'; role: string; prompt: string }
  | { type: 'subagent_end'; role: string; summary: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'done'; answer: string }
  | { type: 'error'; message: string }

export interface RunTurnOptions {
  session: SessionData
  prompt: string
  cwd: string
  mode: SafetyMode
  model?: ResolvedModel
  modelSpec?: string
  maxSteps?: number
  gate?: PermissionGate
  prompter?: ApprovalPrompter
  signal?: AbortSignal
  extraTools?: ToolSet
  workbenchContext?: string
  onEvent?: (event: AgentEvent) => void
  onMutationApplied?: (info: { connectionId?: string; bucket?: string; kind: string }) => void
  steerQueue?: string[]
  isSubagent?: boolean
}

export interface RunTurnResult {
  answer: string
  inputTokens: number
  outputTokens: number
  aborted: boolean
}

const AUTO_COMPACT_CHAR_THRESHOLD = 140_000

/**
 * Split session messages strictly on a `user` turn boundary so compaction NEVER
 * orphans a `tool` result message or splits an `assistant(tool-call)` + `tool(result)` pair.
 */
export function splitSafeCompactionBoundary(
  messages: ModelMessage[],
  minKeep = 4,
): { older: ModelMessage[]; keepRecent: ModelMessage[] } {
  if (messages.length <= minKeep + 2) return { older: [], keepRecent: messages }
  const desired = Math.max(1, messages.length - minKeep)

  // Search backwards from desired cut for a clean `user` message boundary
  for (let i = desired; i >= 1; i--) {
    if (messages[i]?.role === 'user') {
      return { older: messages.slice(0, i), keepRecent: messages.slice(i) }
    }
  }
  // Fallback: search forwards for the next `user` message boundary
  for (let i = desired + 1; i < messages.length; i++) {
    if (messages[i]?.role === 'user') {
      return { older: messages.slice(0, i), keepRecent: messages.slice(i) }
    }
  }
  return { older: [], keepRecent: messages }
}

function estimateMessagesChars(messages: ModelMessage[]): number {
  let total = 0
  for (const m of messages) {
    total += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length
  }
  return total
}

export async function runAgentTurn(opts: RunTurnOptions): Promise<RunTurnResult> {
  const {
    session,
    prompt,
    cwd,
    mode,
    prompter,
    signal,
    extraTools,
    onEvent,
    steerQueue,
    isSubagent = false,
  } = opts
  const maxSteps = opts.maxSteps ?? (isSubagent ? 12 : 28)
  const resolved = opts.model ?? resolveLanguageModel(opts.modelSpec ?? session.meta.model)

  // Automatic safe context compaction on very long sessions before hitting API context limits
  if (
    !isSubagent &&
    session.messages.length >= 12 &&
    estimateMessagesChars(session.messages) > AUTO_COMPACT_CHAR_THRESHOLD
  ) {
    await compactSession(session, resolved.spec, resolved).catch(() => {})
  }

  const env = probeEnvironment(cwd)
  const skills = listSkillSummaries(cwd)
  const { globalMemory, projectContext } = loadMemory(cwd)
  const system = buildSystemPrompt({
    env,
    skills,
    globalMemory,
    projectContext,
    workbenchContext: opts.workbenchContext,
    mode,
    isSubagent,
  })

  const gate = opts.gate ?? new PermissionGate(mode, cwd, prompter)

  const handleMutationApplied = (info: {
    connectionId?: string
    bucket?: string
    kind: string
  }) => {
    opts.onMutationApplied?.(info)
    onEvent?.({
      type: 'ui_effect',
      effect: {
        kind: 'refresh_views',
        connectionId: info.connectionId,
        bucket: info.bucket,
        reason: info.kind,
      },
    })
  }

  const tools = buildCoreTools({
    cwd,
    gate,
    signal,
    isSubagent,
    extraTools,
    onBashOutput: (callId, chunk) => onEvent?.({ type: 'tool_output', callId, chunk }),
    onMutationApplied: handleMutationApplied,
    onSpawnSubagent: isSubagent
      ? undefined
      : async ({ role, prompt: subPrompt, allowWrites }) => {
          onEvent?.({ type: 'subagent_start', role, prompt: subPrompt.slice(0, 140) })
          const childSession: SessionData = {
            meta: {
              id: `sub_${Date.now().toString(36)}`,
              title: `subagent:${role}`,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              cwd,
              model: resolved.spec,
            },
            messages: [],
          }
          const childMode: SafetyMode = allowWrites ? mode : 'plan'
          try {
            const subRes = await runAgentTurn({
              session: childSession,
              prompt: subPrompt,
              cwd,
              mode: childMode,
              model: resolved,
              maxSteps: 10,
              prompter,
              signal,
              workbenchContext: opts.workbenchContext,
              onMutationApplied: handleMutationApplied,
              isSubagent: true,
            })
            onEvent?.({ type: 'subagent_end', role, summary: subRes.answer.slice(0, 180) })
            return `[subagent:${role}]\n${subRes.answer}`
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            onEvent?.({ type: 'subagent_end', role, summary: `error: ${msg.slice(0, 120)}` })
            return `[subagent:${role} error] ${msg}`
          }
        },
  })

  const userMsg: ModelMessage = { role: 'user', content: prompt }
  session.messages.push(userMsg)
  if (!isSubagent) {
    if (session.messages.length === 1 && session.meta.title === 'New Session') {
      session.meta.title = prompt.slice(0, 60)
      rewriteSession(session)
    } else {
      appendSessionMessage(session.meta.id, userMsg)
    }
  }

  let answer = ''
  let inputTokens = 0
  let outputTokens = 0
  let aborted = false
  let lastToolSig = ''
  let repeatCount = 0
  let streamError: unknown = null
  let persistedStepMessages = 0
  const toolInputs = new Map<string, unknown>()

  try {
    const result = streamText({
      model: resolved.model,
      system,
      messages: [...session.messages],
      tools,
      stopWhen: stepCountIs(maxSteps),
      abortSignal: signal,
      providerOptions: resolved.providerOptions,
      onStepFinish: (step) => {
        const stepMsgs = step.response?.messages
        if (stepMsgs && stepMsgs.length > 0) {
          for (const m of stepMsgs) {
            session.messages.push(m as ModelMessage)
            if (!isSubagent) appendSessionMessage(session.meta.id, m as ModelMessage)
            persistedStepMessages++
          }
        }
      },
      prepareStep: ({ messages }) => {
        // Inject any queued mid-turn steering notes from the human and persist to session history
        if (steerQueue && steerQueue.length > 0) {
          const notes = steerQueue.splice(0, steerQueue.length)
          const steerMsg: ModelMessage = {
            role: 'user',
            content: `[Live user steering note]\n${notes.join('\n')}`,
          }
          session.messages.push(steerMsg)
          if (!isSubagent) appendSessionMessage(session.meta.id, steerMsg)
          return {
            messages: [...messages, steerMsg],
          }
        }
        if (repeatCount >= 3) {
          repeatCount = 0
          return {
            messages: [
              ...messages,
              {
                role: 'user',
                content:
                  '[System guard] You repeated the same tool call 3 times. Change approach, inspect the error, or summarize what you have verified so far.',
              } as ModelMessage,
            ],
          }
        }
        return undefined
      },
    })

    for await (const part of result.fullStream) {
      if (part.type === 'reasoning-delta') {
        const delta =
          (part as { text?: string; delta?: string }).text ??
          (part as { delta?: string }).delta ??
          ''
        if (delta) onEvent?.({ type: 'thinking', delta })
      } else if (part.type === 'text-delta') {
        const delta =
          (part as { text?: string; delta?: string }).text ??
          (part as { delta?: string }).delta ??
          ''
        if (delta) {
          answer += delta
          onEvent?.({ type: 'text', delta })
        }
      } else if (part.type === 'tool-call') {
        const tc = part as { toolCallId: string; toolName: string; input?: unknown }
        toolInputs.set(tc.toolCallId, tc.input)
        const sig = `${tc.toolName}:${JSON.stringify(tc.input ?? {})}`
        repeatCount = sig === lastToolSig ? repeatCount + 1 : 1
        lastToolSig = sig
        onEvent?.({ type: 'tool_start', callId: tc.toolCallId, name: tc.toolName, input: tc.input })
      } else if (part.type === 'tool-result') {
        const tr = part as { toolCallId: string; toolName: string; output?: unknown }
        const raw = typeof tr.output === 'string' ? tr.output : JSON.stringify(tr.output ?? '')
        const ok = !raw.startsWith('Error:') && !/^exit_code=(?!0\b)\S+\n/.test(raw)
        onEvent?.({
          type: 'tool_end',
          callId: tr.toolCallId,
          name: tr.toolName,
          ok,
          summary: redactSecrets(raw).replace(/\s+/g, ' ').slice(0, 140),
        })
        if (ok) {
          const cards = extractActionCardsFromToolResult(
            tr.toolCallId,
            tr.toolName,
            toolInputs.get(tr.toolCallId),
            tr.output,
          )
          for (const card of cards) {
            onEvent?.({ type: 'action_card', callId: tr.toolCallId, card })
          }
        }
      } else if (part.type === 'tool-error') {
        const te = part as { toolCallId: string; toolName: string; error?: unknown }
        const msg = te.error instanceof Error ? te.error.message : String(te.error ?? 'tool error')
        onEvent?.({
          type: 'tool_end',
          callId: te.toolCallId,
          name: te.toolName,
          ok: false,
          summary: redactSecrets(msg).slice(0, 140),
        })
      } else if (part.type === 'error') {
        streamError = (part as { error?: unknown }).error ?? new Error('Stream error')
      }
    }

    if (streamError && !signal?.aborted) {
      throw streamError instanceof Error ? streamError : new Error(String(streamError))
    }

    const usage = await Promise.resolve(result.totalUsage).catch(() => null)
    if (usage) {
      inputTokens = usage.inputTokens ?? 0
      outputTokens = usage.outputTokens ?? 0
      onEvent?.({ type: 'usage', inputTokens, outputTokens })
    }

    if (persistedStepMessages === 0) {
      const steps = await Promise.resolve(result.steps).catch(() => null)
      const allStepMsgs = steps?.flatMap((st) => st.response?.messages ?? []) ?? []
      if (allStepMsgs.length > 0) {
        for (const m of allStepMsgs) {
          session.messages.push(m as ModelMessage)
          if (!isSubagent) appendSessionMessage(session.meta.id, m as ModelMessage)
        }
      } else {
        const resp = await Promise.resolve(result.response).catch(() => null)
        if (resp?.messages && resp.messages.length > 0) {
          for (const m of resp.messages) {
            session.messages.push(m as ModelMessage)
            if (!isSubagent) appendSessionMessage(session.meta.id, m as ModelMessage)
          }
        } else if (answer.trim()) {
          const assistantMsg: ModelMessage = { role: 'assistant', content: answer }
          session.messages.push(assistantMsg)
          if (!isSubagent) appendSessionMessage(session.meta.id, assistantMsg)
        }
      }
    }

    onEvent?.({ type: 'done', answer })
    return { answer, inputTokens, outputTokens, aborted }
  } catch (err) {
    if (signal?.aborted) {
      aborted = true
      onEvent?.({ type: 'done', answer: answer || '(Cancelled)' })
      return { answer, inputTokens, outputTokens, aborted: true }
    }
    const msg = err instanceof Error ? err.message : String(err)
    onEvent?.({ type: 'error', message: msg })
    throw err
  }
}

/** Semantically compact older messages in a long session while preserving recent context & tool pairs. */
export async function compactSession(
  session: SessionData,
  modelSpec?: string,
  model?: ResolvedModel,
): Promise<{ before: number; after: number }> {
  const before = session.messages.length
  const { older, keepRecent } = splitSafeCompactionBoundary(session.messages, 4)
  if (older.length === 0) return { before, after: before }
  const resolved = model ?? resolveLanguageModel(modelSpec ?? session.meta.model)

  const res = await generateText({
    model: resolved.model,
    prompt: `Compress the following object-storage investigation history into a concise, high-signal working memory summary (buckets, accounts, verified findings, open hypotheses, exact ARNs/paths, pending actions). Keep under 400 words.\n\n${JSON.stringify(older).slice(0, 40_000)}`,
  })

  session.messages = [
    { role: 'user', content: `[Compacted Session Summary]\n${res.text.trim()}` },
    ...keepRecent,
  ]
  rewriteSession(session)
  return { before, after: session.messages.length }
}
