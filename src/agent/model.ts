/**
 * Multi-Provider LLM Factory powered by official Vercel AI SDK (`ai` + `@ai-sdk/*`).
 * Zero hand-rolled SSE parsers — supports Anthropic, OpenAI, Gemini, and any
 * OpenAI-compatible / local Ollama endpoint out of the box.
 */
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModel } from 'ai'
import { readUserConfig } from '../state/files.js'

export type ProviderName = 'anthropic' | 'openai' | 'gemini' | 'compatible'

export interface ResolvedModel {
  provider: ProviderName
  modelId: string
  spec: string
  model: LanguageModel
  providerOptions?: Record<string, Record<string, any>>
}

const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4.1',
  gemini: 'gemini-2.5-pro',
  compatible: 'qwen2.5-coder:14b',
}

export function parseModelSpec(
  rawSpec?: string,
): { provider: ProviderName; modelId: string } | null {
  const userCfg = readUserConfig()
  const spec = (rawSpec || process.env.SAGENT_MODEL || userCfg.model || '').trim()

  if (spec) {
    const slash = spec.indexOf('/')
    if (slash > 0) {
      const p = spec.slice(0, slash).toLowerCase()
      const id = spec.slice(slash + 1).trim()
      if ((p === 'anthropic' || p === 'openai' || p === 'gemini' || p === 'compatible') && id) {
        return { provider: p, modelId: id }
      }
    }
    // Infer provider from model ID prefix
    if (/^claude-/i.test(spec)) return { provider: 'anthropic', modelId: spec }
    if (/^gemini-/i.test(spec)) return { provider: 'gemini', modelId: spec }
    if (/^(gpt-|o1|o3|o4|codex)/i.test(spec)) return { provider: 'openai', modelId: spec }
    if (process.env.SAGENT_BASE_URL || userCfg.baseUrl) {
      return { provider: 'compatible', modelId: spec }
    }
  }

  // Ambient env auto-detection
  const explicitProvider = process.env.SAGENT_PROVIDER?.trim().toLowerCase() as
    | ProviderName
    | undefined
  if (explicitProvider && explicitProvider in DEFAULT_MODELS) {
    return { provider: explicitProvider, modelId: spec || DEFAULT_MODELS[explicitProvider] }
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return { provider: 'anthropic', modelId: spec || DEFAULT_MODELS.anthropic }
  }
  if (process.env.OPENAI_API_KEY) {
    return { provider: 'openai', modelId: spec || DEFAULT_MODELS.openai }
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return { provider: 'gemini', modelId: spec || DEFAULT_MODELS.gemini }
  }
  if (process.env.SAGENT_BASE_URL || process.env.OLLAMA_HOST) {
    return { provider: 'compatible', modelId: spec || DEFAULT_MODELS.compatible }
  }
  return null
}

export function resolveLanguageModel(rawSpec?: string): ResolvedModel {
  const parsed = parseModelSpec(rawSpec)
  if (!parsed) {
    throw new Error(
      'No LLM configured. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or SAGENT_BASE_URL (or pass --model anthropic/claude-sonnet-4-5).',
    )
  }

  const userCfg = readUserConfig()
  const baseURL = process.env.SAGENT_BASE_URL || userCfg.baseUrl || undefined
  const { provider, modelId } = parsed
  const spec = `${provider}/${modelId}`

  if (provider === 'anthropic') {
    const apiKey = process.env.SAGENT_API_KEY || process.env.ANTHROPIC_API_KEY || ''
    const anthropic = createAnthropic({ apiKey, ...(baseURL ? { baseURL } : {}) })
    return {
      provider,
      modelId,
      spec,
      model: anthropic(modelId),
      providerOptions: /claude-(3-7|sonnet-4|opus-4)/i.test(modelId)
        ? { anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } } }
        : undefined,
    }
  }

  if (provider === 'openai') {
    const apiKey = process.env.SAGENT_API_KEY || process.env.OPENAI_API_KEY || ''
    const openai = createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) })
    return {
      provider,
      modelId,
      spec,
      model: openai(modelId),
    }
  }

  if (provider === 'gemini') {
    const apiKey =
      process.env.SAGENT_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || ''
    const google = createGoogleGenerativeAI({ apiKey, ...(baseURL ? { baseURL } : {}) })
    return {
      provider,
      modelId,
      spec,
      model: google(modelId),
      providerOptions: /gemini-(2\.5|3)/i.test(modelId)
        ? { google: { thinkingConfig: { thinkingBudget: 2048, includeThoughts: true } } }
        : undefined,
    }
  }

  // OpenAI-compatible / Ollama / vLLM / LiteLLM / DeepSeek
  const compatUrl =
    baseURL || `${(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`
  const apiKey = process.env.SAGENT_API_KEY || process.env.OPENAI_API_KEY || 'ollama'
  const compat = createOpenAICompatible({ name: 'compatible', baseURL: compatUrl, apiKey })
  return {
    provider: 'compatible',
    modelId,
    spec,
    model: compat(modelId),
  }
}
