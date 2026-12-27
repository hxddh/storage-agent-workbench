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
  Sparkles,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type {
  ActiveTab,
  BucketInfo,
  ConnectionSummary,
  ModelPreset,
  OpsSnapshot,
  ProviderCatalogItem,
  TransferJob,
} from '../types'

const INPUT_CLS =
  'rounded-lg border px-3 py-2 text-xs outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15'

// ── 1. Connect Cloud Storage + Auto-Import Modal ─────────────────────────────────────────────
export function ConnectCloudModal(props: {
  lang: Lang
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
          ? props.lang === 'zh'
            ? `连接成功 (${r.latencyMs}ms) · 发现 ${r.buckets?.length ?? 0} 个存储桶`
            : `Connected in ${r.latencyMs}ms · ${r.buckets?.length ?? 0} bucket(s) visible`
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
        props.lang === 'zh'
          ? `已保存连接「${payload().name}」`
          : `Saved connection "${payload().name}"`,
      )
      props.onSaved()
      props.onClose()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        className="surface-modal animate-modal w-full max-w-xl overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div>
            <div className="font-semibold text-[14.5px] tracking-tight">
              {t(props.lang, 'connectModalTitle')}
            </div>
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, 'connectModalSub')}
            </div>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-lg p-1.5"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div
          className="flex items-center border-b px-5 py-2.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div
            className="inline-flex items-center gap-0.5 rounded-xl p-1"
            style={{ backgroundColor: 'var(--bg-elevated)' }}
          >
            <button
              type="button"
              onClick={() => setTab('new')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition-all ${
                tab === 'new' ? 'shadow-xs' : 'opacity-70 hover:opacity-100'
              }`}
              style={{
                backgroundColor: tab === 'new' ? 'var(--bg-panel)' : 'transparent',
                color: tab === 'new' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              <Plus className="h-3.5 w-3.5" /> {t(props.lang, 'newConnTab')}
            </button>
            <button
              type="button"
              onClick={() => setTab('discover')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition-all ${
                tab === 'discover' ? 'shadow-xs' : 'opacity-70 hover:opacity-100'
              }`}
              style={{
                backgroundColor: tab === 'discover' ? 'var(--bg-panel)' : 'transparent',
                color: tab === 'discover' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              <DownloadCloud className="h-3.5 w-3.5" /> {t(props.lang, 'discoverTab')} (
              {discovered.length})
            </button>
          </div>
        </div>

        {tab === 'discover' ? (
          <div className="space-y-2.5 p-5">
            {discovered.length === 0 ? (
              <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                {t(props.lang, 'noCredsFound')}
              </div>
            ) : (
              discovered.map((d) => (
                <div
                  key={d.suggestedName}
                  className="flex items-center justify-between rounded-xl border p-3.5"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-canvas)',
                  }}
                >
                  <div>
                    <div className="font-semibold text-[12.5px]">
                      {d.suggestedName}{' '}
                      <span className="font-mono-num text-[11px] text-indigo-600 dark:text-indigo-400">
                        ({d.provider.toUpperCase()} · {d.region})
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {d.detail}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiJson('/api/connections/import', {
                        method: 'POST',
                        body: JSON.stringify({ suggestedName: d.suggestedName }),
                      })
                      props.onNotify(
                        props.lang === 'zh'
                          ? `已导入 ${d.suggestedName}`
                          : `Imported ${d.suggestedName}`,
                      )
                      props.onSaved()
                      props.onClose()
                    }}
                    className="btn-primary rounded-lg px-3.5 py-1.5 text-xs font-medium"
                  >
                    {t(props.lang, 'importBtn')}
                  </button>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="space-y-3.5 p-5">
            <div className="grid grid-cols-3 gap-2">
              {props.catalog.map((c) => {
                const active = provider === c.id
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => selectProvider(c.id)}
                    className={`rounded-xl border px-3 py-2 text-left text-[12px] font-medium transition-all ${
                      active
                        ? 'border-indigo-500/60 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                        : 'opacity-80 hover:opacity-100'
                    }`}
                    style={{
                      borderColor: active ? undefined : 'var(--border-subtle)',
                      backgroundColor: active ? undefined : 'var(--bg-canvas)',
                    }}
                  >
                    <div
                      className="font-mono-num text-[10px] font-semibold"
                      style={{ color: active ? undefined : 'var(--text-muted)' }}
                    >
                      {c.badge}
                    </div>
                    <div className="truncate">{c.label}</div>
                  </button>
                )
              })}
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={props.lang === 'zh' ? '连接名称' : 'Connection name'}
                className={INPUT_CLS}
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <input
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder={curCat?.defaultRegion || 'Region'}
                list="region-suggestions"
                className={INPUT_CLS}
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
              className={`w-full ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />

            <div className="grid grid-cols-2 gap-2.5">
              <input
                value={accessKeyId}
                onChange={(e) => setAccessKeyId(e.target.value)}
                placeholder="Access Key ID / SecretId"
                className={`font-mono-num ${INPUT_CLS}`}
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <input
                type="password"
                value={secretAccessKey}
                onChange={(e) => setSecretAccessKey(e.target.value)}
                placeholder="Secret Access Key / SecretKey"
                className={`font-mono-num ${INPUT_CLS}`}
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
            </div>

            <input
              value={defaultBucket}
              onChange={(e) => setDefaultBucket(e.target.value)}
              placeholder={
                props.lang === 'zh'
                  ? '可选：默认存储桶（无 ListBuckets 权限时必填；COS 需含 -AppID）'
                  : 'Optional Default Bucket (required if IAM denies ListBuckets; COS include -AppID)'
              }
              className={`w-full ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />

            {testRes && (
              <div
                className={`flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs ${
                  testRes.ok
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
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
                className="btn-ghost rounded-lg border px-3.5 py-1.5 text-xs font-medium"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                {testing ? t(props.lang, 'testingConn') : t(props.lang, 'testConn')}
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                className="btn-primary rounded-lg px-4 py-1.5 text-xs font-medium"
              >
                {t(props.lang, 'saveConn')}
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
  lang: Lang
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
    props.onNotify(
      props.lang === 'zh'
        ? `已保存模型：${preset.label} (${modelId})`
        : `AI Model saved: ${preset.label} (${modelId})`,
    )
    props.onSaved()
    props.onClose()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        className="surface-modal animate-modal w-full max-w-2xl overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 font-semibold text-[14.5px] tracking-tight">
            <Cpu className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />{' '}
            {t(props.lang, 'modelModalTitle')}
          </div>
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-lg p-1.5"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {props.presets.map((p) => {
              const active = selectedId === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => pickPreset(p)}
                  className={`rounded-xl border px-3 py-2 text-left text-[12px] font-medium transition-all ${
                    active
                      ? 'border-indigo-500/60 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                      : 'opacity-80 hover:opacity-100'
                  }`}
                  style={{
                    borderColor: active ? undefined : 'var(--border-subtle)',
                    backgroundColor: active ? undefined : 'var(--bg-canvas)',
                  }}
                >
                  <div className="truncate">{p.label}</div>
                </button>
              )
            })}
          </div>

          {preset && (
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {preset.hint}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            <input
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              list="model-suggestions"
              placeholder="Model ID"
              className={`font-mono-num ${INPUT_CLS}`}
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
              className={`font-mono-num ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
          </div>

          {preset?.provider === 'compatible' && (
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="Base URL (https://.../v1)"
              className={`w-full font-mono-num ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
          )}

          {testRes && (
            <div
              className={`rounded-xl border px-3.5 py-2.5 text-xs ${
                testRes.ok
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
              }`}
            >
              {testRes.msg}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={testing}
              className="btn-ghost rounded-lg border px-3.5 py-1.5 text-xs font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {testing ? t(props.lang, 'verifying') : t(props.lang, 'verifyKey')}
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              className="btn-primary rounded-lg px-4 py-1.5 text-xs font-medium"
            >
              {t(props.lang, 'saveModel')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── 3. Cross-Cloud Copy / Prefix Sync Modal ──────────────────────────────────────────────────
export function CopySyncModal(props: {
  lang: Lang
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        className="surface-modal animate-modal w-full max-w-lg overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 font-semibold text-[14.5px] tracking-tight">
            <ArrowRightLeft className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            {isCopy
              ? `${t(props.lang, 'copySelectedTitle')} (${props.sourceKeys.length})`
              : t(props.lang, 'copySyncTitle')}
          </div>
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-lg p-1.5"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 p-5 text-xs">
          <div
            className="rounded-xl border p-3 font-mono-num"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            {props.lang === 'zh' ? '源路径' : 'Source'}: {props.sourceConn}/{props.sourceBucket}/
            {isCopy ? `(${props.sourceKeys.length})` : props.sourcePrefix || '*'}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <select
              value={destConn}
              onChange={(e) => setDestConn(e.target.value)}
              className={INPUT_CLS}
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
              placeholder={props.lang === 'zh' ? '目标存储桶' : 'Destination Bucket'}
              className={INPUT_CLS}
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
              placeholder={props.lang === 'zh' ? '目标前缀 (如 archive/)' : 'Destination prefix'}
              className={`font-mono-num ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
            <select
              value={storageClass}
              onChange={(e) => setStorageClass(e.target.value)}
              className={INPUT_CLS}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              <option value="">
                {props.lang === 'zh' ? '保留原存储类型' : 'Keep original StorageClass'}
              </option>
              <option value="STANDARD">STANDARD</option>
              <option value="STANDARD_IA">STANDARD_IA</option>
              <option value="GLACIER_IR">GLACIER_IR</option>
            </select>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={props.onClose}
              className="btn-ghost rounded-lg border px-3.5 py-1.5 font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {t(props.lang, 'cancel')}
            </button>
            <button
              type="button"
              onClick={() => void handleStart()}
              className="btn-accent rounded-lg px-4 py-1.5 font-medium"
            >
              {t(props.lang, 'startTransfer')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── 4. Safe Fix LCS Diff & Terraform Modal ───────────────────────────────────────────────────
export function SafeFixDiffModal(props: {
  lang: Lang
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
      props.onNotify(
        props.lang === 'zh'
          ? `已应用修复并保留快照 ${snap.id}`
          : `Applied safe fix & saved rollback snapshot ${snap.id}`,
      )
      props.onApplied()
      props.onClose()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setApplying(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        className="surface-modal animate-modal flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div>
            <div className="font-semibold text-[14.5px] tracking-tight">
              {t(props.lang, 'safeFixTitle')}
            </div>
            <div
              className="mt-0.5 font-mono-num text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              {snap.id} · s3://{snap.bucket}
            </div>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-lg p-1.5"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <div className="font-semibold text-[13.5px]">{snap.title}</div>

          <div>
            <div
              className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              {t(props.lang, 'unifiedDiff')}
            </div>
            <pre
              className="max-h-56 overflow-auto rounded-xl border p-3.5 font-mono-num text-[11.5px] leading-relaxed"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              {snap.diff.split('\n').map((ln, i) => (
                <div
                  key={i}
                  className={
                    ln.startsWith('+ ')
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : ln.startsWith('- ')
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'opacity-75'
                  }
                >
                  {ln}
                </div>
              ))}
            </pre>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span
                className="text-[10.5px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                {t(props.lang, 'terraformHcl')}
              </span>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(snap.terraformHcl)
                  setCopiedTf(true)
                  setTimeout(() => setCopiedTf(false), 1500)
                }}
                className="flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {copiedTf ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                {copiedTf ? t(props.lang, 'copied') : t(props.lang, 'copyHcl')}
              </button>
            </div>
            <pre
              className="overflow-auto rounded-xl border p-3.5 font-mono-num text-[11.5px] leading-relaxed text-indigo-700 dark:text-indigo-300"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              {snap.terraformHcl}
            </pre>
          </div>
        </div>

        <div
          className="flex justify-end gap-2 border-t px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-lg border px-3.5 py-1.5 text-xs font-medium"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {t(props.lang, 'cancel')}
          </button>
          <button
            type="button"
            onClick={() => void handleApply()}
            disabled={applying}
            className="btn-accent rounded-lg px-4 py-1.5 text-xs font-medium"
          >
            {applying ? t(props.lang, 'applying') : t(props.lang, 'applyKeepSnap')}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── 5. Snapshots & Inline 2-Step Rollback Modal ──────────────────────────────────────────────
export function SnapshotsModal(props: {
  lang: Lang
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        className="surface-modal animate-modal flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 font-semibold text-[14.5px] tracking-tight">
            <History className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />{' '}
            {t(props.lang, 'snapshotsTitle')}
          </div>
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-lg p-1.5"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-2.5 overflow-y-auto p-5">
          {snaps.length === 0 ? (
            <div className="py-12 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, 'noSnapshots')}
            </div>
          ) : (
            snaps.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between gap-3 rounded-xl border p-3.5 text-xs"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <div className="min-w-0">
                  <div className="font-semibold">{s.title}</div>
                  <div
                    className="mt-0.5 font-mono-num text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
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
                      props.onNotify(
                        props.lang === 'zh' ? `已回滚快照 ${s.id}` : `Rolled back ${s.id}`,
                      )
                      setConfirmId(null)
                      void load()
                      props.onRolledBack()
                    }}
                    className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
                      confirmId === s.id
                        ? 'bg-rose-600 text-white hover:bg-rose-500'
                        : 'border border-amber-500/35 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-300'
                    }`}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {confirmId === s.id
                      ? t(props.lang, 'confirmRollback')
                      : t(props.lang, 'rollback')}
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

// ── 6. Raycast-Grade Unified Command + AI Intent Bar (⌘K) ────────────────────────────────────
export function CommandPaletteModal(props: {
  lang: Lang
  open: boolean
  connections: ConnectionSummary[]
  bucketsByConn: Record<string, BucketInfo[]>
  onClose: () => void
  onSelectBucket: (conn: string, bucket: string) => void
  onSelectTab: (tab: ActiveTab) => void
  onOpenInsightsMode?: (mode: 'space' | 'lakehouse') => void
  onOpenGovTool?: (tool: 'undelete' | 'cors' | 'xray', xrayUrl?: string) => void
  onJumpUri?: (uri: string) => void
  onAskCopilot?: (prompt: string) => void
  onOpenConnect: () => void
  onOpenModel: () => void
  onToggleTheme: () => void
  onToggleCopilot: () => void
  onToggleSidebar: () => void
}) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    if (props.open) {
      setQuery('')
      setActiveIndex(0)
    }
  }, [props.open])

  if (!props.open) return null

  const zh = props.lang === 'zh'
  const raw = query.trim()
  const q = raw.toLowerCase()

  const items: Array<{
    id: string
    label: string
    hint?: string
    group: string
    accent?: boolean
    run: () => void
  }> = [
    {
      id: 'tab-objects',
      label: zh ? '文件浏览 (Files)' : 'Switch to Files',
      group: zh ? '视图' : 'Views',
      run: () => props.onSelectTab('objects'),
    },
    {
      id: 'tab-analytics',
      label: zh ? '洞察：空间与成本热图' : 'Insights: Space & Cost Treemap',
      group: zh ? '视图' : 'Views',
      run: () => {
        props.onSelectTab('insights')
        props.onOpenInsightsMode?.('space')
      },
    },
    {
      id: 'tab-lakehouse',
      label: zh
        ? '洞察：云端数据湖透视 (Delta / Iceberg)'
        : 'Insights: Cloud Lakehouse (Delta / Iceberg)',
      group: zh ? '视图' : 'Views',
      run: () => {
        props.onSelectTab('insights')
        props.onOpenInsightsMode?.('lakehouse')
      },
    },
    {
      id: 'tab-gov',
      label: zh ? '治理：安全与成本体检' : 'Guard: Security & Cost Audit',
      group: zh ? '视图' : 'Views',
      run: () => props.onSelectTab('governance'),
    },
    {
      id: 'tab-undelete',
      label: zh ? '诊断工具：误删恢复 (Time-Travel Undelete)' : 'Diagnostics: Time-Travel Undelete',
      group: zh ? '诊断' : 'Tools',
      run: () => {
        props.onSelectTab('governance')
        props.onOpenGovTool?.('undelete')
      },
    },
    {
      id: 'tab-cors',
      label: zh ? '诊断工具：CORS 跨域预检探针' : 'Diagnostics: CORS Preflight Probe',
      group: zh ? '诊断' : 'Tools',
      run: () => {
        props.onSelectTab('governance')
        props.onOpenGovTool?.('cors')
      },
    },
    {
      id: 'tab-xray',
      label: zh ? '诊断工具：预签名 URL 403 透视' : 'Diagnostics: Presigned URL X-Ray',
      group: zh ? '诊断' : 'Tools',
      run: () => {
        props.onSelectTab('governance')
        props.onOpenGovTool?.('xray')
      },
    },
    {
      id: 'act-connect',
      label: zh
        ? '连接云存储 (AWS / OSS / COS / R2 / MinIO) (⌘N)'
        : 'Connect Cloud Storage (AWS / OSS / COS / R2 / MinIO) (⌘N)',
      group: zh ? '操作' : 'Actions',
      run: props.onOpenConnect,
    },
    {
      id: 'act-model',
      label: zh
        ? '配置 AI Copilot 模型 (DeepSeek / Qwen / Claude / Ollama)'
        : 'Configure AI Copilot Model (DeepSeek / Qwen / Claude / Ollama)',
      group: zh ? '操作' : 'Actions',
      run: props.onOpenModel,
    },
    {
      id: 'act-copilot',
      label: zh ? '展开 / 收起 AI Copilot (⌘L)' : 'Toggle AI Copilot Sidebar (⌘L)',
      group: zh ? '操作' : 'Actions',
      run: props.onToggleCopilot,
    },
    {
      id: 'act-sidebar',
      label: zh ? '展开 / 收起左侧边栏 (⌘B)' : 'Toggle Left Sidebar (⌘B)',
      group: zh ? '操作' : 'Actions',
      run: props.onToggleSidebar,
    },
    {
      id: 'act-theme',
      label: zh ? '切换深色 / 浅色外观' : 'Toggle Dark / Light Theme',
      group: zh ? '操作' : 'Actions',
      run: props.onToggleTheme,
    },
  ]
  for (const c of props.connections) {
    for (const b of props.bucketsByConn[c.id] || []) {
      items.push({
        id: `bk-${c.id}-${b.name}`,
        label: `${c.name} / ${b.name}`,
        group: zh ? '存储桶' : 'Buckets',
        run: () => props.onSelectBucket(c.id, b.name),
      })
    }
  }

  // Smart intent items when the user pastes a storage URI, presigned URL, or types natural language
  const smartItems: typeof items = []
  if (/^(s3|oss|cos):\/\/.+/i.test(raw) && props.onJumpUri) {
    smartItems.push({
      id: 'smart-uri',
      label: `${t(props.lang, 'openUriAction')}：${raw}`,
      group: 'URI',
      accent: true,
      run: () => props.onJumpUri?.(raw),
    })
  }
  if (
    /^https?:\/\/.+/i.test(raw) &&
    /(x-amz-|signature=|ossaccesskeyid=|q-signature=|expires=)/i.test(raw) &&
    props.onOpenGovTool
  ) {
    smartItems.push({
      id: 'smart-xray',
      label: t(props.lang, 'xrayUrlAction'),
      hint: raw.slice(0, 48),
      group: 'X-Ray',
      accent: true,
      run: () => {
        props.onSelectTab('governance')
        props.onOpenGovTool?.('xray', raw)
      },
    })
  }

  const matchedStatic = q
    ? items.filter((it) => it.label.toLowerCase().includes(q) || it.group.toLowerCase().includes(q))
    : items

  const askAiItem =
    raw.length >= 2 && props.onAskCopilot
      ? [
          {
            id: 'smart-ai',
            label: `${t(props.lang, 'askAiIntent')}：「${raw}」`,
            group: 'AI',
            accent: true,
            run: () => props.onAskCopilot?.(raw),
          },
        ]
      : []

  const filtered =
    matchedStatic.length > 0
      ? [...smartItems, ...matchedStatic, ...askAiItem]
      : [...smartItems, ...askAiItem]
  const safeIdx = Math.min(activeIndex, Math.max(0, filtered.length - 1))

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-4 pt-24 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        className="surface-modal animate-modal w-full max-w-lg overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center gap-2.5 border-b px-4 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {matchedStatic.length === 0 && raw.length >= 2 ? (
            <Sparkles className="h-4 w-4 text-indigo-500" />
          ) : (
            <Search className="h-4 w-4 text-indigo-500" />
          )}
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActiveIndex((i) => Math.min(filtered.length - 1, i + 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActiveIndex((i) => Math.max(0, i - 1))
              } else if (e.key === 'Enter' && filtered[safeIdx]) {
                e.preventDefault()
                filtered[safeIdx]!.run()
                props.onClose()
              }
            }}
            placeholder={t(props.lang, 'commandPlaceholder')}
            className="flex-1 bg-transparent text-[13.5px] outline-none"
          />
          <kbd
            className="rounded-md border px-1.5 py-0.5 font-mono-num text-[10px]"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            ESC
          </kbd>
        </div>
        <div className="max-h-80 overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, 'noSearchMatch')}
            </div>
          ) : (
            filtered.map((it, i) => {
              const selected = i === safeIdx
              return (
                <button
                  key={it.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => {
                    it.run()
                    props.onClose()
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[12.5px] transition ${
                    selected
                      ? 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
                      : 'hover:bg-indigo-500/8'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {it.accent && <Sparkles className="h-3.5 w-3.5 shrink-0 text-indigo-500" />}
                    <span className="truncate font-medium">{it.label}</span>
                  </span>
                  <span
                    className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono-num text-[10px] ${
                      it.accent
                        ? 'bg-indigo-500/15 font-semibold text-indigo-600 dark:text-indigo-300'
                        : ''
                    }`}
                    style={
                      it.accent
                        ? undefined
                        : { backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }
                    }
                  >
                    {it.group}
                  </span>
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}

// ── 7. Transfer Queue Drawer ─────────────────────────────────────────────────────────────────
export function TransfersDrawer(props: {
  lang: Lang
  open: boolean
  jobs: TransferJob[]
  onClose: () => void
}) {
  if (!props.open) return null
  return (
    <div
      className="surface-glass animate-modal fixed bottom-12 left-4 z-40 w-[420px] max-w-[92vw] overflow-hidden rounded-2xl border"
      style={{ borderColor: 'var(--border-strong)' }}
    >
      <div
        className="flex items-center justify-between border-b px-4 py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span className="font-semibold text-[12.5px] tracking-tight">
          {t(props.lang, 'transferQueueTitle')} ({props.jobs.length})
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void apiJson('/api/transfers/clear', { method: 'POST' })}
            className="btn-ghost flex items-center gap-1 rounded-md px-2 py-1 text-[11px]"
          >
            <Trash2 className="h-3 w-3" /> {t(props.lang, 'clearQueue')}
          </button>
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-md p-1"
            aria-label="Close"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="max-h-64 space-y-2 overflow-y-auto p-3.5">
        {props.jobs.length === 0 ? (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            {t(props.lang, 'noTransfers')}
          </div>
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
                className="rounded-xl border p-3 text-[11.5px]"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold">{j.title}</span>
                  <span
                    className={`font-mono-num text-[10.5px] font-semibold uppercase ${
                      j.status === 'completed'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : j.status === 'failed'
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-indigo-600 dark:text-indigo-400'
                    }`}
                  >
                    {j.status}
                  </span>
                </div>
                <div
                  className="mt-2 h-1.5 w-full overflow-hidden rounded-full"
                  style={{ backgroundColor: 'var(--bg-elevated)' }}
                >
                  <div
                    className={`h-full rounded-full transition-all ${
                      j.status === 'failed'
                        ? 'bg-rose-500'
                        : j.status === 'completed'
                          ? 'bg-emerald-500'
                          : 'bg-indigo-500'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div
                  className="mt-1.5 flex justify-between font-mono-num text-[10.5px]"
                  style={{ color: 'var(--text-muted)' }}
                >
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
                      className="text-rose-600 hover:underline dark:text-rose-400"
                    >
                      {t(props.lang, 'cancel')}
                    </button>
                  )}
                </div>
                {j.error && (
                  <div className="mt-1 text-[10.5px] text-rose-600 dark:text-rose-400">
                    {j.error}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
