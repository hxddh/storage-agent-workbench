/**
 * Model-agnostic LLM provider abstraction (zero external agent-framework lock-in).
 *
 * Natively supports:
 * - Anthropic Messages API (`anthropic`)
 * - OpenAI Chat Completions & compatible endpoints (`openai`, `compatible`, Ollama, vLLM, OpenRouter)
 * - Google Gemini GenerateContent API (`gemini`)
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

export interface LlmClient {
  complete(params: {
    systemPrompt: string
    messages: LlmMessage[]
    tools: LlmToolSchema[]
    signal?: AbortSignal
  }): Promise<LlmCompletion>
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

class AnthropicClient implements LlmClient {
  constructor(private readonly cfg: LlmModelConfig) {}

  async complete(params: {
    systemPrompt: string
    messages: LlmMessage[]
    tools: LlmToolSchema[]
    signal?: AbortSignal
  }): Promise<LlmCompletion> {
    const base = (this.cfg.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')
    const messages = toAnthropicMessages(params.messages)
    const body = {
      model: this.cfg.modelId,
      max_tokens: this.cfg.maxOutputTokens ?? 8192,
      system: [{ type: 'text', text: params.systemPrompt, cache_control: { type: 'ephemeral' } }],
      messages,
      tools: params.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      })),
    }

    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: params.signal,
    })

    if (!res.ok) {
      throw new Error(`Anthropic API error (${res.status}): ${(await res.text()).slice(0, 400)}`)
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
      if (block.type === 'text' && block.text) texts.push(block.text)
      else if (block.type === 'thinking' && block.thinking) thoughts.push(block.thinking)
      else if (block.type === 'tool_use' && block.id && block.name) {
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
}

class OpenAiCompatibleClient implements LlmClient {
  constructor(private readonly cfg: LlmModelConfig) {}

  async complete(params: {
    systemPrompt: string
    messages: LlmMessage[]
    tools: LlmToolSchema[]
    signal?: AbortSignal
  }): Promise<LlmCompletion> {
    const base = (this.cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')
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

    const body = {
      model: this.cfg.modelId,
      max_tokens: this.cfg.maxOutputTokens ?? 8192,
      messages,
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

    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: params.signal,
    })

    if (!res.ok) {
      throw new Error(
        `OpenAI-compatible API error (${res.status}): ${(await res.text()).slice(0, 400)}`,
      )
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
}

class GeminiClient implements LlmClient {
  constructor(private readonly cfg: LlmModelConfig) {}

  async complete(params: {
    systemPrompt: string
    messages: LlmMessage[]
    tools: LlmToolSchema[]
    signal?: AbortSignal
  }): Promise<LlmCompletion> {
    const base = (this.cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(
      /\/+$/,
      '',
    )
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

    const res = await fetch(
      `${base}/models/${encodeURIComponent(this.cfg.modelId)}:generateContent?key=${encodeURIComponent(this.cfg.apiKey)}`,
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
          generationConfig: { maxOutputTokens: this.cfg.maxOutputTokens ?? 8192 },
        }),
        signal: params.signal,
      },
    )

    if (!res.ok) {
      throw new Error(`Gemini API error (${res.status}): ${(await res.text()).slice(0, 400)}`)
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string
        content?: {
          parts?: Array<{
            text?: string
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
    const toolCalls: LlmToolCall[] = []
    let idx = 0
    for (const p of parts) {
      if (p.text) texts.push(p.text)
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
