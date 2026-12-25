/**
 * Model-agnostic LLM provider abstraction (zero external agent-framework lock-in).
 *
 * Natively supports:
 * - Anthropic Messages API (`anthropic`) — true SSE streaming, prompt caching, extended thinking
 * - OpenAI Chat Completions & compatible endpoints (`openai`, `compatible`, Ollama, vLLM, OpenRouter) — true SSE streaming & reasoning_content
 * - Google Gemini GenerateContent API (`gemini`) — true SSE (`streamGenerateContent?alt=sse`) & thought parts
 *
 * All providers automatically retry transient HTTP 429/502/503/504/529 responses with
 * jittered exponential backoff and honor `Retry-After` headers while respecting `AbortSignal`.
 */
import { randomUUID } from 'node:crypto'
import type { TokenUsage } from '../types.js'

export type LlmProviderKind = 'anthropic' | 'openai' | 'gemini' | 'compatible'

export interface LlmModelConfig {
  provider: LlmProviderKind
  modelId: string
  apiKey: string
  baseUrl?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoningEffort?: 'low' | 'medium' | 'high'
  maxRetries?: number
}

export interface LlmToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type AnthropicThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }

export interface LlmToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  /** Gemini 2.5+/3 thinking signature echoed back on multi-turn tool loops. */
  thoughtSignature?: string
  /** Set when the model emitted malformed JSON tool arguments instead of executing silently with `{}`. */
  parseError?: string
}

export type LlmMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant'
      content: string
      toolCalls?: LlmToolCall[]
      thought?: string
      thinkingBlocks?: AnthropicThinkingBlock[]
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean }

export interface LlmCompletion {
  text: string
  thought?: string
  thinkingBlocks?: AnthropicThinkingBlock[]
  toolCalls: LlmToolCall[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens'
  usage: TokenUsage
}

export interface LlmCompleteParams {
  systemPrompt: string
  messages: LlmMessage[]
  tools: LlmToolSchema[]
  signal?: AbortSignal
  /** Optional real-time token streaming callback. */
  onTextDelta?: (delta: string) => void
  /** Optional real-time thinking/reasoning streaming callback. */
  onThoughtDelta?: (delta: string) => void
}

export interface LlmClient {
  readonly modelId?: string
  complete(params: LlmCompleteParams): Promise<LlmCompletion>
}

export function createLlmClient(config: LlmModelConfig): LlmClient {
  switch (config.provider) {
    case 'anthropic':
      return new AnthropicClient(config)
    case 'gemini':
      return new GeminiClient(config)
    case 'openai':
    case 'compatible':
      return new OpenAiCompatibleClient(config)
  }
}

/**
 * Ordered Multi-Model Failover Client.
 * Tries primary client first; on non-abort provider failure before any streamed delta is emitted
 * (429/5xx/overloaded/network), seamlessly falls back to the next configured model in order.
 */
export function createFailoverLlmClient(
  clients: LlmClient[],
  onFailover?: (fromModel: string, toModel: string, error: string) => void,
): LlmClient {
  if (clients.length === 0) throw new Error('createFailoverLlmClient requires at least one client.')
  if (clients.length === 1) return clients[0]!

  let activeModelId = clients[0]?.modelId

  return {
    get modelId() {
      return activeModelId
    },
    async complete(params: LlmCompleteParams): Promise<LlmCompletion> {
      let lastErr: unknown
      for (let i = 0; i < clients.length; i++) {
        const client = clients[i]!
        let emittedDelta = false
        const wrappedParams: LlmCompleteParams = {
          ...params,
          ...(params.onTextDelta
            ? {
                onTextDelta: (delta: string) => {
                  emittedDelta = true
                  params.onTextDelta?.(delta)
                },
              }
            : {}),
          ...(params.onThoughtDelta
            ? {
                onThoughtDelta: (delta: string) => {
                  emittedDelta = true
                  params.onThoughtDelta?.(delta)
                },
              }
            : {}),
        }
        try {
          const result = await client.complete(wrappedParams)
          if (client.modelId) activeModelId = client.modelId
          return result
        } catch (err) {
          // Never fail over if aborted or if partial tokens were already streamed to the caller
          if (params.signal?.aborted || emittedDelta) throw err
          lastErr = err
          const next = clients[i + 1]
          if (next) {
            onFailover?.(
              client.modelId ?? `model-${i}`,
              next.modelId ?? `model-${i + 1}`,
              err instanceof Error ? err.message : String(err),
            )
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
    },
  }
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 529])

function parseRetryAfterMs(raw: string | null): number | null {
  if (!raw) return null
  const sec = Number(raw)
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(15_000, Math.max(50, Math.round(sec * 1000)))
  }
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now()
    if (delta >= 0) return Math.min(15_000, Math.max(50, delta))
  }
  return null
}

function parseToolArgsJson(raw: string): {
  arguments: Record<string, unknown>
  parseError?: string
} {
  if (!raw?.trim()) return { arguments: {} }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { arguments: parsed as Record<string, unknown> }
    }
    return {
      arguments: {},
      parseError: `Tool arguments must be a JSON object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}.`,
    }
  } catch (err) {
    return {
      arguments: {},
      parseError: `Malformed tool JSON arguments: ${err instanceof Error ? err.message : String(err)} (raw: ${raw.slice(0, 160)})`,
    }
  }
}

