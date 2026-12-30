/** Resolves a model spec, saved settings and environment into an AI SDK language model. */
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, type LanguageModel, LoadAPIKeyError, RetryError } from 'ai'
import { isMetadataOrLinkLocalHost } from '../safety/url.js'
import { apiKeySlot, readUserConfig } from '../state/files.js'

export type ProviderName = 'anthropic' | 'openai' | 'gemini' | 'compatible'

export interface ResolvedModel {
  provider: ProviderName
  modelId: string
  spec: string
  model: LanguageModel
  providerOptions?: Record<string, Record<string, any>>
}

export interface ProviderPreset {
  id: ProviderName
  label: string
  defaultModel: string
  envVar: string
  needsKey: boolean
  defaultBaseUrl?: string
  hint: string
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    defaultModel: 'claude-sonnet-4-5',
    envVar: 'ANTHROPIC_API_KEY',
    needsKey: true,
    hint: 'Recommended for complex S3/IAM & lakehouse debugging',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-4.1',
    envVar: 'OPENAI_API_KEY',
    needsKey: true,
    hint: 'GPT-4.1 / o3 / Codex models',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-pro',
    envVar: 'GEMINI_API_KEY',
    needsKey: true,
    hint: 'Gemini 2.5 Pro / Flash',
  },
  {
    id: 'compatible',
    label: 'DeepSeek / OpenRouter / Ollama / Custom OpenAI-compatible',
    defaultModel: 'qwen2.5-coder:14b',
    envVar: 'SAGENT_API_KEY',
    needsKey: false,
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    hint: 'Works with local Ollama (free, offline) or any OpenAI-compatible endpoint',
  },
]

export interface WorkbenchModelPreset {
  id: string
  provider: ProviderName
  label: string
  group: 'global' | 'china' | 'local'
  defaultModel: string
  models: string[]
  baseUrl?: string
  needsKey: boolean
  hint: string
}

export const WORKBENCH_MODEL_PRESETS: readonly WorkbenchModelPreset[] = [
  {
    id: 'deepseek',
    provider: 'compatible',
    label: 'DeepSeek',
    group: 'china',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    baseUrl: 'https://api.deepseek.com/v1',
    needsKey: true,
    hint: '高性价比主力推理，填入 DeepSeek API Key 即用',
  },
  {
    id: 'qwen',
    provider: 'compatible',
    label: '通义千问 Qwen (阿里云百炼)',
    group: 'china',
    defaultModel: 'qwen-plus',
    models: ['qwen-plus', 'qwen-max', 'qwen3-coder-plus'],
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    needsKey: true,
    hint: '阿里云 DashScope 兼容接口',
  },
  {
    id: 'glm',
    provider: 'compatible',
    label: '智谱 GLM',
    group: 'china',
    defaultModel: 'glm-4-plus',
    models: ['glm-4-plus', 'glm-4-air'],
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    needsKey: true,
    hint: '智谱开放平台 API Key',
  },
  {
    id: 'siliconflow',
    provider: 'compatible',
    label: '硅基流动 SiliconFlow',
    group: 'china',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-Coder-32B-Instruct'],
    baseUrl: 'https://api.siliconflow.cn/v1',
    needsKey: true,
    hint: '国内高速聚合 DeepSeek / Qwen 模型',
  },
  {
    id: 'anthropic',
    provider: 'anthropic',
    label: 'Anthropic Claude',
    group: 'global',
    defaultModel: 'claude-sonnet-4-5',
    models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'],
    needsKey: true,
    hint: 'Top-tier IAM / S3 / Lakehouse reasoning',
  },
  {
    id: 'openai',
    provider: 'openai',
    label: 'OpenAI',
    group: 'global',
    defaultModel: 'gpt-4.1',
    models: ['gpt-4.1', 'gpt-4.1-mini', 'o3'],
    needsKey: true,
    hint: 'GPT-4.1 / o3 models',
  },
  {
    id: 'gemini',
    provider: 'gemini',
    label: 'Google Gemini',
    group: 'global',
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    needsKey: true,
    hint: 'Gemini 2.5 Pro / Flash',
  },
  {
    id: 'openrouter',
    provider: 'compatible',
    label: 'OpenRouter',
    group: 'global',
    defaultModel: 'anthropic/claude-sonnet-4-5',
    models: ['anthropic/claude-sonnet-4-5', 'openai/gpt-4.1', 'deepseek/deepseek-chat'],
    baseUrl: 'https://openrouter.ai/api/v1',
    needsKey: true,
    hint: 'Single key for all global models',
  },
  {
    id: 'ollama',
    provider: 'compatible',
    label: '本地 Ollama (免 Key)',
    group: 'local',
    defaultModel: 'qwen2.5-coder:14b',
    models: ['qwen2.5-coder:14b', 'deepseek-r1:14b', 'llama3.3'],
    baseUrl: 'http://127.0.0.1:11434/v1',
    needsKey: false,
    hint: '100% 本地离线，数据不出内网',
  },
  {
    id: 'custom',
    provider: 'compatible',
    label: '自定义 OpenAI 兼容网关',
    group: 'local',
    defaultModel: 'gpt-4.1',
    models: [],
    baseUrl: 'https://your-gateway/v1',
    needsKey: true,
    hint: '支持 LiteLLM / OneAPI / NewAPI / 企业内网代理',
  },
]

