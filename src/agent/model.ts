/**
 * Multi-Provider LLM Factory powered by official Vercel AI SDK (`ai` + `@ai-sdk/*`).
 * Zero hand-rolled SSE parsers — supports Anthropic, OpenAI, Gemini, and any
 * OpenAI-compatible / local Ollama endpoint via env vars OR ~/.sagent/config.json.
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

const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4.1',
  gemini: 'gemini-2.5-pro',
  compatible: 'qwen2.5-coder:14b',
}

function getProviderApiKey(provider: ProviderName): string {
  const cfg = readUserConfig()
  const saved = cfg.apiKeys?.[provider]?.trim() || ''
  if (provider === 'anthropic') {
    return process.env.SAGENT_API_KEY || process.env.ANTHROPIC_API_KEY || saved
  }
  if (provider === 'openai') {
    return process.env.SAGENT_API_KEY || process.env.OPENAI_API_KEY || saved
  }
  if (provider === 'gemini') {
    return (
      process.env.SAGENT_API_KEY ||
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      saved
    )
  }
  return process.env.SAGENT_API_KEY || process.env.OPENAI_API_KEY || saved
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
    if (process.env.SAGENT_BASE_URL || userCfg.baseUrl || userCfg.provider === 'compatible') {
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
  if (process.env.SAGENT_BASE_URL || process.env.OLLAMA_HOST || userCfg.baseUrl) {
    return { provider: 'compatible', modelId: spec || DEFAULT_MODELS.compatible }
  }
  return null
}

/** True when a usable provider + credential (or local compatible endpoint) is ready. */
export function hasConfiguredModel(rawSpec?: string): boolean {
  const parsed = parseModelSpec(rawSpec)
  if (!parsed) return false
  if (parsed.provider === 'compatible') return true
  return Boolean(getProviderApiKey(parsed.provider))
}

export function resolveLanguageModel(rawSpec?: string): ResolvedModel {
  const parsed = parseModelSpec(rawSpec)
  if (!parsed) {
    throw new Error(
      'No AI model configured yet. Run "sagent setup" (or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY).',
    )
  }

  const userCfg = readUserConfig()
  const { provider, modelId } = parsed
  const legacyBaseForProvider =
    userCfg.baseUrl &&
    ((userCfg.provider || 'compatible') === provider || provider === 'compatible')
      ? userCfg.baseUrl
      : undefined
  const baseURL =
    process.env.SAGENT_BASE_URL ||
    userCfg.baseUrls?.[provider] ||
    legacyBaseForProvider ||
    undefined
  const spec = `${provider}/${modelId}`

  if (provider === 'anthropic') {
    const apiKey = getProviderApiKey('anthropic')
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
    const apiKey = getProviderApiKey('openai')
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
    const apiKey = getProviderApiKey('gemini')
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

  const compatUrl =
    baseURL || `${(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`
  const apiKey = getProviderApiKey('compatible') || 'ollama'
  const compat = createOpenAICompatible({ name: 'compatible', baseURL: compatUrl, apiKey })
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

/** Live connectivity & credential verification before saving user config. */
export async function verifyModelConnection(opts: {
  provider: ProviderName
  apiKey?: string
  baseUrl?: string
}): Promise<ModelVerifyResult> {
  const started = Date.now()
  const key = (opts.apiKey || '').trim()
  const rawBase = (opts.baseUrl || '').trim().replace(/\/$/, '')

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
      const url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
      const res = await fetch(url, {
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
    const base =
      rawBase || `${(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`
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

/** Translate raw SDK / HTTP / Cloud errors into crisp human-readable guidance. */
export function formatFriendlyError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (/401|invalid.?x-api-key|incorrect api key|authentication_error|unauthenticated/i.test(msg)) {
    return `Authentication failed: API key is invalid or expired.\n  Fix: run /connect (or "sagent setup") to update your key.`
  }
  if (/429|rate.?limit|insufficient_quota|quota exceeded/i.test(msg)) {
    return `Rate limit or quota exceeded by AI provider.\n  Fix: wait a moment, check provider credits, or switch models with /model.`
  }
  if (/ECONNREFUSED.*11434|fetch failed.*11434/i.test(msg)) {
    return `Cannot reach local Ollama at 127.0.0.1:11434.\n  Fix: run "ollama serve" or switch to a cloud provider via /connect.`
  }
  if (/ExpiredToken|SSO.*expired|Token has expired/i.test(msg)) {
    return `Cloud temporary credentials expired.\n  Fix: run "aws sso login" (or refresh your STS/GCP login).`
  }
  if (/model.*not found|does not exist/i.test(msg)) {
    return `Model not found on provider (${msg.slice(0, 160)}).\n  Fix: run /model or /connect to pick an available model.`
  }
  return msg
}