async function fetchWithRetry(url: string, init: RequestInit, maxRetries = 3): Promise<Response> {
  let attempt = 0
  while (true) {
    let res: Response
    try {
      res = await fetch(url, init)
    } catch (err) {
      if (init.signal?.aborted || attempt >= maxRetries) {
        throw err
      }
      attempt += 1
      const delayMs = Math.min(8000, 300 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150))
      await sleepAbortable(delayMs, init.signal ?? undefined)
      continue
    }
    if (!RETRYABLE_STATUS.has(res.status) || attempt >= maxRetries) {
      return res
    }
    attempt += 1
    const delayMs =
      parseRetryAfterMs(res.headers.get('retry-after')) ??
      Math.min(8000, 300 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150))
    // Drain body so connection can be reused cleanly
    try {
      await res.text()
    } catch {
      // ignore drain errors
    }
    await sleepAbortable(delayMs, init.signal ?? undefined)
  }
}

async function* iterateSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const dataLines = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
        if (dataLines.length > 0) {
          yield dataLines.join('\n')
        }
      }
    }
    if (buffer.trim()) {
      const dataLines = buffer
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
      if (dataLines.length > 0) yield dataLines.join('\n')
    }
  } finally {
    reader.releaseLock()
  }
}

class AnthropicClient implements LlmClient {
  readonly modelId: string

  constructor(private readonly cfg: LlmModelConfig) {
    this.modelId = cfg.modelId
  }