const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4.1',
  gemini: 'gemini-2.5-pro',
  compatible: 'qwen2.5-coder:14b',
}

const localOllamaUrl = () =>
  `${(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`

/** The base URL as the SDK needs it. Anthropic gateways are often given without their /v1. */
function normaliseBaseUrl(provider: ProviderName, raw: string): string {
  const url = raw.trim().replace(/\/+$/, '')
  return url && provider === 'anthropic' && !/\/v\d\w*$/.test(url) ? `${url}/v1` : url
}

export interface ModelAccess {
  /** Empty: the standard one of the provider. */
  baseUrl: string
  apiKey: string
  keySource: 'env' | 'saved' | null
}

/** Where a provider is reached and with which key: the environment first, then the settings. */
export function modelAccess(provider: ProviderName, baseUrlOverride?: string): ModelAccess {
  const cfg = readUserConfig()
  const custom = baseUrlOverride ?? (process.env.SAGENT_BASE_URL || cfg.baseUrls?.[provider] || '')
  const baseUrl =
    normaliseBaseUrl(provider, custom) || (provider === 'compatible' ? localOllamaUrl() : '')
  const { env } = process
  const own = {
    anthropic: env.ANTHROPIC_API_KEY,
    openai: env.OPENAI_API_KEY,
    gemini: env.GEMINI_API_KEY || env.GOOGLE_API_KEY,
    // Never give the OpenAI key to another vendor that merely speaks the same protocol.
    compatible: /^https:\/\/api\.openai\.com(?:[:/]|$)/i.test(baseUrl)
      ? env.OPENAI_API_KEY
      : undefined,
  }[provider]
  const fromEnv = env.SAGENT_API_KEY || own
  if (fromEnv) return { baseUrl, apiKey: fromEnv, keySource: 'env' }
  const saved = cfg.apiKeys?.[apiKeySlot(provider, baseUrl)]?.trim()
  return { baseUrl, apiKey: saved ?? '', keySource: saved ? 'saved' : null }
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
    if (/^claude-/i.test(spec)) return { provider: 'anthropic', modelId: spec }
    if (/^gemini-/i.test(spec)) return { provider: 'gemini', modelId: spec }
    if (/^(gpt-|o1|o3|o4|codex)/i.test(spec)) return { provider: 'openai', modelId: spec }
    if (
      process.env.SAGENT_BASE_URL ||
      userCfg.baseUrls?.compatible ||
      userCfg.provider === 'compatible'
    ) {
      return { provider: 'compatible', modelId: spec }
    }
  }

  const explicitProvider = (process.env.SAGENT_PROVIDER?.trim().toLowerCase() ||
    userCfg.provider) as ProviderName | undefined
  if (explicitProvider && explicitProvider in DEFAULT_MODELS) {
    return { provider: explicitProvider, modelId: spec || DEFAULT_MODELS[explicitProvider] }
  }
  if (process.env.ANTHROPIC_API_KEY || userCfg.apiKeys?.anthropic) {
    return { provider: 'anthropic', modelId: spec || DEFAULT_MODELS.anthropic }
  }
  if (process.env.OPENAI_API_KEY || userCfg.apiKeys?.openai) {
    return { provider: 'openai', modelId: spec || DEFAULT_MODELS.openai }
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || userCfg.apiKeys?.gemini) {
    return { provider: 'gemini', modelId: spec || DEFAULT_MODELS.gemini }
  }
  if (process.env.SAGENT_BASE_URL || process.env.OLLAMA_HOST || userCfg.baseUrls?.compatible) {
    return { provider: 'compatible', modelId: spec || DEFAULT_MODELS.compatible }
  }
  return null
}

/** True when a usable provider + credential (or local compatible endpoint) is ready. */
export function hasConfiguredModel(rawSpec?: string): boolean {
  const parsed = parseModelSpec(rawSpec)
  if (!parsed) return false
  if (parsed.provider === 'compatible') return true
  return Boolean(modelAccess(parsed.provider).apiKey)
}

