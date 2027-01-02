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

export interface WorkbenchModelPreset {
  id: string
  provider: ProviderName
  label: string
  group: 'global' | 'china' | 'local'
  /** Names for when the provider's own list cannot be read. Empty: the person types one. */
  models: string[]
  baseUrl?: string
  needsKey: boolean
  hint: string
}

/**
 * Models come and go, so what a provider offers is read from it (`verifyModelConnection`). The names
 * here only stand in while that list cannot be read.
 */
export const WORKBENCH_MODEL_PRESETS: readonly WorkbenchModelPreset[] = [
  {
    id: 'deepseek',
    provider: 'compatible',
    label: 'DeepSeek',
    group: 'china',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    baseUrl: 'https://api.deepseek.com/v1',
    needsKey: true,
    hint: '高性价比主力推理，填入 DeepSeek API Key 即用',
  },
  {
    id: 'qwen',
    provider: 'compatible',
    label: '通义千问 Qwen (阿里云百炼)',
    group: 'china',
    models: ['qwen3.7-plus', 'qwen4-max', 'qwen3.8-flash'],
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    needsKey: true,
    hint: '阿里云 DashScope 兼容接口',
  },
  {
    id: 'glm',
    provider: 'compatible',
    label: '智谱 GLM',
    group: 'china',
    models: [],
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    needsKey: true,
    hint: '智谱开放平台 API Key',
  },
  {
    id: 'siliconflow',
    provider: 'compatible',
    label: '硅基流动 SiliconFlow',
    group: 'china',
    models: ['deepseek-ai/DeepSeek-V4-Flash'],
    baseUrl: 'https://api.siliconflow.cn/v1',
    needsKey: true,
    hint: '国内高速聚合 DeepSeek / Qwen 模型',
  },
  {
    id: 'anthropic',
    provider: 'anthropic',
    label: 'Anthropic Claude',
    group: 'global',
    models: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5'],
    needsKey: true,
    hint: 'Top-tier IAM / S3 / Lakehouse reasoning',
  },
  {
    id: 'openai',
    provider: 'openai',
    label: 'OpenAI',
    group: 'global',
    models: ['gpt-6.2-sol', 'gpt-6-luna'],
    needsKey: true,
    hint: 'GPT models',
  },
  {
    id: 'gemini',
    provider: 'gemini',
    label: 'Google Gemini',
    group: 'global',
    models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    needsKey: true,
    hint: 'Gemini Pro / Flash',
  },
  {
    id: 'openrouter',
    provider: 'compatible',
    label: 'OpenRouter',
    group: 'global',
    models: [],
    baseUrl: 'https://openrouter.ai/api/v1',
    needsKey: true,
    hint: 'Single key for all global models',
  },
  {
    id: 'ollama',
    provider: 'compatible',
    label: '本地 Ollama (免 Key)',
    group: 'local',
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
    models: [],
    baseUrl: 'https://your-gateway/v1',
    needsKey: true,
    hint: '支持 LiteLLM / OneAPI / NewAPI / 企业内网代理',
  },
]

const builtIn = (id: string) => WORKBENCH_MODEL_PRESETS.find((p) => p.id === id)!.models[0]!

const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: builtIn('anthropic'),
  openai: builtIn('openai'),
  gemini: builtIn('gemini'),
  compatible: builtIn('ollama'),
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
  const envBase = normaliseBaseUrl(provider, env.SAGENT_BASE_URL || '')
  const cfgBase = normaliseBaseUrl(provider, cfg.baseUrls?.[provider] || '')
  const matchesEnvBase = Boolean(envBase) && baseUrl === envBase
  const matchesCfgBase = Boolean(cfgBase) && baseUrl === cfgBase
  const officialHost = {
    anthropic: !baseUrl || /^https:\/\/api\.anthropic\.com(?:[:/]|$)/i.test(baseUrl),
    openai: !baseUrl || /^https:\/\/api\.openai\.com(?:[:/]|$)/i.test(baseUrl),
    gemini: !baseUrl || /^https:\/\/generativelanguage\.googleapis\.com(?:[:/]|$)/i.test(baseUrl),
    // Never give the OpenAI key to another vendor that merely speaks the same protocol.
    compatible: /^https:\/\/api\.openai\.com(?:[:/]|$)/i.test(baseUrl),
  }[provider]
  const allowOwnEnv =
    provider === 'compatible'
      ? officialHost
      : officialHost || matchesEnvBase || (!baseUrlOverride && matchesCfgBase)
  const own = allowOwnEnv
    ? {
        anthropic: env.ANTHROPIC_API_KEY,
        openai: env.OPENAI_API_KEY,
        gemini: env.GEMINI_API_KEY || env.GOOGLE_API_KEY,
        compatible: env.OPENAI_API_KEY,
      }[provider]
    : undefined
  const allowSagentKey = !baseUrlOverride || officialHost || matchesEnvBase || matchesCfgBase
  const fromEnv = (allowSagentKey ? env.SAGENT_API_KEY : undefined) || own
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

