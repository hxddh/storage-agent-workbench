import { useCallback, useEffect, useState } from 'react'
import type { RpcClient } from '../api'
import { SqlBarChart } from './SqlBarChart'

export type DrawerMode = 'evidence' | 'browse' | 'sql' | 'settings'

export interface AccountItem {
  id: string
  name: string
  kind: string
  region: string
  env: string
  auth: string
  endpoint?: string
}

interface ContextDrawerProps {
  mode: DrawerMode
  onModeChange: (m: DrawerMode) => void
  onClose: () => void
  client: RpcClient
  sessionId: string | null
  accounts: AccountItem[]
  selectedEvidenceId: string | null
  initialSql: string
  onAskAgent: (prompt: string) => void
  onOpenWizard: () => void
  onReloadCore: () => Promise<void>
}

interface ObjectEntry {
  key: string
  size: number
  lastModified?: string
  storageClass?: string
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
  command?: string
  url?: string
  allowWrites?: boolean
  toolCount?: number
}

interface WatchAlertItem {
  id: string
  title: string
  severity: string
  acknowledged?: boolean
  createdAt: string
}

/**
 * On-Demand Right Contextual Drawer.
 * Closed by default; opens smoothly when inspecting #ev-* Evidence, peeking objects,
 * running DuckDB SQL, or tuning Clouds / Models / MCP / Living Skills / Vault.
 */