  async complete(params: LlmCompleteParams): Promise<LlmCompletion> {
    const base = (this.cfg.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')
    const messages = toAnthropicMessages(params.messages)
    // Place prompt cache breakpoint on the latest user turn (including latest tool_result batch)
    if (messages.length >= 2) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i] as { role?: string; content?: Array<Record<string, unknown>> }
        if (m.role === 'user' && Array.isArray(m.content) && m.content.length > 0) {
          const lastBlock = m.content[m.content.length - 1]!
          lastBlock.cache_control = { type: 'ephemeral' }
          break
        }
      }
    }
    const wantStream = Boolean(params.onTextDelta || params.onThoughtDelta)
    const rawThinkingBudget =
      this.cfg.reasoningEffort === 'high'
        ? 8192
        : this.cfg.reasoningEffort === 'medium'
          ? 4096
          : this.cfg.reasoningEffort === 'low'
            ? 2048
            : 0
    // Cross-provider failover safety: Anthropic rejects `thinking` with HTTP 400 if an assistant
    // turn in the active tool loop lacks `thinking` / `redacted_thinking` blocks.
    let historyHasUnsignedAssistant = false
    for (let i = params.messages.length - 1; i >= 0; i--) {
      const m = params.messages[i]!
      if (m.role === 'user') break
      if (m.role === 'assistant' && (!m.thinkingBlocks || m.thinkingBlocks.length === 0)) {
        historyHasUnsignedAssistant = true
        break
      }
    }
    const thinkingBudget = historyHasUnsignedAssistant ? 0 : rawThinkingBudget
    const maxTokens = Math.max(
      this.cfg.maxOutputTokens ?? 8192,
      thinkingBudget ? thinkingBudget + 4096 : 8192,
    )
    const body: Record<string, unknown> = {
      model: this.cfg.modelId,
      max_tokens: maxTokens,
      system: [{ type: 'text', text: params.systemPrompt, cache_control: { type: 'ephemeral' } }],
      messages,
      ...(thinkingBudget ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
      ...(params.tools.length
        ? {
            tools: params.tools.map((t, idx) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
              ...(idx === params.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
            })),
          }
        : {}),
      ...(wantStream ? { stream: true } : {}),
    }

    const res = await fetchWithRetry(
      `${base}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.cfg.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: params.signal,
      },
      this.cfg.maxRetries ?? 3,
    )

    if (!res.ok) {
      throw new Error(`Anthropic API error (${res.status}): ${(await res.text()).slice(0, 400)}`)
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (wantStream && contentType.includes('text/event-stream') && res.body) {
      return this.parseAnthropicStream(res.body, params)
    }

    const data = (await res.json()) as {
      content?: Array<{
        type: string
        text?: string
        thinking?: string
        signature?: string
        data?: string
        id?: string
        name?: string
        input?: Record<string, unknown>
      }>
      stop_reason?: string
      usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
      }
    }

    const texts: string[] = []
    const thoughts: string[] = []
    const thinkingBlocks: AnthropicThinkingBlock[] = []
    const toolCalls: LlmToolCall[] = []

    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) {
        texts.push(block.text)
        params.onTextDelta?.(block.text)
      } else if (block.type === 'thinking') {
        if (block.thinking) {
          thoughts.push(block.thinking)
          params.onThoughtDelta?.(block.thinking)
        }
        if (block.signature) {
          thinkingBlocks.push({
            type: 'thinking',
            thinking: block.thinking ?? '',
            signature: block.signature,
          })
        }
      } else if (block.type === 'redacted_thinking' && block.data) {
        thinkingBlocks.push({ type: 'redacted_thinking', data: block.data })
      } else if (block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input ?? {} })
      }
    }

    const cacheRead = data.usage?.cache_read_input_tokens ?? 0
    const cacheCreation = data.usage?.cache_creation_input_tokens ?? 0
    const totalInput = (data.usage?.input_tokens ?? 0) + cacheRead + cacheCreation

    return {
      text: texts.join('\n'),
      ...(thoughts.length ? { thought: thoughts.join('\n') } : {}),
      ...(thinkingBlocks.length ? { thinkingBlocks } : {}),
      toolCalls,
      stopReason:
        data.stop_reason === 'tool_use' || toolCalls.length > 0
          ? 'tool_use'
          : data.stop_reason === 'max_tokens'
            ? 'max_tokens'
            : 'end_turn',
      usage: {
        inputTokens: totalInput,
        outputTokens: data.usage?.output_tokens ?? 0,
        cacheReadTokens: cacheRead,
      },
    }
  }

  private async parseAnthropicStream(
    body: ReadableStream<Uint8Array>,
    params: LlmCompleteParams,
  ): Promise<LlmCompletion> {
    let text = ''
    let thought = ''
    const blocks = new Map<
      number,
      {
        type: string
        id?: string
        name?: string
        jsonArgs: string
        thinking: string
        signature: string
        data?: string
      }
    >()
    let stopReasonRaw = 'end_turn'
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }

    for await (const raw of iterateSseData(body)) {
      if (!raw || raw === '[DONE]') continue
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(raw) as Record<string, unknown>
      } catch {
        continue
      }
      const evType = ev.type
      if (evType === 'error') {
        const errObj = ev.error as { type?: string; message?: string } | undefined
        throw new Error(
          `Anthropic stream error (${errObj?.type ?? 'unknown'}): ${errObj?.message ?? raw.slice(0, 300)}`,
        )
      }
      if (evType === 'message_start') {
        const msg = ev.message as {
          usage?: {
            input_tokens?: number
            cache_read_input_tokens?: number
            cache_creation_input_tokens?: number
          }
        }
        const cacheRead = msg?.usage?.cache_read_input_tokens ?? 0
        const cacheCreation = msg?.usage?.cache_creation_input_tokens ?? 0
        usage.inputTokens += (msg?.usage?.input_tokens ?? 0) + cacheRead + cacheCreation
        usage.cacheReadTokens += cacheRead
      } else if (evType === 'content_block_start') {
        const idx = Number(ev.index ?? 0)
        const cb = ev.content_block as
          | {
              type?: string
              id?: string
              name?: string
              text?: string
              thinking?: string
              signature?: string
              data?: string
            }
          | undefined
        blocks.set(idx, {
          type: cb?.type ?? 'text',
          id: cb?.id,
          name: cb?.name,
          jsonArgs: '',
          thinking: cb?.thinking ?? '',
          signature: cb?.signature ?? '',
          data: cb?.data,
        })
        if (cb?.type === 'text' && cb.text) {
          text += cb.text
          params.onTextDelta?.(cb.text)
        } else if (cb?.type === 'thinking' && cb.thinking) {
          thought += cb.thinking
          params.onThoughtDelta?.(cb.thinking)
        }
      } else if (evType === 'content_block_delta') {
        const idx = Number(ev.index ?? 0)
        const delta = ev.delta as {
          type?: string
          text?: string
          thinking?: string
          signature?: string
          partial_json?: string
        }
        if (delta?.type === 'text_delta' && delta.text) {
          text += delta.text
          params.onTextDelta?.(delta.text)
        } else if (delta?.type === 'thinking_delta' && delta.thinking) {
          thought += delta.thinking
          const blk = blocks.get(idx)
          if (blk) blk.thinking += delta.thinking
          params.onThoughtDelta?.(delta.thinking)
        } else if (delta?.type === 'signature_delta' && delta.signature) {
          const blk = blocks.get(idx)
          if (blk) blk.signature += delta.signature
        } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
          const blk = blocks.get(idx)
          if (blk) blk.jsonArgs += delta.partial_json
        }
      } else if (evType === 'message_delta') {
        const d = ev.delta as { stop_reason?: string } | undefined
        if (d?.stop_reason) stopReasonRaw = d.stop_reason
        const u = ev.usage as { output_tokens?: number } | undefined
        if (u?.output_tokens) usage.outputTokens = u.output_tokens
      }
    }

    const thinkingBlocks: AnthropicThinkingBlock[] = []
    const toolCalls: LlmToolCall[] = []
    const orderedBlocks = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b)
    for (const blk of orderedBlocks) {
      if (blk.type === 'thinking' && blk.signature) {
        thinkingBlocks.push({
          type: 'thinking',
          thinking: blk.thinking,
          signature: blk.signature,
        })
      } else if (blk.type === 'redacted_thinking' && blk.data) {
        thinkingBlocks.push({ type: 'redacted_thinking', data: blk.data })
      } else if (blk.type === 'tool_use' && blk.id && blk.name) {
        const parsed = parseToolArgsJson(blk.jsonArgs)
        toolCalls.push({
          id: blk.id,
          name: blk.name,
          arguments: parsed.arguments,
          ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
        })
      }
    }

    return {
      text,
      ...(thought ? { thought } : {}),
      ...(thinkingBlocks.length ? { thinkingBlocks } : {}),
      toolCalls,
      stopReason:
        stopReasonRaw === 'tool_use' || toolCalls.length > 0
          ? 'tool_use'
          : stopReasonRaw === 'max_tokens'
            ? 'max_tokens'
            : 'end_turn',
      usage,
    }
  }
}

class OpenAiCompatibleClient implements LlmClient {
  readonly modelId: string

  constructor(private readonly cfg: LlmModelConfig) {
    this.modelId = cfg.modelId
  }

  async complete(params: LlmCompleteParams): Promise<LlmCompletion> {
    const base = (this.cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')
    const wantStream = Boolean(params.onTextDelta || params.onThoughtDelta)
    const messages: unknown[] = [{ role: 'system', content: params.systemPrompt }]

    for (const m of params.messages) {
      if (m.role === 'user') {
        messages.push({ role: 'user', content: m.content })
      } else if (m.role === 'assistant') {
        const hasTools = Boolean(m.toolCalls?.length)
        messages.push({
          role: 'assistant',
          content: hasTools ? m.content || null : (m.content ?? ''),
          ...(hasTools
            ? {
                tool_calls: m.toolCalls!.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                })),
              }
            : {}),
        })
      } else if (m.role === 'tool') {
        messages.push({
          role: 'tool',
          tool_call_id: m.toolCallId,
          content: m.content,
        })
      }
    }

    const isOfficialOpenAi = this.cfg.provider === 'openai'
    const useCompletionTokens =
      isOfficialOpenAi &&
      (Boolean(this.cfg.reasoningEffort) || /^(o[134]|gpt-5)/i.test(this.cfg.modelId))
    const body: Record<string, unknown> = {
      model: this.cfg.modelId,
      ...(useCompletionTokens
        ? { max_completion_tokens: this.cfg.maxOutputTokens ?? 8192 }
        : { max_tokens: this.cfg.maxOutputTokens ?? 8192 }),
      messages,
      ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
      ...(wantStream
        ? isOfficialOpenAi
          ? { stream: true, stream_options: { include_usage: true } }
          : { stream: true }
        : {}),
      ...(params.tools.length
        ? {
            tools: params.tools.map((t) => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              },
            })),
          }
        : {}),
    }

    const res = await fetchWithRetry(
      `${base}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: params.signal,
      },
      this.cfg.maxRetries ?? 3,
    )

    if (!res.ok) {
      throw new Error(
        `OpenAI-compatible API error (${res.status}): ${(await res.text()).slice(0, 400)}`,
      )
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (wantStream && contentType.includes('text/event-stream') && res.body) {
      return this.parseOpenAiStream(res.body, params)
    }

    const data = (await res.json()) as {
      choices?: Array<{
        finish_reason?: string
        message?: {
          content?: string | null
          reasoning_content?: string | null
          reasoning?: string | null
          tool_calls?: Array<{
            id: string
            function?: { name: string; arguments: string }
          }>
        }
      }>
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        prompt_tokens_details?: { cached_tokens?: number }
      }
    }

    const choice = data.choices?.[0]
    const msg = choice?.message
    const reasoning = msg?.reasoning_content || msg?.reasoning || undefined
    if (reasoning) params.onThoughtDelta?.(reasoning)
    if (msg?.content) params.onTextDelta?.(msg.content)

    const toolCalls: LlmToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
      const parsed = parseToolArgsJson(tc.function?.arguments || '')
      return {
        id: tc.id || `call_${randomUUID().slice(0, 8)}`,
        name: tc.function?.name ?? '',
        arguments: parsed.arguments,
        ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
      }
    })

    return {
      text: msg?.content ?? '',
      ...(reasoning ? { thought: reasoning } : {}),
      toolCalls,
      stopReason:
        toolCalls.length > 0
          ? 'tool_use'
          : choice?.finish_reason === 'length'
            ? 'max_tokens'
            : 'end_turn',
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
        cacheReadTokens: data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      },
    }
  }

  private async parseOpenAiStream(
    body: ReadableStream<Uint8Array>,
    params: LlmCompleteParams,
  ): Promise<LlmCompletion> {
    let text = ''
    let thought = ''
    let finishReason = 'stop'
    const tcMap = new Map<string, { order: number; id: string; name: string; args: string }>()
    let nextOrder = 0
    let lastTcKey: string | null = null
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }

    for await (const raw of iterateSseData(body)) {
      if (!raw || raw === '[DONE]') continue
      let chunk: {
        error?: { message?: string; type?: string; code?: string }
        choices?: Array<{
          finish_reason?: string | null
          delta?: {
            content?: string | null
            reasoning_content?: string | null
            reasoning?: string | null
            tool_calls?: Array<{
              index?: number
              id?: string
              function?: { name?: string; arguments?: string }
            }>
          }
        }>
        usage?: {
          prompt_tokens?: number
          completion_tokens?: number
          prompt_tokens_details?: { cached_tokens?: number }
        }
      }
      try {
        chunk = JSON.parse(raw)
      } catch {
        continue
      }
      if (chunk.error) {
        throw new Error(
          `OpenAI-compatible stream error (${chunk.error.type ?? chunk.error.code ?? 'error'}): ${chunk.error.message ?? raw.slice(0, 300)}`,
        )
      }
      if (chunk.usage) {
        usage.inputTokens = chunk.usage.prompt_tokens ?? usage.inputTokens
        usage.outputTokens = chunk.usage.completion_tokens ?? usage.outputTokens
        usage.cacheReadTokens =
          chunk.usage.prompt_tokens_details?.cached_tokens ?? usage.cacheReadTokens
      }
      const choice = chunk.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason
      const d = choice.delta
      const reasonDelta = d?.reasoning_content || d?.reasoning
      if (reasonDelta) {
        thought += reasonDelta
        params.onThoughtDelta?.(reasonDelta)
      }
      if (d?.content) {
        text += d.content
        params.onTextDelta?.(d.content)
      }
      for (const tc of d?.tool_calls ?? []) {
        const key: string =
          tc.index !== undefined
            ? `idx:${tc.index}`
            : tc.id
              ? `id:${tc.id}`
              : (lastTcKey ?? 'idx:0')
        lastTcKey = key
        const cur = tcMap.get(key) ?? {
          order: tc.index ?? nextOrder++,
          id: tc.id || `call_${randomUUID().slice(0, 8)}`,
          name: '',
          args: '',
        }
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (tc.function?.arguments) cur.args += tc.function.arguments
        tcMap.set(key, cur)
      }
    }

    const toolCalls: LlmToolCall[] = [...tcMap.values()]
      .sort((a, b) => a.order - b.order)
      .map((tc) => {
        const parsed = parseToolArgsJson(tc.args)
        return {
          id: tc.id,
          name: tc.name,
          arguments: parsed.arguments,
          ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
        }
      })

    return {
      text,
      ...(thought ? { thought } : {}),
      toolCalls,
      stopReason:
        toolCalls.length > 0 ? 'tool_use' : finishReason === 'length' ? 'max_tokens' : 'end_turn',
      usage,
    }
  }
}

