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

export interface LlmToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export type LlmMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[]; thought?: string }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean }

export interface LlmCompletion {
  text: string
  thought?: string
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
 * Tries primary client first; on non-abort provider failure (429/5xx/overloaded/network),
 * seamlessly falls back to the next configured model in order.
 */
export function createFailoverLlmClient(
  clients: LlmClient[],
  onFailover?: (fromModel: string, toModel: string, error: string) => void,
): LlmClient {
  if (clients.length === 0) throw new Error('createFailoverLlmClient requires at least one client.')
  if (clients.length === 1) return clients[0]!

  return {
    get modelId() {
      return clients[0]?.modelId
    },
    async complete(params: LlmCompleteParams): Promise<LlmCompletion> {
      let lastErr: unknown
      for (let i = 0; i < clients.length; i++) {
        const client = clients[i]!
        try {
          return await client.complete(params)
        } catch (err) {
          if (params.signal?.aborted) throw err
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

const RETRYABLE_STATUS = new Set([429, 502, 503, 504, 529])

async function fetchWithRetry(url: string, init: RequestInit, maxRetries = 3): Promise<Response> {
  let attempt = 0
  while (true) {
    const res = await fetch(url, init)
    if (!RETRYABLE_STATUS.has(res.status) || attempt >= maxRetries) {
      return res
    }
    attempt += 1
    const retryAfterRaw = res.headers.get('retry-after')
    let delayMs = Math.min(8000, 300 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150))
    if (retryAfterRaw) {
      const sec = Number(retryAfterRaw)
      if (Number.isFinite(sec) && sec >= 0) {
        delayMs = Math.min(15_000, Math.max(50, Math.round(sec * 1000)))
      }
    }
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
    // Add prompt cache breakpoint on the second-to-last user turn when history grows
    if (messages.length >= 3) {
      for (let i = messages.length - 2; i >= 0; i--) {
        const m = messages[i] as { role?: string; content?: Array<Record<string, unknown>> }
        if (m.role === 'user' && Array.isArray(m.content) && m.content.length > 0) {
          const lastBlock = m.content[m.content.length - 1]!
          lastBlock.cache_control = { type: 'ephemeral' }
          break
        }
      }
    }
    const wantStream = Boolean(params.onTextDelta || params.onThoughtDelta)
    const thinkingBudget =
      this.cfg.reasoningEffort === 'high'
        ? 8192
        : this.cfg.reasoningEffort === 'medium'
          ? 4096
          : this.cfg.reasoningEffort === 'low'
            ? 2048
            : 0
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
        id?: string
        name?: string
        input?: Record<string, unknown>
      }>
      stop_reason?: string
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
    }

    const texts: string[] = []
    const thoughts: string[] = []
    const toolCalls: LlmToolCall[] = []

    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) {
        texts.push(block.text)
        params.onTextDelta?.(block.text)
      } else if (block.type === 'thinking' && block.thinking) {
        thoughts.push(block.thinking)
        params.onThoughtDelta?.(block.thinking)
      } else if (block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input ?? {} })
      }
    }

