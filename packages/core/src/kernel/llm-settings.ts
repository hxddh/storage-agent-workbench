/**
 * Vault-sealed LLM Provider Configuration Store.
 *
 * Allows Desktop (NSH), Web Workbench, and CLI users to configure Anthropic, OpenAI,
 * Google Gemini, or OpenAI-compatible/Ollama models directly inside the app — without
 * managing shell environment variables — while keeping every API key encrypted in Vault.
 *
 * Supports dual-model routing:
 * - Primary / Reasoning model: complex multi-layer root-cause diagnosis & plan drafting
 * - Optional Fast model: lightweight child delegation, summarization, and triage
 */
import type { DatabaseSync } from 'node:sqlite'
import { maskAccessKey } from '../security/redact.js'
import type { Vault } from '../security/vault.js'
import {
  createFailoverLlmClient,
  createLlmClient,
  type LlmClient,
  type LlmModelConfig,
  type LlmProviderKind,
} from './providers.js'

export interface FallbackModelInput {
  provider: LlmProviderKind
  modelId: string
  apiKey?: string
  baseUrl?: string
}

export interface FallbackModelSummary {
  provider: LlmProviderKind
  modelId: string
  baseUrl?: string | null
  hasApiKey: boolean
}

export interface LlmSettingsInput {
  provider: LlmProviderKind
  modelId: string
  /** Optional raw API key (sealed in Vault on save; omit to keep existing key). */
  apiKey?: string
  baseUrl?: string
  contextWindow?: number
  maxOutputTokens?: number
  /** Optional faster/cheaper model ID on the same provider for child delegation & compaction. */
  fastModelId?: string
  /** Optional reasoning effort hint ('low' | 'medium' | 'high'). */
  reasoningEffort?: 'low' | 'medium' | 'high'
  /** Optional ordered fallback models for automatic provider failover on 429/529/5xx. */
  fallbackModels?: FallbackModelInput[]
}

export interface LlmSettingsSummary {
  configured: boolean
  source: 'vault' | 'env' | 'none'
  provider?: LlmProviderKind
  modelId?: string
  fastModelId?: string | null
  baseUrl?: string | null
  contextWindow?: number | null
  maxOutputTokens?: number | null
  reasoningEffort?: 'low' | 'medium' | 'high' | null
  fallbackModels?: FallbackModelSummary[]
  hasApiKey: boolean
  apiKeyMasked?: string
  updatedAt?: string | null
}

interface StoredFallbackModel {
  provider: LlmProviderKind
  modelId: string
  apiKeyRef?: string | null
  baseUrl?: string | null
}

interface RawLlmSettingsRow {
  id: string
  provider: string
  model_id: string
  fast_model_id: string | null
  api_key_ref: string | null
  api_key_masked: string | null
  base_url: string | null
  context_window: number | null
  max_output_tokens: number | null
  reasoning_effort: string | null
  fallback_json?: string | null
  updated_at: string
}