const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$defs',
  'definitions',
  'additionalProperties',
  'oneOf',
  'anyOf',
  'allOf',
  'default',
  'const',
  'title',
  'examples',
])

/**
 * Recursively sanitize JSON Schema objects for Gemini's OpenAPI-subset `parameters` validator:
 * - Strips unsupported JSON Schema keywords (`$schema`, `additionalProperties`, `oneOf`, `anyOf`, `allOf`, `$defs`, `default`, `const`)
 * - Collapses union `type: ['string', 'null']` to the primary non-null type
 * - Ensures every `{ type: 'object' }` has non-empty `properties` (Gemini rejects empty OBJECT schemas with HTTP 400)
 */
export function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema)) {
    if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(k)) continue
    if (k === 'type' && Array.isArray(v)) {
      const nonNull = v.find((t) => String(t).toLowerCase() !== 'null')
      out[k] = typeof nonNull === 'string' ? nonNull : 'string'
    } else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props: Record<string, unknown> = {}
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] =
          pv && typeof pv === 'object' && !Array.isArray(pv)
            ? sanitizeGeminiSchema(pv as Record<string, unknown>)
            : pv
      }
      out[k] = props
    } else if (k === 'items' && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeGeminiSchema(v as Record<string, unknown>)
    } else {
      out[k] = v
    }
  }
  if (!out.type && (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf))) {
    const branches = (schema.anyOf ?? schema.oneOf) as Array<Record<string, unknown>>
    const first = branches.find((b) => b && typeof b === 'object' && b.type && b.type !== 'null')
    out.type = typeof first?.type === 'string' ? first.type : 'string'
  }
  if (
    String(out.type ?? '').toLowerCase() === 'object' &&
    (!out.properties || Object.keys(out.properties as Record<string, unknown>).length === 0)
  ) {
    out.properties = {
      _value: { type: 'string', description: 'Dynamic JSON field value (pass arbitrary fields).' },
    }
  }
  return out
}