export function resolveLanguageModel(rawSpec?: string): ResolvedModel {
  const parsed = parseModelSpec(rawSpec)
  if (!parsed) {
    throw new Error(
      'No AI model configured yet. Run "sagent setup" (or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY).',
    )
  }

  const { provider, modelId } = parsed
  const { apiKey, baseUrl: baseURL } = modelAccess(provider)
  const spec = `${provider}/${modelId}`

  if (provider === 'anthropic') {
    if (!apiKey) {
      throw new Error('Anthropic API key missing. Run "sagent setup" or set ANTHROPIC_API_KEY.')
    }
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
    if (!apiKey) {
      throw new Error('OpenAI API key missing. Run "sagent setup" or set OPENAI_API_KEY.')
    }
    const openai = createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) })
    return {
      provider,
      modelId,
      spec,
      model: openai(modelId),
    }
  }

  if (provider === 'gemini') {
    if (!apiKey) {
      throw new Error('Gemini API key missing. Run "sagent setup" or set GEMINI_API_KEY.')
    }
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

  const compat = createOpenAICompatible({
    name: 'compatible',
    baseURL,
    apiKey: apiKey || 'ollama',
  })
  return {
    provider: 'compatible',
    modelId,
    spec,
    model: compat(modelId),
  }
}

export interface ModelVerifyResult {
  ok: boolean
  latencyMs: number
  models: string[]
  error?: string
  hint?: string
}

/** Probe local Ollama (/api/tags) and return actually installed models. */
export async function discoverOllamaModels(hostUrl?: string): Promise<string[]> {
  const root = (hostUrl || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434')
    .replace(/\/v1\/?$/, '')
    .replace(/\/$/, '')
  try {
    const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return []
    const data = (await res.json()) as { models?: Array<{ name?: string }> }
    return (data.models || []).map((m) => m.name || '').filter(Boolean)
  } catch {
    return []
  }
}

function validateModelEndpointUrl(rawUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return `Invalid Base URL: "${rawUrl}".`
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'Base URL must use http:// or https://.'
  }
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (isMetadataOrLinkLocalHost(host)) {
    return `Blocked model endpoint pointing to link-local/metadata host "${host}".`
  }
  return null
}

