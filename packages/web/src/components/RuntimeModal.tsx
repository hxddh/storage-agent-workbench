import { useCallback, useEffect, useState } from 'react'
import type { RpcClient } from '../api'

export interface AccountItem {
  id: string
  name: string
  kind: string
  region: string
  env: string
}

interface SkillSummary {
  name: string
  description: string
  source?: string
}

interface McpServerItem {
  id: string
  name: string
  transport: string
}

/** Compact on-demand modal strictly for Runtime Connections (Clouds, LLM, Living Skills, MCP, Vault). */
export function RuntimeModal({
  client,
  accounts,
  onClose,
  onOpenWizard,
  onReload,
}: {
  client: RpcClient
  accounts: AccountItem[]
  onClose: () => void
  onOpenWizard: () => void
  onReload: () => Promise<void>
}) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState('aws-s3')
  const [region, setRegion] = useState('us-east-1')
  const [endpoint, setEndpoint] = useState('')
  const [ak, setAk] = useState('')
  const [sk, setSk] = useState('')

  const [provider, setProvider] = useState('anthropic')
  const [modelId, setModelId] = useState('claude-sonnet-4-5')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [fallbacks, setFallbacks] = useState('')

  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerItem[]>([])
  const [mcpName, setMcpName] = useState('')
  const [mcpCmd, setMcpCmd] = useState('')

  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [llm, skRes, mcpRes] = await Promise.all([
        client.get<{
          settings?: {
            provider?: string
            modelId?: string
            baseUrl?: string
            fallbackModels?: string[]
          }
        }>('/v1/settings/llm'),
        client.get<{ skills: SkillSummary[] }>('/v1/skills'),
        client.get<{ servers: McpServerItem[] }>('/v1/mcp/servers'),
      ])
      if (llm.settings?.provider) setProvider(llm.settings.provider)
      if (llm.settings?.modelId) setModelId(llm.settings.modelId)
      if (llm.settings?.baseUrl) setBaseUrl(llm.settings.baseUrl)
      if (llm.settings?.fallbackModels) setFallbacks(llm.settings.fallbackModels.join(', '))
      setSkills(skRes.skills ?? [])
      setMcpServers(mcpRes.servers ?? [])
    } catch {
      // ignore initial errors
    }
  }, [client])

  useEffect(() => {
    void load()
  }, [load])

  const act = async (okMsg: string, fn: () => Promise<void>) => {
    setBusy(true)
    setErr(null)
    setMsg(null)
    try {
      await fn()
      setMsg(okMsg)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop">
      <dialog open aria-label="Agent Runtime Settings" className="inline-card modal-box">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
          <strong style={{ fontSize: 15 }}>Runtime &amp; Zero-Trust Settings</strong>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        {msg && (
          <div className="pill ok" style={{ display: 'block', marginBottom: 8 }}>
            {msg}
          </div>
        )}
        {err && (
          <div className="error-banner" style={{ marginBottom: 8 }}>
            {err}
          </div>
        )}

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            maxHeight: '72vh',
            overflowY: 'auto',
          }}
        >
          <section className="sim-box">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <h2 style={{ margin: 0 }}>Cloud Accounts ({accounts.length})</h2>
              <button
                type="button"
                className="btn primary"
                style={{ fontSize: 11 }}
                onClick={onOpenWizard}
              >
                Day-0 Auto-Discover
              </button>
            </div>
            {accounts.map((a) => (
              <div
                key={a.id}
                className="row"
                style={{ justifyContent: 'space-between', marginBottom: 4 }}
              >
                <span>
                  <strong>{a.name}</strong> <span className="pill">{a.kind}</span>{' '}
                  <span className="pill">{a.env}</span>
                </span>
                <button
                  type="button"
                  className="btn danger"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={() =>
                    act(`Removed ${a.name}`, async () => {
                      await client.del(`/v1/accounts/${encodeURIComponent(a.id)}`)
                      await onReload()
                    })
                  }
                >
                  Del
                </button>
              </div>
            ))}
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Name"
                style={{ flex: 1 }}
              />
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="aws-s3">AWS S3</option>
                <option value="s3-compatible">MinIO / R2 / OSS</option>
                <option value="gcs">GCS</option>
                <option value="azure-blob">Azure Blob</option>
              </select>
              <input
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder="Region"
                style={{ width: 95 }}
              />
            </div>
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="Endpoint (optional)"
                style={{ flex: 1 }}
              />
              <input
                value={ak}
                onChange={(e) => setAk(e.target.value)}
                placeholder="Access Key"
                style={{ width: 120 }}
              />
              <input
                type="password"
                value={sk}
                onChange={(e) => setSk(e.target.value)}
                placeholder="Secret"
                style={{ width: 120 }}
              />
              <button
                type="button"
                className="btn ok"
                disabled={busy || !name.trim()}
                onClick={() =>
                  act(`Saved ${name}`, async () => {
                    await client.post('/v1/accounts', {
                      name: name.trim(),
                      kind,
                      region: region.trim() || 'us-east-1',
                      endpoint: endpoint.trim() || undefined,
                      auth: ak ? 'static' : 'default',
                      accessKeyId: ak || undefined,
                      secretAccessKey: sk || undefined,
                      env: 'readonly',
                    })
                    setName('')
                    setAk('')
                    setSk('')
                    await onReload()
                  })
                }
              >
                Add
              </button>
            </div>
          </section>

          <section className="sim-box">
            <h2>Model &amp; Ordered Failover</h2>
            <div className="row" style={{ gap: 6 }}>
              <select value={provider} onChange={(e) => setProvider(e.target.value)}>
                <option value="anthropic">Anthropic</option>
                <option value="openai">OpenAI</option>
                <option value="gemini">Gemini</option>
                <option value="compatible">Compatible / Ollama</option>
              </select>
              <input
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                placeholder="Model ID"
                style={{ flex: 1 }}
              />
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="API Key"
                style={{ flex: 1 }}
              />
            </div>
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="Base URL (optional)"
                style={{ flex: 1 }}
              />
              <input
                value={fallbacks}
                onChange={(e) => setFallbacks(e.target.value)}
                placeholder="Fallbacks (comma-sep)"
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() =>
                  act('Saved LLM settings.', async () => {
                    await client.post('/v1/settings/llm', {
                      provider,
                      modelId: modelId.trim(),
                      apiKey: apiKey.trim() || undefined,
                      baseUrl: baseUrl.trim() || undefined,
                      fallbackModels: fallbacks
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                    setApiKey('')
                    await onReload()
                  })
                }
              >
                Save
              </button>
            </div>
          </section>

          <section className="sim-box">
            <h2>Living Skills ({skills.length})</h2>
            <div className="row" style={{ gap: 4 }}>
              {skills.map((s) => (
                <span
                  key={s.name}
                  className={`pill ${s.source === 'user' ? 'ok' : ''}`}
                  title={s.description}
                >
                  {s.name}
                </span>
              ))}
            </div>
          </section>

          <section className="sim-box">
            <h2>External MCP ({mcpServers.length}) &amp; Zero-Trust Security</h2>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <input
                value={mcpName}
                onChange={(e) => setMcpName(e.target.value)}
                placeholder="MCP name"
                style={{ width: 100 }}
              />
              <input
                value={mcpCmd}
                onChange={(e) => setMcpCmd(e.target.value)}
                placeholder="stdio command"
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn"
                disabled={busy || !mcpName || !mcpCmd}
                onClick={() =>
                  act(`Added MCP ${mcpName}`, async () => {
                    await client.post('/v1/mcp/servers', {
                      name: mcpName.trim(),
                      transport: 'stdio',
                      command: mcpCmd.trim(),
                      autoSync: true,
                    })
                    setMcpName('')
                    setMcpCmd('')
                    await load()
                  })
                }
              >
                Add MCP
              </button>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() =>
                  act('SHA-256 Audit Chain Verified OK.', async () => {
                    const r = await client.get<{ valid: boolean }>('/v1/audit/verify')
                    if (!r.valid) throw new Error('Audit hash chain invalid!')
                  })
                }
              >
                Verify Audit Chain
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() =>
                  act('Rotated Vault Master Key.', async () => {
                    await client.post('/v1/vault/rotate')
                  })
                }
              >
                Rotate Vault Key
              </button>
            </div>
          </section>
        </div>
      </dialog>
    </div>
  )
}