class GeminiClient implements LlmClient {
  readonly modelId: string

  constructor(private readonly cfg: LlmModelConfig) {
    this.modelId = cfg.modelId
  }

  async complete(params: LlmCompleteParams): Promise<LlmCompletion> {
    const base = (this.cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(
      /\/+$/,
      '',
    )
    const wantStream = Boolean(params.onTextDelta || params.onThoughtDelta)
    const contents = toGeminiContents(params.messages)

    const endpoint = wantStream
      ? `${base}/models/${encodeURIComponent(this.cfg.modelId)}:streamGenerateContent?alt=sse`
      : `${base}/models/${encodeURIComponent(this.cfg.modelId)}:generateContent`

    const supportsThinking = /(?:gemini-(?:2\.5|3)|thinking)/i.test(this.cfg.modelId)
    const thinkingBudget =
      this.cfg.reasoningEffort && supportsThinking
        ? this.cfg.reasoningEffort === 'high'
          ? 8192
          : this.cfg.reasoningEffort === 'medium'
            ? 4096
            : 1024
        : 0
    const maxOutputTokens = Math.max(
      this.cfg.maxOutputTokens ?? 8192,
      thinkingBudget ? thinkingBudget + 4096 : 8192,
    )

    const res = await fetchWithRetry(
      endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.cfg.apiKey ? { 'x-goog-api-key': this.cfg.apiKey } : {}),
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: params.systemPrompt }] },
          contents,
          ...(params.tools.length
            ? {
                tools: [
                  {
                    functionDeclarations: params.tools.map((t) => ({
                      name: t.name,
                      description: t.description,
                      parameters: sanitizeGeminiSchema(t.parameters),
                    })),
                  },
                ],
              }
            : {}),
          generationConfig: {
            maxOutputTokens,
            ...(thinkingBudget
              ? {
                  thinkingConfig: {
                    includeThoughts: true,
                    thinkingBudget,
                  },
                }
              : {}),
          },
        }),
        signal: params.signal,
      },
      this.cfg.maxRetries ?? 3,
    )

    if (!res.ok) {
      throw new Error(`Gemini API error (${res.status}): ${(await res.text()).slice(0, 400)}`)
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (wantStream && contentType.includes('text/event-stream') && res.body) {
      let text = ''
      let thought = ''
      const toolCalls: LlmToolCall[] = []
      let finishReason = 'STOP'
      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
      let idx = 0

      for await (const raw of iterateSseData(res.body)) {
        if (!raw || raw === '[DONE]') continue
        let data: {
          error?: { code?: number; message?: string; status?: string }
          candidates?: Array<{
            finishReason?: string
            content?: {
              parts?: Array<{
                text?: string
                thought?: boolean
                thoughtSignature?: string
                functionCall?: { name: string; args?: Record<string, unknown> }
              }>
            }
          }>
          usageMetadata?: {
            promptTokenCount?: number
            candidatesTokenCount?: number
            cachedContentTokenCount?: number
          }
        }
        try {
          data = JSON.parse(raw)
        } catch {
          continue
        }
        if (data.error) {
          throw new Error(
            `Gemini stream error (${data.error.status ?? data.error.code ?? 'error'}): ${data.error.message ?? raw.slice(0, 300)}`,
          )
        }
        if (data.usageMetadata) {
          usage.inputTokens = data.usageMetadata.promptTokenCount ?? usage.inputTokens
          usage.outputTokens = data.usageMetadata.candidatesTokenCount ?? usage.outputTokens
          usage.cacheReadTokens =
            data.usageMetadata.cachedContentTokenCount ?? usage.cacheReadTokens
        }
        const cand = data.candidates?.[0]
        if (cand?.finishReason) finishReason = cand.finishReason
        for (const p of cand?.content?.parts ?? []) {
          if (p.text && p.thought) {
            thought += p.text
            params.onThoughtDelta?.(p.text)
          } else if (p.text) {
            text += p.text
            params.onTextDelta?.(p.text)
          }
          if (p.functionCall) {
            toolCalls.push({
              id: `gem_${randomUUID().slice(0, 8)}_${++idx}`,
              name: p.functionCall.name,
              arguments: p.functionCall.args ?? {},
              ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
            })
          }
        }
      }

      return {
        text,
        ...(thought ? { thought } : {}),
        toolCalls,
        stopReason:
          toolCalls.length > 0
            ? 'tool_use'
            : finishReason === 'MAX_TOKENS'
              ? 'max_tokens'
              : 'end_turn',
        usage,
      }
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string
        content?: {
          parts?: Array<{
            text?: string
            thought?: boolean
            thoughtSignature?: string
            functionCall?: { name: string; args?: Record<string, unknown> }
          }>
        }
      }>
      usageMetadata?: {
        promptTokenCount?: number
        candidatesTokenCount?: number
        cachedContentTokenCount?: number
      }
    }

    const parts = data.candidates?.[0]?.content?.parts ?? []
    const texts: string[] = []
    const thoughts: string[] = []
    const toolCalls: LlmToolCall[] = []
    let idx = 0
    for (const p of parts) {
      if (p.text && p.thought) {
        thoughts.push(p.text)
        params.onThoughtDelta?.(p.text)
      } else if (p.text) {
        texts.push(p.text)
        params.onTextDelta?.(p.text)
      }
      if (p.functionCall) {
        toolCalls.push({
          id: `gem_${randomUUID().slice(0, 8)}_${++idx}`,
          name: p.functionCall.name,
          arguments: p.functionCall.args ?? {},
          ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
        })
      }
    }

    return {
      text: texts.join('\n'),
      ...(thoughts.length ? { thought: thoughts.join('\n') } : {}),
      toolCalls,
      stopReason:
        toolCalls.length > 0
          ? 'tool_use'
          : data.candidates?.[0]?.finishReason === 'MAX_TOKENS'
            ? 'max_tokens'
            : 'end_turn',
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
        cacheReadTokens: data.usageMetadata?.cachedContentTokenCount ?? 0,
      },
    }
  }
}

