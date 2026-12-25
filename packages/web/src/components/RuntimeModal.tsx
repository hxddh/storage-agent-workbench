import type {
  AccountSummary,
  AuthKind,
  EnvironmentTier,
  ProviderKind,
  RpcMcpServer,
  RpcSkillSummary,
  StorageRpcClient,
} from '@storage-agent/core/client'
import { useCallback, useEffect, useState } from 'react'

const KNOWN_PROVIDERS = new Set(['anthropic', 'openai', 'gemini', 'compatible'])

function splitCommandArgs(input: string): { command: string; args: string[] } {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current) tokens.push(current)
  return { command: tokens[0] ?? '', args: tokens.slice(1) }
}

/** Compact on-demand modal strictly for Runtime Connections (Clouds, LLM, Living Skills, MCP, Vault). */
export function RuntimeModal({
  client,
  accounts,
  onClose,
  onReload,
}: {
  client: StorageRpcClient
  accounts: AccountSummary[]
  onClose: () => void
  onReload: () => Promise<void>
}) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<ProviderKind>('aws-s3')
  const [auth, setAuth] = useState<AuthKind>('default_chain')
  const [env, setEnv] = useState<EnvironmentTier>('readonly')
  const [allowControlPlaneChanges, setAllowControlPlaneChanges] = useState(false)
  const [allowDataPlaneJobs, setAllowDataPlaneJobs] = useState(false)
  const [requireDualApproval, setRequireDualApproval] = useState(false)
  const [region, setRegion] = useState('us-east-1')
  const [endpoint, setEndpoint] = useState('')
  const [profile, setProfile] = useState('')
  const [ak, setAk] = useState('')
  const [sk, setSk] = useState('')

  const [provider, setProvider] = useState<'anthropic' | 'openai' | 'gemini' | 'compatible'>(
    'anthropic',
  )
  const [modelId, setModelId] = useState('claude-sonnet-4-5')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [fallbacks, setFallbacks] = useState('')

  const [skills, setSkills] = useState<RpcSkillSummary[]>([])
  const [mcpServers, setMcpServers] = useState<RpcMcpServer[]>([])
  const [mcpName, setMcpName] = useState('')
  const [mcpCmd, setMcpCmd] = useState('')

  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [llm, skRes, mcpRes] = await Promise.all([
        client.getLlmSettings(),
        client.listSkills(),
        client.listMcpServers(),
      ])
      if (llm.settings?.provider) setProvider(llm.settings.provider)
      if (llm.settings?.modelId) setModelId(llm.settings.modelId)
      if (llm.settings?.baseUrl) setBaseUrl(llm.settings.baseUrl)
      if (Array.isArray(llm.settings?.fallbackModels)) {
        setFallbacks(
          llm.settings.fallbackModels
            .map((f) => (typeof f === 'string' ? f : `${f.provider}:${f.modelId}`))
            .join(', '),
        )
      }
      setSkills(skRes.skills ?? [])
      setMcpServers(mcpRes.servers ?? [])
    } catch {
      // ignore initial load errors
    }
  }, [client])

  useEffect(() => {
    void load()
  }, [load])

  const act = async (okMsg: string, fn: () => Promise<unknown>) => {
    setBusy(true)
    setErr(null)
    setMsg(null)
    try {
      const customMsg = await fn()
      setMsg(typeof customMsg === 'string' && customMsg ? customMsg : okMsg)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const runDay0Discover = () =>
    act('Day-0 discovery complete.', async () => {
      const { discovered } = await client.discoverOnboarding(true)
      const imported: string[] = []
      if (discovered.awsProfiles[0]) {
        const p = discovered.awsProfiles[0]
        await client.saveAccount({
          name: `aws-${p.name}`,
          kind: 'aws-s3',
          region: p.region || 'us-east-1',
          auth: 'profile',
          profile: p.name,
          env: 'readonly',
        })
        imported.push(`AWS:${p.name}`)
      }
      if (discovered.hasGcpAdc) {
        await client.saveAccount({
          name: 'gcp-adc',
          kind: 'gcs',
          region: 'us',
          auth: 'gcp_adc',
          accessKeyId: discovered.gcpProjectId,
          env: 'readonly',
        })
        imported.push('GCP:ADC')
      }
      if (discovered.hasAzureCli) {
        await client.saveAccount({
          name: 'azure-cli',
          kind: 'azure-blob',
          region: 'eastus',
          auth: 'azure_cli',
          env: 'readonly',
        })
        imported.push('Azure:CLI')
      }
      if (discovered.ollama?.reachable && discovered.ollama.models[0]) {
        setProvider('compatible')
        setModelId(discovered.ollama.models[0])
        setBaseUrl(discovered.ollama.baseUrl || 'http://127.0.0.1:11434/v1')
        imported.push(`Ollama:${discovered.ollama.models[0]}`)
      }
      await onReload()
      return imported.length > 0
        ? `Auto-discovered: ${imported.join(', ')}`
        : 'No local AWS/GCP/Azure/Ollama profiles detected.'
    })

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
                disabled={busy}
                onClick={() => void runDay0Discover()}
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
                  <span className="pill">{a.auth}</span> <span className="pill">{a.env}</span>
                  {a.requireDualApproval && <span className="pill warn"> 2-person</span>}
                </span>
                <button
                  type="button"
                  className="btn danger"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={() =>
                    void act(`Removed ${a.name}`, async () => {
                      await client.deleteAccount(a.id)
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
                placeholder="Account name"
                style={{ flex: 1 }}
              />
              <select value={kind} onChange={(e) => setKind(e.target.value as ProviderKind)}>
                <option value="aws-s3">AWS S3</option>
                <option value="minio">MinIO</option>
                <option value="r2">Cloudflare R2</option>
                <option value="s3-compatible">S3-Compatible</option>
                <option value="gcs">GCS</option>
                <option value="azure-blob">Azure Blob</option>
              </select>
              <select value={auth} onChange={(e) => setAuth(e.target.value as AuthKind)}>
                <option value="default_chain">AWS Default Chain</option>
                <option value="profile">AWS Profile</option>
                <option value="keys">Access Keys</option>
                <option value="gcp_adc">GCP ADC</option>
                <option value="azure_cli">Azure CLI</option>
              </select>
              <select
                value={env}
                onChange={(e) => {
                  const nextEnv = e.target.value as EnvironmentTier
                  setEnv(nextEnv)
                  if (nextEnv === 'readonly') {
                    setAllowControlPlaneChanges(false)
                    setAllowDataPlaneJobs(false)
                    setRequireDualApproval(false)
                  } else if (nextEnv === 'prod') {
                    setRequireDualApproval(true)
                  }
                }}
              >
                <option value="readonly">readonly</option>
                <option value="dev">dev</option>
                <option value="staging">staging</option>
                <option value="prod">prod</option>
              </select>
            </div>
            {env !== 'readonly' && (
              <div className="row" style={{ gap: 10, marginTop: 6, fontSize: 12 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={allowControlPlaneChanges}
                    onChange={(e) => setAllowControlPlaneChanges(e.target.checked)}
                  />
                  Allow L2 Control-Plane
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={allowDataPlaneJobs}
                    onChange={(e) => setAllowDataPlaneJobs(e.target.checked)}
                  />
                  Allow L3 Batch Jobs
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={requireDualApproval}
                    onChange={(e) => setRequireDualApproval(e.target.checked)}
                  />
                  Dual Approval
                </label>
              </div>
            )}
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <input
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder="Region"
                style={{ width: 95 }}
              />
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="Endpoint (optional)"
                style={{ flex: 1 }}
              />
              {auth === 'profile' && (
                <input
                  value={profile}
                  onChange={(e) => setProfile(e.target.value)}
                  placeholder="AWS profile"
                  style={{ width: 120 }}
                />
              )}
              {auth === 'keys' && (
                <>
                  <input
                    value={ak}
                    onChange={(e) => setAk(e.target.value)}
                    placeholder="Access Key"
                    style={{ width: 110 }}
                  />
                  <input
                    type="password"
                    value={sk}
                    onChange={(e) => setSk(e.target.value)}
                    placeholder="Secret"
                    style={{ width: 110 }}
                  />
                </>
              )}
              <button
                type="button"
                className="btn ok"
                disabled={busy || !name.trim()}
                onClick={() =>
                  void act(`Saved ${name}`, async () => {
                    await client.saveAccount({
                      name: name.trim(),
                      kind,
                      region: region.trim() || 'us-east-1',
                      endpoint: endpoint.trim() || undefined,
                      auth,
                      profile: auth === 'profile' ? profile.trim() || 'default' : undefined,
                      accessKeyId: auth === 'keys' ? ak.trim() || undefined : undefined,
                      secretAccessKey: auth === 'keys' ? sk.trim() || undefined : undefined,
                      env,
                      allowControlPlaneChanges:
                        env === 'readonly' ? false : allowControlPlaneChanges,
                      allowDataPlaneJobs: env === 'readonly' ? false : allowDataPlaneJobs,
                      requireDualApproval: env === 'readonly' ? false : requireDualApproval,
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
              <select
                value={provider}
                onChange={(e) =>
                  setProvider(e.target.value as 'anthropic' | 'openai' | 'gemini' | 'compatible')
                }
              >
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
                placeholder="Fallbacks (provider:model, ...)"
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() =>
                  void act('Saved LLM settings.', async () => {
                    const parsedFallbacks = fallbacks
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean)
                      .map((entry) => {
                        const colonIdx = entry.indexOf(':')
                        if (colonIdx > 0) {
                          const maybeProvider = entry.slice(0, colonIdx).trim().toLowerCase()
                          if (KNOWN_PROVIDERS.has(maybeProvider)) {
                            return {
                              provider: maybeProvider,
                              modelId: entry.slice(colonIdx + 1).trim(),
                            }
                          }
                        }
                        return { provider, modelId: entry }
                      })
                      .filter((f) => f.provider && f.modelId)
                    await client.saveLlmSettings({
                      provider,
                      modelId: modelId.trim(),
                      apiKey: apiKey.trim() || undefined,
                      baseUrl: baseUrl.trim() || undefined,
                      fallbackModels: parsedFallbacks,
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
            {mcpServers.map((s) => (
              <div
                key={s.id}
                className="row"
                style={{ justifyContent: 'space-between', marginBottom: 4 }}
              >
                <span>
                  <strong>{s.name}</strong> <span className="pill">{s.transport}</span>
                </span>
                <button
                  type="button"
                  className="btn danger"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  disabled={busy}
                  onClick={() =>
                    void act(`Removed MCP ${s.name}`, async () => {
                      await client.deleteMcpServer(s.id)
                      await load()
                    })
                  }
                >
                  Del
                </button>
              </div>
            ))}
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
                placeholder="stdio command + args (e.g. npx -y @pkg/server)"
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn"
                disabled={busy || !mcpName.trim() || !mcpCmd.trim()}
                onClick={() =>
                  void act(`Added MCP ${mcpName}`, async () => {
                    const parsed = splitCommandArgs(mcpCmd.trim())
                    if (!parsed.command) throw new Error('MCP command is empty')
                    await client.addMcpServer({
                      name: mcpName.trim(),
                      transport: 'stdio',
                      command: parsed.command,
                      ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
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
                  void act('SHA-256 Audit Chain Verified OK.', async () => {
                    const r = await client.verifyAudit()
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
                  void act('Rotated Vault Master Key.', async () => {
                    await client.rotateVaultKey()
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
