/**
 * Day-0 Zero-Config Environment Discovery (`GET /v1/onboarding/discover` & `sagent init`).
 *
 * Strictly read-only local scan that NEVER reads or returns raw secret values:
 * - Parses profile names from `~/.aws/config` & `~/.aws/credentials`
 * - Detects GCP Application Default Credentials & Azure CLI profile presence
 * - Checks which LLM API key env vars are set (booleans only)
 * - Probes local Ollama (`127.0.0.1:11434`) & local MinIO (`127.0.0.1:9000`) with tight timeouts
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface DiscoveredEnvironment {
  awsProfiles: Array<{ name: string; region?: string; isSso: boolean }>
  hasGcpAdc: boolean
  gcpProjectId?: string
  hasAzureCli: boolean
  localMinioReachable: boolean
  ollama: { reachable: boolean; baseUrl: string; models: string[] }
  envLlmProviders: Array<{
    provider: 'anthropic' | 'openai' | 'gemini' | 'compatible'
    envVar: string
    suggestedModel: string
  }>
}

function parseIniSections(text: string): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>()
  let current: string | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sec = /^\[(.+)\]$/.exec(line)
    if (sec) {
      current = sec[1]!.trim()
      if (!out.has(current)) out.set(current, {})
      continue
    }
    if (current) {
      const eq = line.indexOf('=')
      if (eq > 0) {
        const k = line.slice(0, eq).trim().toLowerCase()
        const v = line.slice(eq + 1).trim()
        out.get(current)![k] = v
      }
    }
  }
  return out
}

export async function discoverLocalEnvironment(options?: {
  homeDir?: string
  probeNetwork?: boolean
}): Promise<DiscoveredEnvironment> {
  const home = options?.homeDir ?? homedir()
  const probeNetwork = options?.probeNetwork !== false

  // 1. AWS Profiles from ~/.aws/config & ~/.aws/credentials (names & regions only — never keys!)
  const awsMap = new Map<string, { name: string; region?: string; isSso: boolean }>()
  const awsConfigPath = process.env.AWS_CONFIG_FILE || join(home, '.aws', 'config')
  if (existsSync(awsConfigPath)) {
    try {
      const secs = parseIniSections(readFileSync(awsConfigPath, 'utf8'))
      for (const [rawSec, vals] of secs) {
        if (rawSec.startsWith('sso-session ')) continue
        const name = rawSec.startsWith('profile ') ? rawSec.slice(8).trim() : rawSec
        awsMap.set(name, {
          name,
          region: vals.region,
          isSso: Boolean(vals.sso_start_url || vals.sso_session || vals.sso_account_id),
        })
      }
    } catch {
      // ignore unreadable file
    }
  }
  const awsCredsPath = process.env.AWS_SHARED_CREDENTIALS_FILE || join(home, '.aws', 'credentials')
  if (existsSync(awsCredsPath)) {
    try {
      const secs = parseIniSections(readFileSync(awsCredsPath, 'utf8'))
      for (const [name] of secs) {
        if (!awsMap.has(name)) {
          awsMap.set(name, { name, isSso: false })
        }
      }
    } catch {
      // ignore unreadable file
    }
  }

  // 2. GCP ADC detection
  const adcPath =
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    join(home, '.config', 'gcloud', 'application_default_credentials.json')
  let hasGcpAdc = false
  let gcpProjectId: string | undefined
  if (existsSync(adcPath)) {
    hasGcpAdc = true
    try {
      const parsed = JSON.parse(readFileSync(adcPath, 'utf8')) as {
        project_id?: string
        quota_project_id?: string
      }
      gcpProjectId = parsed.project_id || parsed.quota_project_id
    } catch {
      // ignore
    }
  }

  // 3. Azure CLI presence
  const hasAzureCli = existsSync(join(home, '.azure', 'azureProfile.json'))

  // 4. Env LLM providers (boolean presence only)
  const envLlmProviders: DiscoveredEnvironment['envLlmProviders'] = []
  if (process.env.ANTHROPIC_API_KEY) {
    envLlmProviders.push({
      provider: 'anthropic',
      envVar: 'ANTHROPIC_API_KEY',
      suggestedModel: 'claude-sonnet-4-5',
    })
  }
  if (process.env.OPENAI_API_KEY) {
    envLlmProviders.push({
      provider: 'openai',
      envVar: 'OPENAI_API_KEY',
      suggestedModel: 'gpt-4.1',
    })
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    envLlmProviders.push({
      provider: 'gemini',
      envVar: process.env.GEMINI_API_KEY ? 'GEMINI_API_KEY' : 'GOOGLE_API_KEY',
      suggestedModel: 'gemini-2.5-pro',
    })
  }

  // 5. Local Ollama & MinIO probes (fast 700ms timeout)
  let localMinioReachable = false
  const ollama: DiscoveredEnvironment['ollama'] = {
    reachable: false,
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: [],
  }

  if (probeNetwork) {
    await Promise.all([
      (async () => {
        try {
          const res = await fetch('http://127.0.0.1:11434/api/tags', {
            signal: AbortSignal.timeout(700),
          })
          if (res.ok) {
            const json = (await res.json()) as { models?: Array<{ name?: string }> }
            ollama.reachable = true
            ollama.models = (json.models ?? [])
              .map((m) => m.name ?? '')
              .filter(Boolean)
              .slice(0, 20)
          }
        } catch {
          // Ollama not running locally
        }
      })(),
      (async () => {
        try {
          const res = await fetch('http://127.0.0.1:9000/minio/health/live', {
            signal: AbortSignal.timeout(700),
          })
          localMinioReachable = res.ok
        } catch {
          // MinIO not running locally
        }
      })(),
    ])
  }

  return {
    awsProfiles: [...awsMap.values()],
    hasGcpAdc,
    ...(gcpProjectId ? { gcpProjectId } : {}),
    hasAzureCli,
    localMinioReachable,
    ollama,
    envLlmProviders,
  }
}