/** Live connectivity & credential verification before saving user config. */
export async function verifyModelConnection(opts: {
  provider: ProviderName
  apiKey?: string
  baseUrl?: string
}): Promise<ModelVerifyResult> {
  const started = Date.now()
  const key = (opts.apiKey || '').trim()
  const rawBase = normaliseBaseUrl(opts.provider, opts.baseUrl || '')

  if (rawBase) {
    const urlError = validateModelEndpointUrl(rawBase)
    if (urlError) {
      return {
        ok: false,
        latencyMs: 0,
        models: [],
        error: urlError,
        hint: 'Provide a valid http:// or https:// API endpoint.',
      }
    }
  }

  try {
    if (opts.provider === 'anthropic') {
      if (!key) {
        return {
          ok: false,
          latencyMs: 0,
          models: [],
          error: 'Anthropic API key is required.',
          hint: 'Create one at https://console.anthropic.com/settings/keys',
        }
      }
      const base = rawBase || 'https://api.anthropic.com/v1'
      const res = await fetch(`${base}/models`, {
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(8000),
      })
      const latencyMs = Date.now() - started
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string }> }
        const models = (data.data || []).map((m) => m.id || '').filter(Boolean)
        return { ok: true, latencyMs, models: models.slice(0, 20) }
      }
      return {
        ok: false,
        latencyMs,
        models: [],
        error: `Anthropic rejected credentials (HTTP ${res.status})`,
        hint:
          res.status === 401
            ? 'Invalid API key — check for leading/trailing spaces or revoked key.'
            : 'Check custom Base URL or Anthropic account billing.',
      }
    }

    if (opts.provider === 'openai') {
      if (!key) {
        return {
          ok: false,
          latencyMs: 0,
          models: [],
          error: 'OpenAI API key is required.',
          hint: 'Create one at https://platform.openai.com/api-keys',
        }
      }
      const base = rawBase || 'https://api.openai.com/v1'
      const res = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      })
      const latencyMs = Date.now() - started
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string }> }
        const models = (data.data || [])
          .map((m) => m.id || '')
          .filter((id) => /^(gpt-|o1|o3|o4|codex)/i.test(id))
          .slice(0, 20)
        return { ok: true, latencyMs, models }
      }
      return {
        ok: false,
        latencyMs,
        models: [],
        error: `OpenAI rejected credentials (HTTP ${res.status})`,
        hint: res.status === 401 ? 'Invalid OpenAI API key.' : 'Check Base URL or account quota.',
      }
    }

    if (opts.provider === 'gemini') {
      if (!key) {
        return {
          ok: false,
          latencyMs: 0,
          models: [],
          error: 'Gemini API key is required.',
          hint: 'Create one at https://aistudio.google.com/apikey',
        }
      }
      const base = rawBase || 'https://generativelanguage.googleapis.com/v1beta'
      const res = await fetch(`${base}/models?key=${encodeURIComponent(key)}`, {
        signal: AbortSignal.timeout(8000),
      })
      const latencyMs = Date.now() - started
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { models?: Array<{ name?: string }> }
        const models = (data.models || [])
          .map((m) => (m.name || '').replace(/^models\//, ''))
          .filter((id) => /^gemini-/i.test(id))
          .slice(0, 20)
        return { ok: true, latencyMs, models }
      }
      return {
        ok: false,
        latencyMs,
        models: [],
        error: `Gemini rejected credentials (HTTP ${res.status})`,
        hint: 'Verify your GEMINI_API_KEY in Google AI Studio.',
      }
    }

    // OpenAI-compatible / Ollama / DeepSeek / OpenRouter
    const base = rawBase || localOllamaUrl()
    const ollamaModels = base.includes('11434') ? await discoverOllamaModels(base) : []
    const headers: Record<string, string> = {}
    if (key) headers.authorization = `Bearer ${key}`
    const res = await fetch(`${base}/models`, {
      headers,
      signal: AbortSignal.timeout(8000),
    })
    const latencyMs = Date.now() - started
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string }> }
      const models = (data.data || []).map((m) => m.id || '').filter(Boolean)
      return {
        ok: true,
        latencyMs,
        models: (models.length ? models : ollamaModels).slice(0, 25),
      }
    }
    if (ollamaModels.length > 0) {
      return { ok: true, latencyMs, models: ollamaModels }
    }
    return {
      ok: false,
      latencyMs,
      models: [],
      error: `Endpoint returned HTTP ${res.status} (${base}/models)`,
      hint: base.includes('11434')
        ? 'Start Ollama first ("ollama serve") and pull a model (e.g. "ollama pull qwen2.5-coder").'
        : 'Verify Base URL includes /v1 (e.g. https://api.deepseek.com/v1) and API key is valid.',
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      models: [],
      error: err instanceof Error ? err.message : String(err),
      hint:
        rawBase.includes('11434') || (!rawBase && opts.provider === 'compatible')
          ? 'Local Ollama is not running. Start it with "ollama serve" or pick a cloud provider.'
          : 'Check network / proxy settings (HTTPS_PROXY) and endpoint URL.',
    }
  }
}

/** The conversation was longer than the model can read. Providers word this differently. */
export function isContextLengthError(err: unknown): boolean {
  if (RetryError.isInstance(err)) return isContextLengthError(err.lastError)
  if (!APICallError.isInstance(err) || ![400, 413, 422].includes(err.statusCode ?? 0)) return false
  return /context.{0,20}(?:length|window|limit|size)|(?:prompt|input|request).{0,40}too (?:long|large)|too many (?:input )?tokens|maximum.{0,40}tokens|exceeds?.{0,40}tokens/i.test(
    `${err.message} ${err.responseBody ?? ''}`,
  )
}

/** Turns an AI provider failure into advice. Any other error keeps its own message. */
export function describeModelError(err: unknown): string {
  if (RetryError.isInstance(err)) return describeModelError(err.lastError)
  const message = err instanceof Error ? err.message : String(err)
  if (LoadAPIKeyError.isInstance(err)) {
    return 'No API key is set for this model. Add one in Settings, or run "sagent setup".'
  }
  if (!APICallError.isInstance(err)) return message
  const detail = message.slice(0, 300)
  if (isContextLengthError(err)) {
    return `The conversation is longer than this model can read (${detail}). Start a new conversation, or pick a model with a larger context.`
  }
  if (err.statusCode === 401 || err.statusCode === 403) {
    return `The AI provider rejected the API key (${detail}). Update it in Settings, or run "sagent setup".`
  }
  if (err.statusCode === 404) {
    return `The AI provider does not have this model (${detail}). Pick another one.`
  }
  if (err.statusCode === 429) {
    return `The AI provider's rate limit or quota was reached (${detail}). Wait, or switch models.`
  }
  if (err.statusCode === undefined && err.url.includes(':11434')) {
    return 'Ollama is not reachable at port 11434. Start it with "ollama serve".'
  }
  return `The AI provider returned an error: ${detail}`
}
