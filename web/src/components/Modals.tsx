import {
  ArrowRightLeft,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  DownloadCloud,
  History,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '../api'
import { formatBytes } from '../i18n'
import type {
  ActiveTab,
  BucketInfo,
  ConnectionSummary,
  ModelPreset,
  OpsSnapshot,
  ProviderCatalogItem,
  TransferJob,
} from '../types'

// ── 1. Connect Cloud Storage + Auto-Import Modal ─────────────────────────────────────────────
export function ConnectCloudModal(props: {
  open: boolean
  initialTab: 'new' | 'discover'
  catalog: ProviderCatalogItem[]
  onClose: () => void
  onSaved: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [tab, setTab] = useState<'new' | 'discover'>(props.initialTab)
  const [provider, setProvider] = useState<ProviderCatalogItem['id']>('oss')
  const [name, setName] = useState('prod-oss')
  const [region, setRegion] = useState('oss-cn-hangzhou')
  const [endpoint, setEndpoint] = useState('')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretAccessKey, setSecretAccessKey] = useState('')
  const [defaultBucket, setDefaultBucket] = useState('')
  const [testing, setTesting] = useState(false)
  const [testRes, setTestRes] = useState<{ ok: boolean; msg: string } | null>(null)
  const [discovered, setDiscovered] = useState<
    Array<{ suggestedName: string; provider: string; region: string; detail: string }>
  >([])

  useEffect(() => {
    setTab(props.initialTab)
    if (props.open) {
      setTestRes(null)
      void apiJson<{ discovered: typeof discovered }>('/api/connections/discover')
        .then((r) => setDiscovered(r.discovered || []))
        .catch(() => setDiscovered([]))
    }
  }, [props.open, props.initialTab])

  if (!props.open) return null
  const curCat = props.catalog.find((c) => c.id === provider) || props.catalog[0]

  const selectProvider = (id: ProviderCatalogItem['id']) => {
    setProvider(id)
    const item = props.catalog.find((c) => c.id === id)
    if (item) {
      setRegion(item.defaultRegion)
      setName(`prod-${id}`)
      setEndpoint('')
      setTestRes(null)
    }
  }

  const payload = () => ({
    name: name.trim() || `prod-${provider}`,
    provider,
    region: region.trim(),
    endpoint: endpoint.trim() || undefined,
    accessKeyId: accessKeyId.trim(),
    secretAccessKey: secretAccessKey.trim(),
    defaultBucket: defaultBucket.trim() || undefined,
  })

  const handleTest = async () => {
    setTesting(true)
    setTestRes(null)
    try {
      const r = await apiJson<{
        ok: boolean
        latencyMs?: number
        buckets?: any[]
        error?: string
        hint?: string
      }>('/api/connections/test', { method: 'POST', body: JSON.stringify(payload()) })
      setTestRes({
        ok: r.ok,
        msg: r.ok
          ? `Connected in ${r.latencyMs}ms · ${r.buckets?.length ?? 0} bucket(s) visible`
          : `${r.error || 'Failed'}${r.hint ? ` — ${r.hint}` : ''}`,
      })
    } catch (err) {
      setTestRes({ ok: false, msg: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    try {
      await apiJson('/api/connections', { method: 'POST', body: JSON.stringify(payload()) })
      props.onNotify(
        `Saved connection "${payload().name}" (secrets isolated in ~/.sagent/secrets.json)`,
      )
      props.onSaved()
      props.onClose()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs">
      <div
        className="w-full max-w-xl rounded-2xl border shadow-2xl"
        style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="font-semibold text-[14px]">
            Connect Cloud Object Storage (Official SDK)
          </div>
          <button type="button" onClick={props.onClose} className="opacity-60 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div
          className="flex gap-1 border-b px-5 py-2"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            onClick={() => setTab('new')}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium ${tab === 'new' ? 'bg-sky-500/20 text-sky-400' : 'opacity-70'}`}
          >
            <Plus className="h-3.5 w-3.5" /> New Connection
          </button>
          <button
            type="button"
            onClick={() => setTab('discover')}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium ${tab === 'discover' ? 'bg-sky-500/20 text-sky-400' : 'opacity-70'}`}
          >
            <DownloadCloud className="h-3.5 w-3.5" /> Auto-Import Local Creds ({discovered.length})
          </button>
        </div>

        {tab === 'discover' ? (
          <div className="space-y-2.5 p-5">
            {discovered.length === 0 ? (
              <div className="py-8 text-center text-xs opacity-65">
                No ambient credentials found in ~/.aws, ~/.ossutilconfig, ~/.cos.yaml, rclone.conf,
                or ~/.mc/config.json.
              </div>
            ) : (
              discovered.map((d) => (
                <div
                  key={d.suggestedName}
                  className="flex items-center justify-between rounded-xl border p-3"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-canvas)',
                  }}
                >
                  <div>
                    <div className="font-semibold text-[12.5px]">
                      {d.suggestedName}{' '}
                      <span className="font-mono-num text-[11px] text-sky-400">
                        ({d.provider.toUpperCase()} · {d.region})
                      </span>
                    </div>
                    <div className="text-[11px] opacity-65">{d.detail}</div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiJson('/api/connections/import', {
                        method: 'POST',
                        body: JSON.stringify({ suggestedName: d.suggestedName }),
                      })
                      props.onNotify(`Imported ${d.suggestedName}`)
                      props.onSaved()
                      props.onClose()
                    }}
                    className="rounded-md bg-sky-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-sky-400"
                  >
                    Import
                  </button>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="space-y-3 p-5">
            <div className="grid grid-cols-3 gap-1.5">
              {props.catalog.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => selectProvider(c.id)}
                  className={`rounded-lg border px-2.5 py-2 text-left text-[12px] font-medium transition ${
                    provider === c.id
                      ? 'border-sky-500 bg-sky-500/15 text-sky-300'
                      : 'opacity-75 hover:opacity-100'
                  }`}
                  style={{ borderColor: provider === c.id ? undefined : 'var(--border-subtle)' }}
                >
                  <div className="font-mono-num text-[10px] opacity-70">{c.badge}</div>
                  <div className="truncate">{c.label}</div>
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Connection name"
                className="rounded-md border px-3 py-1.5 text-xs outline-none focus:border-sky-500"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <input
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder={curCat?.defaultRegion || 'Region'}
                list="region-suggestions"
                className="rounded-md border px-3 py-1.5 text-xs outline-none focus:border-sky-500"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <datalist id="region-suggestions">
                {(curCat?.regions || []).map((r) => (
                  <option key={r} value={r} />
                ))}
              </datalist>
            </div>

            <input
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={curCat?.endpointPlaceholder || 'Endpoint URL'}
              className="w-full rounded-md border px-3 py-1.5 text-xs outline-none focus:border-sky-500"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />

            <div className="grid grid-cols-2 gap-2.5">
              <input
                value={accessKeyId}
                onChange={(e) => setAccessKeyId(e.target.value)}
                placeholder="Access Key ID / SecretId"
                className="rounded-md border px-3 py-1.5 font-mono-num text-xs outline-none focus:border-sky-500"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <input
                type="password"
                value={secretAccessKey}
                onChange={(e) => setSecretAccessKey(e.target.value)}
                placeholder="Secret Access Key / SecretKey"
                className="rounded-md border px-3 py-1.5 font-mono-num text-xs outline-none focus:border-sky-500"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
            </div>

            <input
              value={defaultBucket}
              onChange={(e) => setDefaultBucket(e.target.value)}
              placeholder="Optional Default Bucket (required if IAM denies ListBuckets; COS include -AppID)"
              className="w-full rounded-md border px-3 py-1.5 text-xs outline-none focus:border-sky-500"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />

            {testRes && (
              <div
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                  testRes.ok
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                    : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                }`}
              >
                {testRes.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0" />
                )}
                <span>{testRes.msg}</span>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => void handleTest()}
                disabled={testing}
                className="rounded-md border px-3.5 py-1.5 text-xs font-medium hover:border-sky-500"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                {testing ? 'Testing...' : 'Test Live Connection'}
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                className="rounded-md bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400"
              >
                Save Connection
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ── 2. AI Model Presets Modal (China + Global + Local Ollama) ────────────────────────────────
export function ModelSetupModal(props: {
  open: boolean
  presets: ModelPreset[]
  onClose: () => void
  onSaved: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [selectedId, setSelectedId] = useState('deepseek')
  const [modelId, setModelId] = useState('deepseek-chat')
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com/v1')
  const [apiKey, setApiKey] = useState('')
  const [testRes, setTestRes] = useState<{ ok: boolean; msg: string } | null>(null)
  const [testing, setTesting] = useState(false)

  if (!props.open) return null
  const preset = props.presets.find((p) => p.id === selectedId) || props.presets[0]

  const pickPreset = (p: ModelPreset) => {
    setSelectedId(p.id)
    setModelId(p.defaultModel)
    setBaseUrl(p.baseUrl || '')
    setTestRes(null)
  }

  const handleTest = async () => {
    if (!preset) return
    setTesting(true)
    setTestRes(null)
    try {
      const r = await apiJson<{ ok: boolean; message?: string; error?: string }>(
        '/api/test-model',
        {
          method: 'POST',
          body: JSON.stringify({
            provider: preset.provider,
            apiKey: apiKey.trim() || undefined,
            baseUrl: baseUrl.trim() || undefined,
          }),
        },
      )
      setTestRes({ ok: r.ok, msg: r.message || r.error || (r.ok ? 'Verified' : 'Failed') })
    } catch (err) {
      setTestRes({ ok: false, msg: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    if (!preset) return
    await apiJson('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        provider: preset.provider,
        model: modelId.trim() || preset.defaultModel,
        apiKey: apiKey.trim() || undefined,
        baseUrl: baseUrl.trim() || undefined,
      }),
    })
    props.onNotify(`AI Model saved: ${preset.label} (${modelId})`)
    props.onSaved()
    props.onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs">
      <div
        className="w-full max-w-2xl rounded-2xl border shadow-2xl"
        style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 font-semibold text-[14px]">
            <Cpu className="h-4 w-4 text-sky-400" /> Configure AI Copilot Model
          </div>
          <button type="button" onClick={props.onClose} className="opacity-60 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {props.presets.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => pickPreset(p)}
                className={`rounded-lg border px-2.5 py-2 text-left text-[11.5px] font-medium transition ${
                  selectedId === p.id
                    ? 'border-sky-500 bg-sky-500/15 text-sky-300'
                    : 'opacity-75 hover:opacity-100'
                }`}
                style={{ borderColor: selectedId === p.id ? undefined : 'var(--border-subtle)' }}
              >
                <div className="truncate">{p.label}</div>
              </button>
            ))}
          </div>

          {preset && <div className="text-xs opacity-70">{preset.hint}</div>}

          <div className="grid grid-cols-2 gap-2.5">
            <input
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              list="model-suggestions"
              placeholder="Model ID"
              className="rounded-md border px-3 py-1.5 font-mono-num text-xs outline-none focus:border-sky-500"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
            <datalist id="model-suggestions">
              {(preset?.models || []).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                preset?.needsKey
                  ? 'API Key (stored in secrets.json)'
                  : 'Optional (Ollama needs no key)'
              }
              className="rounded-md border px-3 py-1.5 font-mono-num text-xs outline-none focus:border-sky-500"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
          </div>

          {preset?.provider === 'compatible' && (
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="Base URL (https://.../v1)"
              className="w-full rounded-md border px-3 py-1.5 font-mono-num text-xs outline-none focus:border-sky-500"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
          )}

          {testRes && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs ${
                testRes.ok
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
              }`}
            >
              {testRes.msg}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={testing}
              className="rounded-md border px-3.5 py-1.5 text-xs font-medium hover:border-sky-500"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {testing ? 'Verifying...' : 'Verify Key'}
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              className="rounded-md bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400"
            >
              Save Model
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── 3. Cross-Cloud Copy / Prefix Sync Modal ──────────────────────────────────────────────────
export function CopySyncModal(props: {
  open: boolean
  sourceConn: string
  sourceBucket: string
  sourcePrefix: string
  sourceKeys: string[]
  connections: ConnectionSummary[]
  bucketsByConn: Record<string, BucketInfo[]>
  onClose: () => void
  onStarted: (job: TransferJob) => void
}) {
  const [destConn, setDestConn] = useState(props.sourceConn)
  const [destBucket, setDestBucket] = useState(props.sourceBucket)
  const [destPrefix, setDestPrefix] = useState('backups/')
  const [storageClass, setStorageClass] = useState('')

  useEffect(() => {
    if (props.open) {
      setDestConn(props.sourceConn)
      const list = props.bucketsByConn[props.sourceConn] || []
      const alt = list.find((b) => b.name !== props.sourceBucket)?.name || props.sourceBucket
      setDestBucket(alt)
    }
  }, [props.open, props.sourceConn, props.sourceBucket, props.bucketsByConn])

  if (!props.open) return null
  const isCopy = props.sourceKeys.length > 0

  const handleStart = async () => {
    const res = isCopy
      ? await apiJson<{ job: TransferJob }>('/api/transfers/copy', {
          method: 'POST',
          body: JSON.stringify({
            sourceConn: props.sourceConn,
            sourceBucket: props.sourceBucket,
            sourceKeys: props.sourceKeys,
            destConn,
            destBucket,
            destPrefix,
            storageClass: storageClass || undefined,
          }),
        })
      : await apiJson<{ job: TransferJob }>('/api/transfers/sync', {
          method: 'POST',
          body: JSON.stringify({
            sourceConn: props.sourceConn,
            sourceBucket: props.sourceBucket,
            sourcePrefix: props.sourcePrefix,
            destConn,
            destBucket,
            destPrefix,
            storageClass: storageClass || undefined,
          }),
        })
    props.onStarted(res.job)
    props.onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs">
      <div
        className="w-full max-w-lg rounded-2xl border shadow-2xl"
        style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 font-semibold text-[14px]">
            <ArrowRightLeft className="h-4 w-4 text-sky-400" />
            {isCopy
              ? `Copy ${props.sourceKeys.length} Selected Object(s)`
              : 'Cross-Cloud Streaming Prefix Sync'}
          </div>
          <button type="button" onClick={props.onClose} className="opacity-60 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-5 text-xs">
          <div
            className="rounded-lg border p-2.5 font-mono-num"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            Source: {props.sourceConn}/{props.sourceBucket}/
            {isCopy ? `(${props.sourceKeys.length} files)` : props.sourcePrefix || '*'}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <select
              value={destConn}
              onChange={(e) => setDestConn(e.target.value)}
              className="rounded-md border px-2.5 py-1.5"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              {props.connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.provider})
                </option>
              ))}
            </select>
            <input
              value={destBucket}
              onChange={(e) => setDestBucket(e.target.value)}
              list="dest-buckets"
              placeholder="Destination Bucket"
              className="rounded-md border px-2.5 py-1.5"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
            <datalist id="dest-buckets">
              {(props.bucketsByConn[destConn] || []).map((b) => (
                <option key={b.name} value={b.name} />
              ))}
            </datalist>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <input
              value={destPrefix}
              onChange={(e) => setDestPrefix(e.target.value)}
              placeholder="Destination prefix (e.g. archive/)"
              className="rounded-md border px-2.5 py-1.5 font-mono-num"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
            <select
              value={storageClass}
              onChange={(e) => setStorageClass(e.target.value)}
              className="rounded-md border px-2.5 py-1.5"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              <option value="">Keep original StorageClass</option>
              <option value="STANDARD">STANDARD</option>
              <option value="STANDARD_IA">STANDARD_IA</option>
              <option value="GLACIER_IR">GLACIER_IR</option>
            </select>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={props.onClose}
              className="rounded-md border px-3 py-1.5"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleStart()}
              className="rounded-md bg-sky-500 px-4 py-1.5 font-semibold text-slate-950 hover:bg-sky-400"
            >
              Start Streaming Transfer
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── 4. Safe Fix LCS Diff & Terraform Modal ───────────────────────────────────────────────────
export function SafeFixDiffModal(props: {
  snapshot: OpsSnapshot | null
  conn: string
  onClose: () => void
  onApplied: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [applying, setApplying] = useState(false)
  const [copiedTf, setCopiedTf] = useState(false)
  if (!props.snapshot) return null
  const snap = props.snapshot

  const handleApply = async () => {
    setApplying(true)
    try {
      await apiJson('/api/ops/fix/apply', {
        method: 'POST',
        body: JSON.stringify({ conn: props.conn, snapshotId: snap.id }),
      })
      props.onNotify(`Applied safe fix & saved rollback snapshot ${snap.id}`)
      props.onApplied()
      props.onClose()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setApplying(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border shadow-2xl"
        style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div>
            <div className="font-semibold text-[14px]">
              Safe Mutation Protocol — Diff & Terraform Preview
            </div>
            <div className="font-mono-num text-[11px] opacity-65">
              Snapshot {snap.id} · s3://{snap.bucket} · 1-Click Rollback Guaranteed
            </div>
          </div>
          <button type="button" onClick={props.onClose} className="opacity-60 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <div className="font-semibold text-[13px]">{snap.title}</div>

          <div>
            <div className="mb-1 text-[11px] font-semibold uppercase opacity-60">
              Unified Structural Diff
            </div>
            <pre
              className="max-h-56 overflow-auto rounded-lg border p-3 font-mono-num text-[11.5px]"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              {snap.diff.split('\n').map((ln, i) => (
                <div
                  key={i}
                  className={
                    ln.startsWith('+ ')
                      ? 'text-emerald-400'
                      : ln.startsWith('- ')
                        ? 'text-rose-400'
                        : 'opacity-75'
                  }
                >
                  {ln}
                </div>
              ))}
            </pre>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase opacity-60">
                Equivalent Terraform HCL
              </span>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(snap.terraformHcl)
                  setCopiedTf(true)
                  setTimeout(() => setCopiedTf(false), 1500)
                }}
                className="flex items-center gap-1 text-[11px] text-sky-400"
              >
                {copiedTf ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                Copy HCL
              </button>
            </div>
            <pre
              className="overflow-auto rounded-lg border p-3 font-mono-num text-[11.5px] text-sky-300"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              {snap.terraformHcl}
            </pre>
          </div>
        </div>

        <div
          className="flex justify-end gap-2 border-t px-5 py-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            onClick={props.onClose}
            className="rounded-md border px-3.5 py-1.5 text-xs"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleApply()}
            disabled={applying}
            className="rounded-md bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
          >
            {applying ? 'Applying...' : 'Apply & Keep Snapshot'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── 5. Snapshots & Inline 2-Step Rollback Modal ──────────────────────────────────────────────
export function SnapshotsModal(props: {
  open: boolean
  onClose: () => void
  onRolledBack: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [snaps, setSnaps] = useState<OpsSnapshot[]>([])
  const [confirmId, setConfirmId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await apiJson<{ opsSnapshots: OpsSnapshot[] }>('/api/ops/snapshots')
    setSnaps(res.opsSnapshots || [])
  }, [])

  useEffect(() => {
    if (props.open) {
      setConfirmId(null)
      void load()
    }
  }, [props.open, load])

  if (!props.open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs">
      <div
        className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-2xl border shadow-2xl"
        style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 font-semibold text-[14px]">
            <History className="h-4 w-4 text-sky-400" /> Pre-Flight Snapshots & 1-Click Rollback
          </div>
          <button type="button" onClick={props.onClose} className="opacity-60 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-2.5 overflow-y-auto p-5">
          {snaps.length === 0 ? (
            <div className="py-10 text-center text-xs opacity-60">
              No mutation snapshots yet. Use Audit → Preview Safe Fix to apply tracked changes.
            </div>
          ) : (
            snaps.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between gap-3 rounded-xl border p-3 text-xs"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <div className="min-w-0">
                  <div className="font-semibold">{s.title}</div>
                  <div className="font-mono-num text-[11px] opacity-65">
                    {s.id} · {s.connectionId}/{s.bucket} · {s.createdAt.slice(0, 19)}
                    {s.rolledBackAt ? ' · ROLLED BACK' : s.applied ? ' · APPLIED' : ' · PREVIEW'}
                  </div>
                </div>
                {s.applied && !s.rolledBackAt && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (confirmId !== s.id) {
                        setConfirmId(s.id)
                        return
                      }
                      await apiJson(`/api/ops/snapshots/${encodeURIComponent(s.id)}/rollback`, {
                        method: 'POST',
                        body: JSON.stringify({ conn: s.connectionId }),
                      })
                      props.onNotify(`Rolled back ${s.id}`)
                      setConfirmId(null)
                      void load()
                      props.onRolledBack()
                    }}
                    className={`flex shrink-0 items-center gap-1 rounded-md px-3 py-1.5 font-semibold ${
                      confirmId === s.id
                        ? 'bg-rose-500 text-white'
                        : 'border border-amber-500/40 bg-amber-500/10 text-amber-300'
                    }`}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {confirmId === s.id ? 'Confirm Rollback?' : 'Rollback'}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

// ── 6. Command Palette (⌘K) ──────────────────────────────────────────────────────────────────
export function CommandPaletteModal(props: {
  open: boolean
  connections: ConnectionSummary[]
  bucketsByConn: Record<string, BucketInfo[]>
  onClose: () => void
  onSelectBucket: (conn: string, bucket: string) => void
  onSelectTab: (tab: ActiveTab) => void
  onOpenConnect: () => void
  onOpenModel: () => void
  onToggleTheme: () => void
  onToggleCopilot: () => void
}) {
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (props.open) setQuery('')
  }, [props.open])

  if (!props.open) return null

  const items: Array<{ id: string; label: string; group: string; run: () => void }> = [
    {
      id: 'tab-objects',
      label: 'Switch to Objects Explorer',
      group: 'Views',
      run: () => props.onSelectTab('objects'),
    },
    {
      id: 'tab-analytics',
      label: 'Switch to Space & Cost Treemap',
      group: 'Views',
      run: () => props.onSelectTab('analytics'),
    },
    {
      id: 'tab-lakehouse',
      label: 'Switch to Cloud Lakehouse Inspector',
      group: 'Views',
      run: () => props.onSelectTab('lakehouse'),
    },
    {
      id: 'tab-gov',
      label: 'Switch to Audit, Undelete & CORS Probe',
      group: 'Views',
      run: () => props.onSelectTab('governance'),
    },
    {
      id: 'act-connect',
      label: 'Connect Cloud Storage (AWS / OSS / COS / R2 / MinIO)',
      group: 'Actions',
      run: props.onOpenConnect,
    },
    {
      id: 'act-model',
      label: 'Configure AI Copilot Model (DeepSeek / Qwen / Claude / Ollama)',
      group: 'Actions',
      run: props.onOpenModel,
    },
    {
      id: 'act-copilot',
      label: 'Toggle AI Copilot Sidebar (⌘L)',
      group: 'Actions',
      run: props.onToggleCopilot,
    },
    {
      id: 'act-theme',
      label: 'Toggle Dark / Light Theme',
      group: 'Actions',
      run: props.onToggleTheme,
    },
  ]
  for (const c of props.connections) {
    for (const b of props.bucketsByConn[c.id] || []) {
      items.push({
        id: `bk-${c.id}-${b.name}`,
        label: `Open bucket ${c.name} / ${b.name}`,
        group: 'Buckets',
        run: () => props.onSelectBucket(c.id, b.name),
      })
    }
  }

  const q = query.trim().toLowerCase()
  const filtered = q ? items.filter((it) => it.label.toLowerCase().includes(q)) : items

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-24 p-4 backdrop-blur-xs"
      onClick={props.onClose}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-2xl border shadow-2xl"
        style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center gap-2 border-b px-4 py-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <Search className="h-4 w-4 opacity-55" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to bucket, view, or action..."
            className="flex-1 bg-transparent text-[13px] outline-none"
          />
          <span className="font-mono-num text-[11px] opacity-50">ESC</span>
        </div>
        <div className="max-h-80 overflow-y-auto p-2">
          {filtered.map((it) => (
            <button
              key={it.id}
              type="button"
              onClick={() => {
                it.run()
                props.onClose()
              }}
              className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-[12.5px] transition hover:bg-sky-500/15"
            >
              <span>{it.label}</span>
              <span className="font-mono-num text-[10.5px] opacity-55">{it.group}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

// ── 7. Transfer Queue Drawer ─────────────────────────────────────────────────────────────────
export function TransfersDrawer(props: {
  open: boolean
  jobs: TransferJob[]
  onClose: () => void
}) {
  if (!props.open) return null
  return (
    <div
      className="fixed right-4 bottom-10 z-40 w-[440px] max-w-[92vw] overflow-hidden rounded-xl border shadow-2xl"
      style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
    >
      <div
        className="flex items-center justify-between border-b px-3.5 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span className="font-semibold text-[12.5px]">
          Background Transfer Queue ({props.jobs.length})
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void apiJson('/api/transfers/clear', { method: 'POST' })}
            className="flex items-center gap-1 text-[11px] opacity-70 hover:opacity-100"
          >
            <Trash2 className="h-3 w-3" /> Clear
          </button>
          <button type="button" onClick={props.onClose} className="opacity-60 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="max-h-64 space-y-2 overflow-y-auto p-3">
        {props.jobs.length === 0 ? (
          <div className="py-6 text-center text-xs opacity-60">No transfers yet.</div>
        ) : (
          props.jobs.map((j) => {
            const pct =
              j.bytesTotal > 0
                ? Math.min(100, Math.round((j.bytesDone / j.bytesTotal) * 100))
                : j.itemsTotal > 0
                  ? Math.round((j.itemsDone / j.itemsTotal) * 100)
                  : j.status === 'completed'
                    ? 100
                    : 0
            return (
              <div
                key={j.id}
                className="rounded-lg border p-2.5 text-[11.5px]"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold">{j.title}</span>
                  <span
                    className={`font-mono-num text-[10.5px] uppercase ${
                      j.status === 'completed'
                        ? 'text-emerald-400'
                        : j.status === 'failed'
                          ? 'text-rose-400'
                          : 'text-sky-400'
                    }`}
                  >
                    {j.status}
                  </span>
                </div>
                <div
                  className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full"
                  style={{ backgroundColor: 'var(--bg-elevated)' }}
                >
                  <div
                    className={`h-full transition-all ${j.status === 'failed' ? 'bg-rose-500' : 'bg-sky-400'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="mt-1 flex justify-between font-mono-num text-[10.5px] opacity-70">
                  <span>
                    {j.itemsDone}/{j.itemsTotal} · {formatBytes(j.bytesDone)}
                    {j.speedBytesPerSec > 0 ? ` · ${formatBytes(j.speedBytesPerSec)}/s` : ''}
                  </span>
                  {j.status === 'running' && (
                    <button
                      type="button"
                      onClick={() =>
                        void apiJson(`/api/transfers/${encodeURIComponent(j.id)}/cancel`, {
                          method: 'POST',
                        })
                      }
                      className="text-rose-400 hover:underline"
                    >
                      Cancel
                    </button>
                  )}
                </div>
                {j.error && <div className="mt-1 text-[10.5px] text-rose-400">{j.error}</div>}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