export class LlmSettingsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: Vault,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS llm_settings (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        fast_model_id TEXT,
        api_key_ref TEXT,
        api_key_masked TEXT,
        base_url TEXT,
        context_window INTEGER,
        max_output_tokens INTEGER,
        reasoning_effort TEXT,
        fallback_json TEXT,
        updated_at TEXT NOT NULL
      );
    `)
    try {
      this.db.exec('ALTER TABLE llm_settings ADD COLUMN fallback_json TEXT')
    } catch {
      // column already exists
    }
  }

  save(input: LlmSettingsInput): LlmSettingsSummary {
    const existing = this.getRaw()
    const rawKey = input.apiKey?.trim()
    const apiKeyRef = rawKey ? this.vault.seal(rawKey) : (existing?.api_key_ref ?? null)
    const apiKeyMasked = rawKey ? maskAccessKey(rawKey) : (existing?.api_key_masked ?? null)
    const now = new Date().toISOString()

    let fallbackJson = existing?.fallback_json ?? null
    if (input.fallbackModels !== undefined) {
      const existingFallbacks: StoredFallbackModel[] = existing?.fallback_json
        ? (JSON.parse(existing.fallback_json) as StoredFallbackModel[])
        : []
      const stored: StoredFallbackModel[] = input.fallbackModels
        .filter((f) => f.modelId?.trim())
        .map((f, idx) => ({
          provider: f.provider,
          modelId: f.modelId.trim(),
          baseUrl: f.baseUrl?.trim() || null,
          apiKeyRef: f.apiKey?.trim()
            ? this.vault.seal(f.apiKey.trim())
            : (existingFallbacks[idx]?.apiKeyRef ?? null),
        }))
      fallbackJson = stored.length ? JSON.stringify(stored) : null
    }

    this.db
      .prepare(
        `INSERT INTO llm_settings (
          id, provider, model_id, fast_model_id, api_key_ref, api_key_masked,
          base_url, context_window, max_output_tokens, reasoning_effort, fallback_json, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          provider=excluded.provider,
          model_id=excluded.model_id,
          fast_model_id=excluded.fast_model_id,
          api_key_ref=excluded.api_key_ref,
          api_key_masked=excluded.api_key_masked,
          base_url=excluded.base_url,
          context_window=excluded.context_window,
          max_output_tokens=excluded.max_output_tokens,
          reasoning_effort=excluded.reasoning_effort,
          fallback_json=excluded.fallback_json,
          updated_at=excluded.updated_at`,
      )
      .run(
        input.provider,
        input.modelId.trim(),
        input.fastModelId?.trim() || null,
        apiKeyRef,
        apiKeyMasked,
        input.baseUrl?.trim() || null,
        input.contextWindow ?? null,
        input.maxOutputTokens ?? null,
        input.reasoningEffort ?? null,
        fallbackJson,
        now,
      )

    return this.getSummary()
  }

  clear(): void {
    this.db.prepare("DELETE FROM llm_settings WHERE id = 'default'").run()
  }

  getSummary(): LlmSettingsSummary {
    const row = this.getRaw()
    if (row) {
      const storedFallbacks: StoredFallbackModel[] = row.fallback_json
        ? (JSON.parse(row.fallback_json) as StoredFallbackModel[])
        : []
      return {
        configured: true,
        source: 'vault',
        provider: row.provider as LlmProviderKind,
        modelId: row.model_id,
        fastModelId: row.fast_model_id,
        baseUrl: row.base_url,
        contextWindow: row.context_window,
        maxOutputTokens: row.max_output_tokens,
        reasoningEffort: (row.reasoning_effort as LlmSettingsSummary['reasoningEffort']) ?? null,
        fallbackModels: storedFallbacks.map((f) => ({
          provider: f.provider,
          modelId: f.modelId,
          baseUrl: f.baseUrl ?? null,
          hasApiKey: Boolean(f.apiKeyRef),
        })),
        hasApiKey: Boolean(row.api_key_ref),
        apiKeyMasked: row.api_key_masked ?? undefined,
        updatedAt: row.updated_at,
      }
    }
    const envCfg = resolveEnvLlmConfig()
    if (envCfg) {
      return {
        configured: true,
        source: 'env',
        provider: envCfg.provider,
        modelId: envCfg.modelId,
        fastModelId: envCfg.fastModelId ?? null,
        baseUrl: envCfg.baseUrl ?? null,
        contextWindow: envCfg.contextWindow ?? null,
        maxOutputTokens: envCfg.maxOutputTokens ?? null,
        reasoningEffort: envCfg.reasoningEffort ?? null,
        fallbackModels: [],
        hasApiKey: Boolean(envCfg.apiKey),
        apiKeyMasked: envCfg.apiKey ? maskAccessKey(envCfg.apiKey) : undefined,
        updatedAt: null,
      }
    }
    return { configured: false, source: 'none', hasApiKey: false, fallbackModels: [] }
  }

  /** Internal only: resolve live primary (with ordered failover chain) & optional fast LlmClients. */
  resolveClients(): { primary: LlmClient; fast?: LlmClient; config: LlmModelConfig } | null {
    const row = this.getRaw()
    let cfg: (LlmModelConfig & { fastModelId?: string }) | null = null
    const fallbackClients: LlmClient[] = []
    if (row) {
      const apiKey = row.api_key_ref ? this.vault.open(row.api_key_ref) : ''
      cfg = {
        provider: row.provider as LlmProviderKind,
        modelId: row.model_id,
        apiKey,
        ...(row.base_url ? { baseUrl: row.base_url } : {}),
        ...(row.context_window ? { contextWindow: row.context_window } : {}),
        ...(row.max_output_tokens ? { maxOutputTokens: row.max_output_tokens } : {}),
        ...(row.reasoning_effort
          ? { reasoningEffort: row.reasoning_effort as 'low' | 'medium' | 'high' }
          : {}),
        ...(row.fast_model_id ? { fastModelId: row.fast_model_id } : {}),
      }
      if (row.fallback_json) {
        const storedFallbacks = JSON.parse(row.fallback_json) as StoredFallbackModel[]
        for (const fb of storedFallbacks) {
          const fbKey = fb.apiKeyRef ? this.vault.open(fb.apiKeyRef) : apiKey
          fallbackClients.push(
            createLlmClient({
              provider: fb.provider,
              modelId: fb.modelId,
              apiKey: fbKey,
              ...(fb.baseUrl ? { baseUrl: fb.baseUrl } : {}),
            }),
          )
        }
      }
    } else {
      cfg = resolveEnvLlmConfig()
    }
    if (!cfg) return null
    const primaryBase = createLlmClient(cfg)
    const primary =
      fallbackClients.length > 0
        ? createFailoverLlmClient([primaryBase, ...fallbackClients])
        : primaryBase
    const fast = cfg.fastModelId
      ? createLlmClient({ ...cfg, modelId: cfg.fastModelId, reasoningEffort: 'low' })
      : undefined
    return { primary, fast, config: cfg }
  }

  async testConnection(override?: LlmSettingsInput): Promise<{
    ok: boolean
    provider: string
    modelId: string
    latencyMs: number
    reply?: string
    error?: string
  }> {
    const started = Date.now()
    let cfg: LlmModelConfig | null = null
    if (override) {
      const existing = this.getRaw()
      const apiKey =
        override.apiKey?.trim() ||
        (existing?.api_key_ref ? this.vault.open(existing.api_key_ref) : '')
      cfg = {
        provider: override.provider,
        modelId: override.modelId.trim(),
        apiKey,
        ...(override.baseUrl?.trim() ? { baseUrl: override.baseUrl.trim() } : {}),
        maxOutputTokens: 64,
      }
    } else {
      cfg = this.resolveClients()?.config ?? null
    }
    if (!cfg) {
      return {
        ok: false,
        provider: 'none',
        modelId: 'none',
        latencyMs: Date.now() - started,
        error: 'No LLM provider configured.',
      }
    }
    try {
      const client = createLlmClient({ ...cfg, maxOutputTokens: 64 })
      const res = await client.complete({
        systemPrompt: 'Reply concisely with OK.',
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
      })
      return {
        ok: true,
        provider: cfg.provider,
        modelId: cfg.modelId,
        latencyMs: Date.now() - started,
        reply: res.text.slice(0, 120),
      }
    } catch (err) {
      return {
        ok: false,
        provider: cfg.provider,
        modelId: cfg.modelId,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private getRaw(): RawLlmSettingsRow | undefined {
    return this.db.prepare("SELECT * FROM llm_settings WHERE id = 'default'").get() as
      | RawLlmSettingsRow
      | undefined
  }
}

export function resolveEnvLlmConfig(): (LlmModelConfig & { fastModelId?: string }) | null {
  const fastModelId = process.env.SAGENT_FAST_MODEL?.trim() || undefined
  const reasoningEffort = process.env.SAGENT_REASONING_EFFORT?.trim() as
    | 'low'
    | 'medium'
    | 'high'
    | undefined

  if (process.env.ANTHROPIC_API_KEY) {
    return {
      provider: 'anthropic',
      modelId: process.env.SAGENT_MODEL || 'claude-sonnet-4-5',
      apiKey: process.env.ANTHROPIC_API_KEY,
      baseUrl: process.env.ANTHROPIC_BASE_URL,
      fastModelId,
      reasoningEffort,
    }
  }
  if (process.env.OPENAI_API_KEY || process.env.SAGENT_BASE_URL) {
    return {
      provider: process.env.SAGENT_BASE_URL ? 'compatible' : 'openai',
      modelId: process.env.SAGENT_MODEL || 'gpt-4.1',
      apiKey: process.env.OPENAI_API_KEY || '',
      baseUrl: process.env.SAGENT_BASE_URL || process.env.OPENAI_BASE_URL,
      fastModelId,
      reasoningEffort,
    }
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return {
      provider: 'gemini',
      modelId: process.env.SAGENT_MODEL || 'gemini-2.5-pro',
      apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
      fastModelId,
      reasoningEffort,
    }
  }
  return null
}
