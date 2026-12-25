import { useState } from 'react'
import type { RpcClient } from '../api'

interface DiscoveredEnv {
  awsProfiles: Array<{ name: string; region?: string; ssoStartUrl?: string }>
  hasGcpAdc: boolean
  hasAzureCli: boolean
  localMinioReachable: boolean
  ollama: { reachable: boolean; baseUrl: string; models: string[] }
  envLlmProviders: Array<{ provider: string; envVar: string; suggestedModel: string }>
}

interface OnboardingWizardProps {
  client: RpcClient
  onClose: () => void
  onCompleted: () => Promise<void>
}

/** 30-second Day-0 First-Run Onboarding Wizard (Auto-discover -> Import -> Test -> Ready). */
export function OnboardingWizard({ client, onClose, onCompleted }: OnboardingWizardProps) {
  const [loading, setLoading] = useState(false)
  const [discovered, setDiscovered] = useState<DiscoveredEnv | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const runDiscover = async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await client.get<{ discovered: DiscoveredEnv }>('/v1/onboarding/discover')
      setDiscovered(res.discovered)
      setStatus('Local cloud profiles, Ollama, and MinIO scan complete.')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  const importAwsProfile = async (name: string, region?: string) => {
    setLoading(true)
    setError(null)
    try {
      await client.post('/v1/accounts', {
        name: `aws-${name}`,
        kind: 'aws-s3',
        region: region || 'us-east-1',
        env: 'readonly',
        auth: 'profile',
        profile: name,
      })
      setStatus(`Imported AWS profile "${name}" as safe read-only account.`)
      await onCompleted()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  const useOllama = async (baseUrl: string, modelId: string) => {
    setLoading(true)
    setError(null)
    try {
      await client.post('/v1/settings/llm', {
        provider: 'compatible',
        modelId,
        baseUrl,
      })
      setStatus(`Configured local Ollama model "${modelId}".`)
      await onCompleted()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(2, 6, 23, 0.78)',
        zIndex: 998,
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
      }}
    >
      <dialog
        open
        aria-label="Day-0 Quick Setup Wizard"
        className="card"
        style={{ position: 'static', margin: 0, width: 620, maxWidth: '94vw', padding: 20 }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>Day-0 Quick Setup Wizard</h3>
          <button type="button" className="btn secondary" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="muted" style={{ fontSize: 13 }}>
          Zero-config scan reads only local profile names (`~/.aws/config`), GCP ADC, Azure CLI, and
          local Ollama/MinIO health — never exports secrets.
        </p>

        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <button type="button" className="btn" disabled={loading} onClick={runDiscover}>
            {loading ? 'Scanning…' : '1. Auto-Discover Local Cloud & Models'}
          </button>
        </div>

        {status && <div style={{ color: '#4ade80', fontSize: 12, marginBottom: 8 }}>{status}</div>}
        {error && <div style={{ color: '#f87171', fontSize: 12, marginBottom: 8 }}>{error}</div>}

        {discovered && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="card" style={{ padding: 10 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>
                AWS Profiles ({discovered.awsProfiles.length})
              </div>
              {discovered.awsProfiles.length === 0 ? (
                <div className="muted" style={{ fontSize: 12 }}>
                  No local AWS profiles found — add an account manually in Accounts tab.
                </div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {discovered.awsProfiles.map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      className="btn secondary"
                      onClick={() => importAwsProfile(p.name, p.region)}
                    >
                      + Import {p.name} ({p.region || 'us-east-1'})
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="card" style={{ padding: 10 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>Local & Env LLM Detection</div>
              <div className="muted" style={{ fontSize: 12 }}>
                GCP ADC: {discovered.hasGcpAdc ? 'Detected' : 'No'} | Azure CLI:{' '}
                {discovered.hasAzureCli ? 'Detected' : 'No'} | Local MinIO:{' '}
                {discovered.localMinioReachable ? 'Reachable' : 'No'}
              </div>
              {discovered.ollama.reachable && discovered.ollama.models.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                  {discovered.ollama.models.slice(0, 6).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="btn secondary"
                      onClick={() => useOllama(discovered.ollama.baseUrl, m)}
                    >
                      Use Ollama: {m}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </dialog>
    </div>
  )
}