/** How each generation of Claude is told to think. The wrong form is refused with a 400. */
function claudeOptions(modelId: string): ResolvedModel['providerOptions'] {
  const id = modelId.toLowerCase()
  if (/claude-(?:3-7|(?:sonnet|opus)-4(?:-[0-5])?(?:-\d{6,}|$))/.test(id)) {
    return { anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } } }
  }
  if (!/claude-(?:\w+-4-[6-9]|[a-z]+-[5-9])/.test(id)) return undefined
  return {
    anthropic: {
      thinking: {
        type: 'adaptive',
        display: 'summarized',
        // These tie a thinking block to what came before it, and that changes when old results are
        // cut or summarised.
        ...(/-5-[1-9](?!\d)/.test(id)
          ? { blockBinding: { prefixMismatchBehavior: 'drop_block' } }
          : {}),
      },
    },
  }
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
      providerOptions: claudeOptions(modelId),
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
      // The whole conversation is sent each time. Items kept at OpenAI can expire or be switched off,
      // and then a saved session could not be continued.
      providerOptions: { openai: { store: false } },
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
  /** The one of `models` to start with. */
  defaultModel?: string
  error?: string
  hint?: string
}

/** Probe local Ollama (/api/tags) and return actually installed models. */
export async function discoverOllamaModels(hostUrl?: string): Promise<string[]> {
  const root = (hostUrl || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434')
    .replace(/\/v1\/?$/, '')
    .replace(/\/$/, '')
  try {
    const res = await fetch(`${root}/api/tags`, {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    })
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

/** What can be in a model list besides models that hold a conversation. */
const NOT_CHAT =
  /embed|rerank|tts|whisper|image|audio|realtime|transcri|moderation|speech|dall-e|sora|veo|-live/i

/** The families to start with, the best first. Of a family, the newest version is taken. */
const FAMILIES = [
  /(?:^|\/)claude-sonnet-[\d.-]+$/i,
  /(?:^|\/)gpt-[\d.]+-sol$/i,
  /(?:^|\/)gemini-[\d.]+-flash$/i,
  /(?:^|\/)deepseek-(?:v[\d.]+-)?flash$/i,
  /(?:^|\/)qwen[\d.]+-plus$/i,
  /(?:^|\/)glm-[\d.]+$/i,
  /(?:^|\/)gpt-[\d.]+$/i,
]

/** "claude-sonnet-4-5-20250929" is 4.5. */
const versionOf = (id: string) =>
  (id.replace(/-\d{6,}/g, '').match(/\d+/g) ?? []).slice(0, 3).map(Number)

/** The model to preselect from what a provider offers. */
export function pickModel(models: string[]): string | undefined {
  for (const family of FAMILIES) {
    const [newest] = models
      .filter((id) => family.test(id))
      .sort((a, b) => {
        const [va, vb] = [versionOf(a), versionOf(b)]
        const at = [0, 1, 2].find((i) => (va[i] ?? 0) !== (vb[i] ?? 0))
        return at === undefined ? a.length - b.length : (vb[at] ?? 0) - (va[at] ?? 0)
      })
    if (newest) return newest
  }
  return models[0]
}

/** One entry of a model list. Providers and gateways name the context window differently. */
type ListedModel = { id?: string; name?: string } & Record<string, unknown>
const WINDOW_FIELDS = [
  'max_input_tokens',
  'context_window',
  'context_length',
  'max_model_len',
  'inputTokenLimit',
]
/** Tokens a model can read, as its provider says, by provider, address and model. */
const windows = new Map<string, number>()
const windowKey = (provider: ProviderName, baseUrl: string, id: string) =>
  `${provider} ${baseUrl} ${id}`

function offered(
  provider: ProviderName,
  baseUrl: string,
  list: ListedModel[] | undefined,
  wanted = /./,
): Pick<ModelVerifyResult, 'models' | 'defaultModel'> {
  const models: string[] = []
  for (const m of Array.isArray(list) ? list : []) {
    const id = String(m?.id || m?.name || '').replace(/^models\//, '')
    if (!id || !wanted.test(id) || NOT_CHAT.test(id)) continue
    models.push(id)
    const window = WINDOW_FIELDS.map((f) => Number(m[f])).find((n) => n > 0)
    if (window) windows.set(windowKey(provider, baseUrl, id), window)
  }
  return { models, defaultModel: pickModel(models) }
}

/** For lists that do not say it. A name that is not here is not guessed at. */
const KNOWN_WINDOWS: Array<[name: RegExp, tokens: number]> = [
  [/claude-(?:3|(?:sonnet|opus|haiku)-4(?:[-.][0-5])?(?:-\d{6,}|$))/i, 200_000],
  [/claude-/i, 1_000_000],
  [/gpt-6/i, 1_000_000],
  [/gpt-5/i, 272_000],
  [/gpt-4\.1/i, 1_000_000],
  [/gpt-4o|(?:^|\/)o\d/i, 128_000],
  [/gemini-/i, 1_000_000],
  [/deepseek-(?:flash|v[4-9])/i, 1_000_000],
]
const OLLAMA_WINDOW = 32_000
const asked = new Set<string>()

/** How many tokens the model can read, or undefined when nobody says so. */
export async function contextWindow(
  resolved: Pick<ResolvedModel, 'provider' | 'modelId'>,
): Promise<number | undefined> {
  const { provider, modelId } = resolved
  const { baseUrl, apiKey } = modelAccess(provider)
  const key = windowKey(provider, baseUrl, modelId)
  // Ollama cuts what is too long without an error, at a size set on that computer.
  if (baseUrl.includes(':11434')) return OLLAMA_WINDOW
  const known = () => windows.get(key) ?? KNOWN_WINDOWS.find(([name]) => name.test(modelId))?.[1]
  // Only gateways and local servers have names that say nothing. They are asked once.
  if (known() === undefined && provider === 'compatible' && !asked.has(key)) {
    asked.add(key)
    await verifyModelConnection({ provider, apiKey, baseUrl })
  }
  return known()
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
      const page = (after = '') =>
        fetch(`${base}/models${after}`, {
          headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        })
      const res = await page()
      const latencyMs = Date.now() - started
      if (res.ok) {
        type Page = { data?: ListedModel[]; has_more?: boolean; last_id?: string }
        const first = (await res.json().catch(() => ({}))) as Page
        const list = first.data ?? []
        // The first page holds the 20 newest. All others fit in a second one.
        if (first.has_more && first.last_id) {
          const more = await page(`?limit=1000&after_id=${encodeURIComponent(first.last_id)}`)
          if (more.ok) list.push(...(((await more.json()) as Page).data ?? []))
        }
        return { ok: true, latencyMs, ...offered('anthropic', rawBase, list) }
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
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      const latencyMs = Date.now() - started
      if (res.ok) {
        const { data } = (await res.json().catch(() => ({}))) as { data?: ListedModel[] }
        return {
          ok: true,
          latencyMs,
          ...offered('openai', rawBase, data, /^(gpt-|o\d|codex)/i),
        }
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
      const res = await fetch(`${base}/models?pageSize=1000&key=${encodeURIComponent(key)}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      const latencyMs = Date.now() - started
      if (res.ok) {
        const { models } = (await res.json().catch(() => ({}))) as { models?: ListedModel[] }
        return { ok: true, latencyMs, ...offered('gemini', rawBase, models, /^gemini-/i) }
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
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    const latencyMs = Date.now() - started
    if (res.ok) {
      const { data } = (await res.json().catch(() => ({}))) as { data?: ListedModel[] }
      const list = offered('compatible', base, data)
      if (list.models.length > 0) return { ok: true, latencyMs, ...list }
      return { ok: true, latencyMs, models: ollamaModels, defaultModel: ollamaModels[0] }
    }
    if (ollamaModels.length > 0) {
      return { ok: true, latencyMs, models: ollamaModels, defaultModel: ollamaModels[0] }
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
  const words = `${err.message} ${err.responseBody ?? ''}`
  // The limit of an answer is another one: a shorter conversation does not help.
  if (
    /max_(?:output_|completion_)?tokens|output tokens/i.test(words) &&
    !/context|prompt/i.test(words)
  ) {
    return false
  }
  return /context.{0,20}(?:length|window|limit|size)|(?:prompt|input|request).{0,40}too (?:long|large)|too many (?:input )?tokens|maximum.{0,40}tokens|exceeds?.{0,40}tokens/i.test(
    words,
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

const isMissingModel = (err: unknown): boolean => {
  if (RetryError.isInstance(err)) return isMissingModel(err.lastError)
  if (!APICallError.isInstance(err)) return false
  if (err.statusCode === 404) return true
  return (
    [400, 403, 410, 422].includes(err.statusCode ?? 0) &&
    /model.{0,80}(?:not exist|not found|no longer|deprecated|retired|decommissioned)/i.test(
      `${err.message} ${err.responseBody ?? ''}`,
    )
  )
}
const NAMES_SHOWN = 12

/** As `describeModelError`. When the model is gone, it also says what the provider has now. */
export async function explainModelError(err: unknown, modelSpec?: string): Promise<string> {
  const parsed = isMissingModel(err) && parseModelSpec(modelSpec)
  if (!parsed) return describeModelError(err)
  const { provider, modelId } = parsed
  const { models } = await verifyModelConnection({ provider, ...modelAccess(provider) })
  // The list cannot be read, or the model is in it: something else is wrong.
  if (models.length === 0 || models.includes(modelId)) return describeModelError(err)
  const more = models.length - NAMES_SHOWN
  const best = pickModel(models)!
  const names = [best, ...models.filter((m) => m !== best)].slice(0, NAMES_SHOWN).join(', ')
  return `The AI provider no longer offers the model "${modelId}". Choose another one in Settings, or run "sagent setup". It offers: ${names}${more > 0 ? ` and ${more} more` : ''}`
}