    return {
      text: texts.join('\n'),
      ...(thoughts.length ? { thought: thoughts.join('\n') } : {}),
      toolCalls,
      stopReason:
        data.stop_reason === 'tool_use' || toolCalls.length > 0
          ? 'tool_use'
          : data.stop_reason === 'max_tokens'
            ? 'max_tokens'
            : 'end_turn',
      usage: {
        inputTokens: data.usage?.input_tokens ?? 0,
        outputTokens: data.usage?.output_tokens ?? 0,
        cacheReadTokens: data.usage?.cache_read_input_tokens ?? 0,
      },
    }
  }

  private async parseAnthropicStream(
    body: ReadableStream<Uint8Array>,
    params: LlmCompleteParams,
  ): Promise<LlmCompletion> {
    let text = ''
    let thought = ''
    const blocks = new Map<number, { type: string; id?: string; name?: string; jsonArgs: string }>()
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
      if (evType === 'message_start') {
        const msg = ev.message as {
          usage?: { input_tokens?: number; cache_read_input_tokens?: number }
        }
        usage.inputTokens += msg?.usage?.input_tokens ?? 0
        usage.cacheReadTokens += msg?.usage?.cache_read_input_tokens ?? 0
      } else if (evType === 'content_block_start') {
        const idx = Number(ev.index ?? 0)
        const cb = ev.content_block as { type?: string; id?: string; name?: string } | undefined
        blocks.set(idx, {
          type: cb?.type ?? 'text',
          id: cb?.id,
          name: cb?.name,
          jsonArgs: '',
        })
      } else if (evType === 'content_block_delta') {
        const idx = Number(ev.index ?? 0)
        const delta = ev.delta as {
          type?: string
          text?: string
          thinking?: string
          partial_json?: string
        }
        if (delta?.type === 'text_delta' && delta.text) {
          text += delta.text
          params.onTextDelta?.(delta.text)
        } else if (delta?.type === 'thinking_delta' && delta.thinking) {
          thought += delta.thinking
          params.onThoughtDelta?.(delta.thinking)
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

    const toolCalls: LlmToolCall[] = []
    for (const blk of blocks.values()) {
      if (blk.type === 'tool_use' && blk.id && blk.name) {
        let parsed: Record<string, unknown> = {}
        try {
          parsed = blk.jsonArgs ? (JSON.parse(blk.jsonArgs) as Record<string, unknown>) : {}
        } catch {
          parsed = {}
        }
        toolCalls.push({ id: blk.id, name: blk.name, arguments: parsed })
      }
    }

    return {
      text,
      ...(thought ? { thought } : {}),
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
        messages.push({
          role: 'assistant',
          content: m.content || null,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((tc) => ({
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

    const body: Record<string, unknown> = {
      model: this.cfg.modelId,
      max_tokens: this.cfg.maxOutputTokens ?? 8192,
      messages,
      ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
      ...(wantStream ? { stream: true, stream_options: { include_usage: true } } : {}),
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
    if (msg?.reasoning_content) params.onThoughtDelta?.(msg.reasoning_content)
    if (msg?.content) params.onTextDelta?.(msg.content)

    const toolCalls: LlmToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(tc.function?.arguments || '{}') as Record<string, unknown>
      } catch {
        parsed = {}
      }
      return {
        id: tc.id,
        name: tc.function?.name ?? '',
        arguments: parsed,
      }
    })

    return {
      text: msg?.content ?? '',
      ...(msg?.reasoning_content ? { thought: msg.reasoning_content } : {}),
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
    const tcMap = new Map<number, { id: string; name: string; args: string }>()
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }

    for await (const raw of iterateSseData(body)) {
      if (!raw || raw === '[DONE]') continue
      let chunk: {
        choices?: Array<{
          finish_reason?: string | null
          delta?: {
            content?: string | null
            reasoning_content?: string | null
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
      if (d?.reasoning_content) {
        thought += d.reasoning_content
        params.onThoughtDelta?.(d.reasoning_content)
      }
      if (d?.content) {
        text += d.content
        params.onTextDelta?.(d.content)
      }
      for (const tc of d?.tool_calls ?? []) {
        const idx = tc.index ?? 0
        const cur = tcMap.get(idx) ?? {
          id: tc.id || `call_${idx}_${Date.now()}`,
          name: '',
          args: '',
        }
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (tc.function?.arguments) cur.args += tc.function.arguments
        tcMap.set(idx, cur)
      }
    }

    const toolCalls: LlmToolCall[] = [...tcMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => {
        let parsed: Record<string, unknown> = {}
        try {
          parsed = tc.args ? (JSON.parse(tc.args) as Record<string, unknown>) : {}
        } catch {
          parsed = {}
        }
        return { id: tc.id, name: tc.name, arguments: parsed }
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
    const contents: unknown[] = []
    for (const m of params.messages) {
      if (m.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: m.content }] })
      } else if (m.role === 'assistant') {
        const parts: unknown[] = []
        if (m.content) parts.push({ text: m.content })
        for (const tc of m.toolCalls ?? []) {
          parts.push({ functionCall: { name: tc.name, args: tc.arguments } })
        }
        contents.push({ role: 'model', parts })
      } else if (m.role === 'tool') {
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: m.name,
                response: { result: m.content, isError: Boolean(m.isError) },
              },
            },
          ],
        })
      }
    }

    const endpoint = wantStream
      ? `${base}/models/${encodeURIComponent(this.cfg.modelId)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.cfg.apiKey)}`
      : `${base}/models/${encodeURIComponent(this.cfg.modelId)}:generateContent?key=${encodeURIComponent(this.cfg.apiKey)}`

    const res = await fetchWithRetry(
      endpoint,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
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
                      parameters: t.parameters,
                    })),
                  },
                ],
              }
            : {}),
          generationConfig: {
            maxOutputTokens: this.cfg.maxOutputTokens ?? 8192,
            ...(this.cfg.reasoningEffort
              ? {
                  thinkingConfig: {
                    thinkingBudget:
                      this.cfg.reasoningEffort === 'high'
                        ? 8192
                        : this.cfg.reasoningEffort === 'medium'
                          ? 4096
                          : 1024,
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
          candidates?: Array<{
            finishReason?: string
            content?: {
              parts?: Array<{
                text?: string
                thought?: boolean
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
              id: `gem_${Date.now()}_${++idx}`,
              name: p.functionCall.name,
              arguments: p.functionCall.args ?? {},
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
          id: `gem_${Date.now()}_${++idx}`,
          name: p.functionCall.name,
          arguments: p.functionCall.args ?? {},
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

function toAnthropicMessages(messages: LlmMessage[]): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const blocks: unknown[] = []
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments })
      }
      out.push({ role: 'assistant', content: blocks })
    } else if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: m.content,
        ...(m.isError ? { is_error: true } : {}),
      }
      const prev = out.at(-1) as { role?: string; content?: unknown[] } | undefined
      if (prev?.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(block)
      } else {
        out.push({ role: 'user', content: [block] })
      }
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