export function ContextDrawer({
  mode,
  onModeChange,
  onClose,
  client,
  sessionId,
  accounts,
  selectedEvidenceId,
  initialSql,
  onAskAgent,
  onOpenWizard,
  onReloadCore,
}: ContextDrawerProps) {
  // Evidence + Postmortem + OTel
  const [evidenceText, setEvidenceText] = useState<string>('')
  const [evidenceList, setEvidenceList] = useState<Array<{ callId: string; path: string }>>([])
  const [postmortem, setPostmortem] = useState<string>('')

  // Browse
  const [acctId, setAcctId] = useState<string>(accounts[0]?.id ?? '')
  const [buckets, setBuckets] = useState<string[]>([])
  const [bucket, setBucket] = useState<string>('')
  const [prefix, setPrefix] = useState<string>('')
  const [objects, setObjects] = useState<ObjectEntry[]>([])
  const [previewKey, setPreviewKey] = useState<string>('')
  const [previewText, setPreviewText] = useState<string>('')

  // SQL
  const [sql, setSql] = useState<string>(initialSql || 'SELECT 1 AS ok')
  const [sqlResult, setSqlResult] = useState<{
    columns: string[]
    rows: Record<string, unknown>[]
    elapsedMs?: number
  } | null>(null)

  // Settings (Accounts + LLM + Skills + MCP + Alerts + Vault/Audit)
  const [newAcctName, setNewAcctName] = useState('')
  const [newAcctKind, setNewAcctKind] = useState('aws-s3')
  const [newAcctRegion, setNewAcctRegion] = useState('us-east-1')
  const [newAcctEndpoint, setNewAcctEndpoint] = useState('')
  const [newAcctAccessKey, setNewAcctAccessKey] = useState('')
  const [newAcctSecretKey, setNewAcctSecretKey] = useState('')

  const [llmProvider, setLlmProvider] = useState('anthropic')
  const [llmModel, setLlmModel] = useState('claude-sonnet-4-5')
  const [llmApiKey, setLlmApiKey] = useState('')
  const [llmBaseUrl, setLlmBaseUrl] = useState('')
  const [llmFallbacks, setLlmFallbacks] = useState('')

  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerItem[]>([])
  const [mcpName, setMcpName] = useState('')
  const [mcpCmd, setMcpCmd] = useState('')
  const [alerts, setAlerts] = useState<WatchAlertItem[]>([])

  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (accounts.length > 0 && !acctId) setAcctId(accounts[0]!.id)
  }, [accounts, acctId])

  useEffect(() => {
    if (initialSql) setSql(initialSql)
  }, [initialSql])

  // Load Evidence when opened
  useEffect(() => {
    if (mode !== 'evidence' || !sessionId) return
    let active = true
    void (async () => {
      try {
        const ws = await client.get<{ files: string[] }>('/v1/workspace')
        const prefixPath = `evidence/${sessionId}/`
        const items = (ws.files ?? [])
          .filter((f) => f.startsWith(prefixPath))
          .map((f) => ({
            callId: f.slice(prefixPath.length).replace(/\.(txt|json|md)$/, ''),
            path: f,
          }))
        if (active) setEvidenceList(items)
        if (selectedEvidenceId) {
          const ev = await client.get<{ text?: string; content?: string }>(
            `/v1/evidence/${encodeURIComponent(sessionId)}/${encodeURIComponent(selectedEvidenceId)}`,
          )
          if (active) setEvidenceText(ev.text ?? ev.content ?? '')
        }
      } catch (e) {
        if (active) setErr(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      active = false
    }
  }, [mode, sessionId, selectedEvidenceId, client])

  // Load Settings metadata when opened
  const refreshSettings = useCallback(async () => {
    try {
      const [llmRes, skRes, mcpRes, alertRes] = await Promise.all([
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
        client.get<{ alerts: WatchAlertItem[] }>('/v1/alerts'),
      ])
      if (llmRes.settings?.provider) setLlmProvider(llmRes.settings.provider)
      if (llmRes.settings?.modelId) setLlmModel(llmRes.settings.modelId)
      if (llmRes.settings?.baseUrl) setLlmBaseUrl(llmRes.settings.baseUrl)
      if (llmRes.settings?.fallbackModels)
        setLlmFallbacks(llmRes.settings.fallbackModels.join(', '))
      setSkills(skRes.skills ?? [])
      setMcpServers(mcpRes.servers ?? [])
      setAlerts(alertRes.alerts ?? [])
    } catch {
      // ignore initial settings read errors
    }
  }, [client])

  useEffect(() => {
    if (mode === 'settings') void refreshSettings()
  }, [mode, refreshSettings])

  const loadBuckets = async () => {
    if (!acctId) return
    setBusy(true)
    setErr(null)
    try {
      const res = await client.get<{ buckets: Array<{ name: string }> }>(
        `/v1/browse/buckets?accountId=${encodeURIComponent(acctId)}`,
      )
      const names = (res.buckets ?? []).map((b) => b.name)
      setBuckets(names)
      if (names[0] && !bucket) setBucket(names[0])
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const loadObjects = async (targetBucket = bucket) => {
    if (!acctId || !targetBucket) return
    setBusy(true)
    setErr(null)
    try {
      const q = new URLSearchParams({
        accountId: acctId,
        bucket: targetBucket,
        prefix,
        maxKeys: '60',
      })
      const res = await client.get<{ objects: ObjectEntry[] }>(`/v1/browse/objects?${q}`)
      setObjects(res.objects ?? [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const peekObject = async (key: string) => {
    setBusy(true)
    setErr(null)
    setPreviewKey(key)
    try {
      const q = new URLSearchParams({ accountId: acctId, bucket, key })
      const res = await client.get<{
        textPreview?: string | null
        parquetPreview?: unknown
        head?: unknown
      }>(`/v1/browse/object?${q}`)
      setPreviewText(
        res.textPreview ??
          (res.parquetPreview
            ? JSON.stringify(res.parquetPreview, null, 2)
            : JSON.stringify(res.head, null, 2)),
      )
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const runSql = async () => {
    setBusy(true)
    setErr(null)
    try {
      const res = await client.post<{
        columns: string[]
        rows: Record<string, unknown>[]
        elapsedMs?: number
      }>('/v1/sql', { sql, accountId: acctId || undefined })
      setSqlResult(res)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const runWrap = async (label: string, fn: () => Promise<void>) => {
    setBusy(true)
    setErr(null)
    setMsg(null)
    try {
      await fn()
      setMsg(label)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside className="drawer" aria-label="Contextual Inspector">
      <div className="drawer-header">
        <div className="row" style={{ gap: 4 }}>
          {(['evidence', 'browse', 'sql', 'settings'] as DrawerMode[]).map((m) => (
            <button
              key={m}
              type="button"
              className={`nav-pill ${mode === m ? 'active' : ''}`}
              onClick={() => onModeChange(m)}
            >
              {m === 'evidence'
                ? 'Evidence'
                : m === 'browse'
                  ? 'Browse'
                  : m === 'sql'
                    ? 'SQL'
                    : 'Settings'}
            </button>
          ))}
        </div>
        <button type="button" className="btn" style={{ padding: '3px 8px' }} onClick={onClose}>
          ×
        </button>
      </div>

      <div className="drawer-body">
        {msg && (
          <div
            className="pill ok"
            style={{ marginBottom: 10, display: 'block', borderRadius: 6, padding: '6px 10px' }}
          >
            {msg}
          </div>
        )}
        {err && <div className="error-banner">{err}</div>}

        {mode === 'evidence' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <h2 style={{ margin: 0 }}>Session Evidence</h2>
              {sessionId && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() =>
                    runWrap('Postmortem generated.', async () => {
                      const r = await client.get<{ markdown: string }>(
                        `/v1/sessions/${encodeURIComponent(sessionId)}/postmortem`,
                      )
                      setPostmortem(r.markdown)
                    })
                  }
                >
                  Postmortem MD
                </button>
              )}
            </div>
            {evidenceList.length === 0 ? (
              <div className="muted-mono">No evidence artifacts recorded in this thread yet.</div>
            ) : (
              <div className="row" style={{ gap: 6 }}>
                {evidenceList.map((e) => (
                  <button
                    key={e.callId}
                    type="button"
                    className="btn"
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    onClick={() =>
                      runWrap(`Loaded #ev-${e.callId.slice(0, 8)}`, async () => {
                        if (!sessionId) return
                        const res = await client.get<{ text?: string; content?: string }>(
                          `/v1/evidence/${encodeURIComponent(sessionId)}/${encodeURIComponent(e.callId)}`,
                        )
                        setEvidenceText(res.text ?? res.content ?? '')
                      })
                    }
                  >
                    #ev-{e.callId.slice(0, 8)}
                  </button>
                ))}
              </div>
            )}
            {evidenceText && <pre style={{ maxHeight: 360 }}>{evidenceText}</pre>}
            {postmortem && (
              <div>
                <h2>Incident Postmortem</h2>
                <pre style={{ maxHeight: 300 }}>{postmortem}</pre>
              </div>
            )}
          </div>
        )}

        {mode === 'browse' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="row" style={{ gap: 6 }}>
              <select
                value={acctId}
                onChange={(e) => setAcctId(e.target.value)}
                style={{ flex: 1 }}
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.kind})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn"
                disabled={busy || !acctId}
                onClick={loadBuckets}
              >
                Buckets
              </button>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <input
                value={bucket}
                onChange={(e) => setBucket(e.target.value)}
                placeholder="Bucket name"
                list="drawer-buckets"
                style={{ flex: 1 }}
              />
              <datalist id="drawer-buckets">
                {buckets.map((b) => (
                  <option key={b} value={b} />
                ))}
              </datalist>
              <input
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
                placeholder="prefix/"
                style={{ width: 110 }}
              />
              <button
                type="button"
                className="btn primary"
                disabled={busy || !bucket}
                onClick={() => loadObjects(bucket)}
              >
                List
              </button>
            </div>
            {objects.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  maxHeight: 280,
                  overflowY: 'auto',
                }}
              >
                {objects.map((o) => (
                  <div
                    key={o.key}
                    className="inline-card"
                    style={{ padding: '6px 8px', margin: 0 }}
                  >
                    <div
                      className="muted-mono"
                      style={{ color: 'var(--text)', wordBreak: 'break-all' }}
                    >
                      {o.key}
                    </div>
                    <div className="row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
                      <span className="muted-mono">{o.size.toLocaleString()} B</span>
                      <div className="row" style={{ gap: 4 }}>
                        <button
                          type="button"
                          className="btn"
                          style={{ fontSize: 11, padding: '2px 6px' }}
                          onClick={() => peekObject(o.key)}
                        >
                          Peek
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ fontSize: 11, padding: '2px 6px' }}
                          onClick={() =>
                            client.downloadFile(
                              `/v1/browse/download?accountId=${encodeURIComponent(acctId)}&bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(o.key)}`,
                              o.key.split('/').pop() || 'object.bin',
                            )
                          }
                        >
                          DL
                        </button>
                        <button
                          type="button"
                          className="btn primary"
                          style={{ fontSize: 11, padding: '2px 6px' }}
                          onClick={() =>
                            onAskAgent(
                              `Inspect s3://${bucket}/${o.key} in account ${acctId}: summarize schema, anomalies, and cost/security posture.`,
                            )
                          }
                        >
                          Ask Agent
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {previewKey && (
              <div>
                <div className="muted-mono" style={{ marginBottom: 4 }}>
                  Preview: {previewKey}
                </div>
                <pre style={{ maxHeight: 260 }}>{previewText}</pre>
              </div>
            )}
          </div>
        )}

        {mode === 'sql' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="row" style={{ gap: 6 }}>
              <select
                value={acctId}
                onChange={(e) => setAcctId(e.target.value)}
                style={{ flex: 1 }}
              >
                <option value="">(Local / Public)</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.kind})
                  </option>
                ))}
              </select>
              <button type="button" className="btn primary" disabled={busy} onClick={runSql}>
                Run DuckDB
              </button>
            </div>
            <textarea
              className="mono"
              rows={5}
              value={sql}
              onChange={(e) => setSql(e.target.value)}
              placeholder="SELECT * FROM read_parquet('s3://bucket/path/*.parquet') LIMIT 50;"
            />
            {sqlResult && (
              <>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="muted-mono">
                    {sqlResult.rows.length} rows
                    {sqlResult.elapsedMs ? ` · ${sqlResult.elapsedMs}ms` : ''}
                  </span>
                  <button
                    type="button"
                    className="btn"
                    style={{ fontSize: 11, padding: '2px 8px' }}
                    onClick={() =>
                      onAskAgent(
                        `Explain the results of this DuckDB query and flag anomalies:\n\`\`\`sql\n${sql}\n\`\`\``,
                      )
                    }
                  >
                    Ask Agent to Explain
                  </button>
                </div>
                <SqlBarChart columns={sqlResult.columns} rows={sqlResult.rows} />
                <div style={{ overflowX: 'auto', maxHeight: 280 }}>
                  <table>
                    <thead>
                      <tr>
                        {sqlResult.columns.map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {sqlResult.rows.slice(0, 50).map((r, i) => (
                        <tr key={i}>
                          {sqlResult.columns.map((c) => (
                            <td key={c}>{String(r[c] ?? '')}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}

        {mode === 'settings' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <section className="inline-card">
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                <h2 style={{ margin: 0 }}>Cloud Accounts ({accounts.length})</h2>
                <button
                  type="button"
                  className="btn primary"
                  style={{ fontSize: 11, padding: '3px 8px' }}
                  onClick={onOpenWizard}
                >
                  Auto-Discover
                </button>
              </div>
              {accounts.map((a) => (
                <div
                  key={a.id}
                  className="row"
                  style={{ justifyContent: 'space-between', marginBottom: 6 }}
                >
                  <span>
                    <strong>{a.name}</strong> <span className="pill">{a.kind}</span>{' '}
                    <span className="pill">{a.env}</span>
                  </span>
                  <button
                    type="button"
                    className="btn danger"
                    style={{ fontSize: 11, padding: '2px 6px' }}
                    onClick={() =>
                      runWrap(`Removed ${a.name}`, async () => {
                        await client.del(`/v1/accounts/${encodeURIComponent(a.id)}`)
                        await onReloadCore()
                      })
                    }
                  >
                    Del
                  </button>
                </div>
              ))}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                <div className="row" style={{ gap: 6 }}>
                  <input
                    value={newAcctName}
                    onChange={(e) => setNewAcctName(e.target.value)}
                    placeholder="Account name"
                    style={{ flex: 1 }}
                  />
                  <select value={newAcctKind} onChange={(e) => setNewAcctKind(e.target.value)}>
                    <option value="aws-s3">AWS S3</option>
                    <option value="s3-compatible">MinIO / R2 / OSS</option>
                    <option value="gcs">Google GCS</option>
                    <option value="azure-blob">Azure Blob</option>
                  </select>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <input
                    value={newAcctRegion}
                    onChange={(e) => setNewAcctRegion(e.target.value)}
                    placeholder="Region"
                    style={{ width: 110 }}
                  />
                  <input
                    value={newAcctEndpoint}
                    onChange={(e) => setNewAcctEndpoint(e.target.value)}
                    placeholder="Endpoint (optional)"
                    style={{ flex: 1 }}
                  />
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <input
                    value={newAcctAccessKey}
                    onChange={(e) => setNewAcctAccessKey(e.target.value)}
                    placeholder="Access Key (optional)"
                    style={{ flex: 1 }}
                  />
                  <input
                    type="password"
                    value={newAcctSecretKey}
                    onChange={(e) => setNewAcctSecretKey(e.target.value)}
                    placeholder="Secret Key"
                    style={{ flex: 1 }}
                  />
                </div>
                <button
                  type="button"
                  className="btn ok"
                  disabled={busy || !newAcctName.trim()}
                  onClick={() =>
                    runWrap(`Saved account ${newAcctName}`, async () => {
                      await client.post('/v1/accounts', {
                        name: newAcctName.trim(),
                        kind: newAcctKind,
                        region: newAcctRegion.trim() || 'us-east-1',
                        endpoint: newAcctEndpoint.trim() || undefined,
                        auth: newAcctAccessKey ? 'static' : 'default',
                        accessKeyId: newAcctAccessKey || undefined,
                        secretAccessKey: newAcctSecretKey || undefined,
                        env: 'readonly',
                      })
                      setNewAcctName('')
                      setNewAcctAccessKey('')
                      setNewAcctSecretKey('')
                      await onReloadCore()
                    })
                  }
                >
                  + Add Cloud Account
                </button>
              </div>
            </section>

            <section className="inline-card">
              <h2>LLM &amp; Failover</h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="row" style={{ gap: 6 }}>
                  <select value={llmProvider} onChange={(e) => setLlmProvider(e.target.value)}>
                    <option value="anthropic">Anthropic</option>
                    <option value="openai">OpenAI</option>
                    <option value="gemini">Gemini</option>
                    <option value="compatible">OpenAI-Compatible / Ollama</option>
                  </select>
                  <input
                    value={llmModel}
                    onChange={(e) => setLlmModel(e.target.value)}
                    placeholder="Model ID"
                    style={{ flex: 1 }}
                  />
                </div>
                <input
                  type="password"
                  value={llmApiKey}
                  onChange={(e) => setLlmApiKey(e.target.value)}
                  placeholder="API Key (sealed in Vault)"
                />
                <input
                  value={llmBaseUrl}
                  onChange={(e) => setLlmBaseUrl(e.target.value)}
                  placeholder="Base URL (optional)"
                />
                <input
                  value={llmFallbacks}
                  onChange={(e) => setLlmFallbacks(e.target.value)}
                  placeholder="Fallback models (comma-separated)"
                />
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy}
                  onClick={() =>
                    runWrap('Saved LLM config.', async () => {
                      await client.post('/v1/settings/llm', {
                        provider: llmProvider,
                        modelId: llmModel.trim(),
                        apiKey: llmApiKey.trim() || undefined,
                        baseUrl: llmBaseUrl.trim() || undefined,
                        fallbackModels: llmFallbacks
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                      setLlmApiKey('')
                      await onReloadCore()
                    })
                  }
                >
                  Save Model Config
                </button>
              </div>
            </section>

            <section className="inline-card">
              <h2>Living Skills ({skills.length})</h2>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {skills.map((s) => (
                  <span key={s.name} className="pill ok" title={s.description}>
                    {s.name}
                  </span>
                ))}
              </div>
            </section>

            <section className="inline-card">
              <h2>External MCP Servers ({mcpServers.length})</h2>
              {mcpServers.map((s) => (
                <div
                  key={s.id}
                  className="row"
                  style={{ justifyContent: 'space-between', marginBottom: 4 }}
                >
                  <span className="muted-mono">
                    {s.name} ({s.transport})
                  </span>
                  <button
                    type="button"
                    className="btn danger"
                    style={{ fontSize: 11, padding: '2px 6px' }}
                    onClick={() =>
                      runWrap(`Removed MCP ${s.name}`, async () => {
                        await client.del(`/v1/mcp/servers/${encodeURIComponent(s.id)}`)
                        await refreshSettings()
                      })
                    }
                  >
                    Del
                  </button>
                </div>
              ))}
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <input
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                  placeholder="Name"
                  style={{ width: 95 }}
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
                    runWrap(`Added MCP ${mcpName}`, async () => {
                      await client.post('/v1/mcp/servers', {
                        name: mcpName.trim(),
                        transport: 'stdio',
                        command: mcpCmd.trim(),
                        autoSync: true,
                      })
                      setMcpName('')
                      setMcpCmd('')
                      await refreshSettings()
                    })
                  }
                >
                  Add
                </button>
              </div>
            </section>

            <section className="inline-card">
              <h2>Security &amp; Alerts ({alerts.filter((a) => !a.acknowledged).length} unread)</h2>
              <div className="row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() =>
                    runWrap('Audit chain verified OK.', async () => {
                      const r = await client.get<{ valid: boolean; count: number }>(
                        '/v1/audit/verify',
                      )
                      if (!r.valid) throw new Error('Audit hash chain mismatch!')
                    })
                  }
                >
                  Verify Audit Chain
                </button>
                <button
                  type="button"
                  className="btn warn"
                  disabled={busy}
                  onClick={() =>
                    runWrap('Rotated Vault master key.', async () => {
                      await client.post('/v1/vault/rotate')
                    })
                  }
                >
                  Rotate Vault Key
                </button>
                {alerts.some((a) => !a.acknowledged) && (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() =>
                      runWrap('All alerts acknowledged.', async () => {
                        await client.post('/v1/alerts/ack-all')
                        await refreshSettings()
                      })
                    }
                  >
                    Ack Alerts
                  </button>
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </aside>
  )
}