/**
 * Convert canonical conversation history to Gemini `contents[]`, strictly merging consecutive
 * `tool` functionResponse turns and consecutive `user` turns into a single `role: "user"` entry
 * so parallel tool calls and live steering never trigger Gemini HTTP 400 turn-parity errors.
 */
export function toGeminiContents(
  messages: LlmMessage[],
): Array<{ role: 'user' | 'model'; parts: unknown[] }> {
  const contents: Array<{ role: 'user' | 'model'; parts: unknown[] }> = []
  const pushPart = (role: 'user' | 'model', parts: unknown[]) => {
    if (parts.length === 0) return
    const prev = contents.at(-1)
    if (prev && prev.role === role) {
      prev.parts.push(...parts)
    } else {
      contents.push({ role, parts: [...parts] })
    }
  }
  for (const m of messages) {
    if (m.role === 'user') {
      pushPart('user', [{ text: m.content }])
    } else if (m.role === 'assistant') {
      const parts: unknown[] = []
      if (m.content) parts.push({ text: m.content })
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          functionCall: { name: tc.name, args: tc.arguments },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        })
      }
      pushPart('model', parts.length > 0 ? parts : [{ text: '' }])
    } else if (m.role === 'tool') {
      pushPart('user', [
        {
          functionResponse: {
            name: m.name,
            response: { result: m.content, isError: Boolean(m.isError) },
          },
        },
      ])
    }
  }
  return contents
}

/**
 * Convert canonical conversation history to Anthropic `messages[]`, strictly merging consecutive
 * `user` messages (including `tool_result` + live operator steering updates) into a single
 * content-block array and preserving Anthropic thinking/redacted_thinking signatures before tool_use.
 */
export function toAnthropicMessages(
  messages: LlmMessage[],
): Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> {
  const out: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = []
  const pushBlocks = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return
    const prev = out.at(-1)
    if (prev && prev.role === role) {
      prev.content.push(...blocks)
    } else {
      out.push({ role, content: [...blocks] })
    }
  }
  for (const m of messages) {
    if (m.role === 'user') {
      pushBlocks('user', [{ type: 'text', text: m.content || '(empty)' }])
    } else if (m.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = []
      for (const tb of m.thinkingBlocks ?? []) {
        blocks.push(tb)
      }
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments })
      }
      if (blocks.length > 0) pushBlocks('assistant', blocks)
    } else if (m.role === 'tool') {
      pushBlocks('user', [
        {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: m.content,
          ...(m.isError ? { is_error: true } : {}),
        },
      ])
    }
  }
  return out
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
