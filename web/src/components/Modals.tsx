import {
  ArrowRightLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  DownloadCloud,
  ExternalLink,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, copyToClipboard, type UpdateCheckResponse } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type {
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
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [importingName, setImportingName] = useState<string | null>(null)
  const [testRes, setTestRes] = useState<{ ok: boolean; msg: string } | null>(null)
  const [discovered, setDiscovered] = useState<
    Array<{ suggestedName: string; provider: string; region: string; detail: string }>
  >([])
  const openRef = useRef(props.open)
  openRef.current = props.open

  useEffect(() => {
    setTab(props.initialTab)
    setSecretAccessKey('')
    setTestRes(null)
    if (!props.open) return
    let cancelled = false
    setAdvancedOpen(false)
    setImportingName(null)
    setSaving(false)
    setTesting(false)
    void apiJson<{ discovered: typeof discovered }>('/api/connections/discover')
      .then((r) => {
        if (!cancelled) setDiscovered(r.discovered || [])
      })
      .catch(() => {
        if (!cancelled) setDiscovered([])
      })
    return () => {
      cancelled = true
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
      setAdvancedOpen(false)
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
    if (testing) return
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
      if (!openRef.current) return
      setTestRes({
        ok: r.ok,
        msg: r.ok
          ? props.lang === 'zh'
            ? `连接成功 (${r.latencyMs}ms) · 发现 ${r.buckets?.length ?? 0} 个存储桶`
            : `Connected in ${r.latencyMs}ms · ${r.buckets?.length ?? 0} bucket(s) visible`
          : `${r.error || 'Failed'}${r.hint ? ` — ${r.hint}` : ''}`,
      })
    } catch (err) {
      if (!openRef.current) return
      setTestRes({ ok: false, msg: err instanceof Error ? err.message : String(err) })
    } finally {
      if (openRef.current) setTesting(false)
    }
  }

  const handleSave = async () => {
    if (saving) return
    setSaving(true)
    try {
      const data = payload()
      await apiJson('/api/connections', { method: 'POST', body: JSON.stringify(data) })
      setSecretAccessKey('')
      props.onNotify(
        props.lang === 'zh' ? `已保存连接「${data.name}」` : `Saved connection "${data.name}"`,
      )
      props.onSaved()
      if (openRef.current) props.onClose()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      if (openRef.current) setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(props.lang, 'connectModalTitle')}
        className="surface-modal animate-modal flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 items-center justify-between border-b px-5 py-4"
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
          className="flex shrink-0 items-center border-b px-5 py-2.5"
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
          <div className="flex-1 space-y-2.5 overflow-y-auto p-5">
            {discovered.length === 0 ? (
              <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                {t(props.lang, 'noCredsFound')}
              </div>
            ) : (
              discovered.map((d) => (
                <div
                  key={d.suggestedName}
                  className="flex items-center justify-between gap-3 rounded-xl border p-3.5"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-canvas)',
                  }}
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-[12.5px]">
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
                    disabled={importingName === d.suggestedName}
                    onClick={async () => {
                      setImportingName(d.suggestedName)
                      try {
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
                        if (openRef.current) props.onClose()
                      } catch (err) {
                        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
                      } finally {
                        if (openRef.current) setImportingName(null)
                      }
                    }}
                    className="btn-primary shrink-0 rounded-lg px-3.5 py-1.5 text-xs font-medium"
                  >
                    {t(props.lang, 'importBtn')}
                  </button>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="flex-1 space-y-3.5 overflow-y-auto p-5">
            {discovered.length > 0 && (
              <button
                type="button"
                onClick={() => setTab('discover')}
                className="flex w-full items-center justify-between rounded-xl border border-indigo-500/25 bg-indigo-500/[0.07] px-3.5 py-2.5 text-left text-[12px] font-medium text-indigo-700 transition hover:border-indigo-500/45 hover:bg-indigo-500/[0.11] dark:text-indigo-300"
              >
                <span className="flex items-center gap-2">
                  <DownloadCloud className="h-3.5 w-3.5 shrink-0" />
                  {props.lang === 'zh'
                    ? `发现 ${discovered.length} 组本机云凭证，一键免填导入`
                    : `Found ${discovered.length} local credential(s) — Import in 1 click`}
                </span>
                <span className="font-mono-num text-[11px]">→</span>
              </button>
            )}

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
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

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
                placeholder={
                  curCat?.defaultRegion || (props.lang === 'zh' ? '地域 (Region)' : 'Region')
                }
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

            {curCat?.requiresEndpoint && (
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder={
                  curCat.endpointPlaceholder ||
                  (props.lang === 'zh' ? '服务端点 Endpoint URL' : 'Endpoint URL')
                }
                className={`w-full ${INPUT_CLS}`}
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
            )}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <input
                value={accessKeyId}
                onChange={(e) => setAccessKeyId(e.target.value)}
                placeholder={
                  props.lang === 'zh' ? 'Access Key ID / 密钥 ID' : 'Access Key ID / SecretId'
                }
                className={`font-mono-num ${INPUT_CLS}`}
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <input
                type="password"
                value={secretAccessKey}
                onChange={(e) => setSecretAccessKey(e.target.value)}
                placeholder={
                  props.lang === 'zh' ? 'Secret Access Key / 密钥' : 'Secret Access Key / SecretKey'
                }
                className={`font-mono-num ${INPUT_CLS}`}
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
            </div>

            {/* Quiet disclosure for optional Endpoint / Default Bucket */}
            <div>
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="flex items-center gap-1 text-[11.5px] font-medium opacity-75 transition hover:opacity-100"
                style={{ color: 'var(--text-secondary)' }}
              >
                {advancedOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <span>
                  {props.lang === 'zh'
                    ? '高级选项（自定义 Endpoint / 指定单桶）'
                    : 'Advanced options (custom Endpoint / default bucket)'}
                </span>
              </button>

              {advancedOpen && (
                <div className="mt-2.5 space-y-2.5">
                  {!curCat?.requiresEndpoint && (
                    <input
                      value={endpoint}
                      onChange={(e) => setEndpoint(e.target.value)}
                      placeholder={
                        curCat?.endpointPlaceholder ||
                        (props.lang === 'zh'
                          ? '可选：自定义 Endpoint URL'
                          : 'Optional Custom Endpoint URL')
                      }
                      className={`w-full ${INPUT_CLS}`}
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        borderColor: 'var(--border-subtle)',
                      }}
                    />
                  )}
                  <input
                    value={defaultBucket}
                    onChange={(e) => setDefaultBucket(e.target.value)}
                    placeholder={
                      props.lang === 'zh'
                        ? '可选：默认存储桶（无 ListBuckets 权限时必填；COS 需含 -AppID）'
                        : 'Optional Default Bucket (required if IAM denies ListBuckets; COS include -AppID)'
                    }
                    className={`w-full ${INPUT_CLS}`}
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                </div>
              )}
            </div>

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
                <span className="break-words">{testRes.msg}</span>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => void handleTest()}
                disabled={testing || saving}
                className="btn-ghost rounded-lg border px-3.5 py-1.5 text-xs font-medium"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                {testing ? t(props.lang, 'testingConn') : t(props.lang, 'testConn')}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="btn-primary rounded-lg px-4 py-1.5 text-xs font-medium"
              >
                {saving ? t(props.lang, 'saving') : t(props.lang, 'saveConn')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ── 2. AI Model & Preferences Modal (China + Global + Local Ollama + Privacy) ────────────────
export function ModelSetupModal(props: {
  lang: Lang
  open: boolean
  presets: ModelPreset[]
  autoUpdateCheck?: boolean
  updateCheckDisabledByEnv?: boolean
  availableUpdate?: { version: string; url: string } | null
  onToggleAutoUpdate?: (enabled: boolean) => Promise<void> | void
  onManualUpdateCheck?: () => Promise<UpdateCheckResponse>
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
  const [saving, setSaving] = useState(false)
  const [togglingUpdate, setTogglingUpdate] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateCheckRes, setUpdateCheckRes] = useState<UpdateCheckResponse | null>(null)
  const openRef = useRef(props.open)
  openRef.current = props.open

  useEffect(() => {
    if (!props.open) {
      setApiKey('')
      setTestRes(null)
      setTesting(false)
      setSaving(false)
      setCheckingUpdate(false)
      setUpdateCheckRes(null)
    } else {
      setApiKey('')
      setTestRes(null)
      setUpdateCheckRes(null)
    }
  }, [props.open])

  if (!props.open) return null
  const preset = props.presets.find((p) => p.id === selectedId) || props.presets[0]
  const zh = props.lang === 'zh'

  const pickPreset = (p: ModelPreset) => {
    setSelectedId(p.id)
    setModelId(p.defaultModel)
    setBaseUrl(p.baseUrl || '')
    setTestRes(null)
  }

  const handleTest = async () => {
    if (!preset || testing) return
    setTesting(true)
    setTestRes(null)
    try {
      const r = await apiJson<{
        ok: boolean
        latencyMs?: number
        models?: string[]
        message?: string
        error?: string
        hint?: string
      }>('/api/test-model', {
        method: 'POST',
        body: JSON.stringify({
          provider: preset.provider,
          apiKey: apiKey.trim() || undefined,
          baseUrl: preset.provider === 'compatible' ? baseUrl.trim() || undefined : undefined,
        }),
      })
      if (!openRef.current) return
      const okMsg =
        r.message ||
        (zh
          ? `连通性校验通过${typeof r.latencyMs === 'number' ? ` (${r.latencyMs}ms)` : ''}${
              r.models && r.models.length > 0 ? ` · 可用模型 ${r.models.length} 个` : ''
            }`
          : `Verified${typeof r.latencyMs === 'number' ? ` (${r.latencyMs}ms)` : ''}${
              r.models && r.models.length > 0 ? ` · ${r.models.length} model(s) visible` : ''
            }`)
      setTestRes({
        ok: r.ok,
        msg: r.ok ? okMsg : `${r.error || r.message || 'Failed'}${r.hint ? ` — ${r.hint}` : ''}`,
      })
    } catch (err) {
      if (!openRef.current) return
      setTestRes({ ok: false, msg: err instanceof Error ? err.message : String(err) })
    } finally {
      if (openRef.current) setTesting(false)
    }
  }

  const handleSave = async () => {
    if (!preset || saving) return
    setSaving(true)
    const finalModel = modelId.trim() || preset.defaultModel
    try {
      await apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          provider: preset.provider,
          model: finalModel,
          apiKey: apiKey.trim() || undefined,
          baseUrl: preset.provider === 'compatible' ? baseUrl.trim() : '',
        }),
      })
      setApiKey('')
      props.onNotify(
        zh
          ? `已保存模型：${preset.label} (${finalModel})`
          : `AI Model saved: ${preset.label} (${finalModel})`,
      )
      props.onSaved()
      if (openRef.current) props.onClose()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      if (openRef.current) setSaving(false)
    }
  }

  const handleManualCheck = async () => {
    if (!props.onManualUpdateCheck || checkingUpdate) return
    setCheckingUpdate(true)
    try {
      const res = await props.onManualUpdateCheck()
      if (openRef.current) setUpdateCheckRes(res)
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      if (openRef.current) setCheckingUpdate(false)
    }
  }

  const autoUpdateChecked = Boolean(props.autoUpdateCheck && !props.updateCheckDisabledByEnv)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(props.lang, 'modelModalTitle')}
        className="surface-modal animate-modal flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 items-center justify-between border-b px-5 py-4"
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

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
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

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <input
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              list="model-suggestions"
              placeholder={zh ? '模型 ID' : 'Model ID'}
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
                  ? zh
                    ? 'API Key（加密保存在本地 secrets.json）'
                    : 'API Key (stored locally in secrets.json)'
                  : zh
                    ? '可选（本地 Ollama 无需 Key）'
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
              placeholder={zh ? '接口地址 Base URL (https://.../v1)' : 'Base URL (https://.../v1)'}
              className={`w-full font-mono-num ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
          )}

          {testRes && (
            <div
              className={`rounded-xl border px-3.5 py-2.5 text-xs break-words ${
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
              disabled={testing || saving}
              className="btn-ghost rounded-lg border px-3.5 py-1.5 text-xs font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {testing ? t(props.lang, 'verifying') : t(props.lang, 'verifyKey')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="btn-primary rounded-lg px-4 py-1.5 text-xs font-medium"
            >
              {saving ? t(props.lang, 'saving') : t(props.lang, 'saveModel')}
            </button>
          </div>

          {/* Privacy & Updates Section */}
          {(props.onToggleAutoUpdate || props.onManualUpdateCheck) && (
            <div
              className="space-y-3 border-t pt-4"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                    <ShieldCheck className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                    <span>{zh ? '更新与隐私' : 'Updates & Privacy'}</span>
                  </div>
                  <p
                    className="mt-1 text-[11px] leading-relaxed"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {props.updateCheckDisabledByEnv
                      ? zh
                        ? '已由环境变量 SAGENT_NO_UPDATE_CHECK=1 强制禁用自动更新检查。'
                        : 'Automatic update checks are disabled by SAGENT_NO_UPDATE_CHECK=1.'
                      : zh
                        ? '默认关闭以保证启动零外联。开启后，启动时将向 GitHub Releases 检查新版本。'
                        : 'Disabled by default for zero outbound startup traffic. When enabled, checks GitHub Releases on launch.'}
                  </p>
                </div>
                {props.onToggleAutoUpdate && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoUpdateChecked}
                    aria-label={zh ? '启动时自动检查更新' : 'Automatic update checks'}
                    disabled={Boolean(props.updateCheckDisabledByEnv) || togglingUpdate}
                    onClick={async () => {
                      if (!props.onToggleAutoUpdate || togglingUpdate) return
                      setTogglingUpdate(true)
                      try {
                        await props.onToggleAutoUpdate(!autoUpdateChecked)
                      } finally {
                        if (openRef.current) setTogglingUpdate(false)
                      }
                    }}
                    className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      autoUpdateChecked ? 'bg-indigo-600' : 'bg-slate-300 dark:bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                        autoUpdateChecked ? 'translate-x-[18px]' : 'translate-x-[3px]'
                      }`}
                    />
                  </button>
                )}
              </div>

              {props.onManualUpdateCheck && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <button
                    type="button"
                    disabled={checkingUpdate}
                    onClick={() => void handleManualCheck()}
                    className="btn-ghost inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-50"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <RefreshCw className={`h-3 w-3 ${checkingUpdate ? 'animate-spin' : ''}`} />
                    {checkingUpdate
                      ? zh
                        ? '正在检查...'
                        : 'Checking...'
                      : zh
                        ? '立即检查更新'
                        : 'Check for updates'}
                  </button>
                  <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {updateCheckRes ? (
                      updateCheckRes.updateAvailable && updateCheckRes.releaseUrl ? (
                        <a
                          href={updateCheckRes.releaseUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                        >
                          {zh
                            ? `发现新版本 v${updateCheckRes.latestVersion}`
                            : `Update available: v${updateCheckRes.latestVersion}`}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      ) : updateCheckRes.checked ? (
                        <span>
                          {zh
                            ? `已是最新 (v${updateCheckRes.currentVersion})`
                            : `Up to date (v${updateCheckRes.currentVersion})`}
                        </span>
                      ) : (
                        <span>
                          {zh
                            ? `无法连接 GitHub Releases (v${updateCheckRes.currentVersion})`
                            : `Unable to reach GitHub Releases (v${updateCheckRes.currentVersion})`}
                        </span>
                      )
                    ) : props.availableUpdate ? (
                      <a
                        href={props.availableUpdate.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        {zh
                          ? `发现新版本 v${props.availableUpdate.version}`
                          : `Update available: v${props.availableUpdate.version}`}
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          )}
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
  onEnsureBuckets?: (connId: string) => void
  onClose: () => void
  onStarted: (job: TransferJob) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [destConn, setDestConn] = useState(props.sourceConn)
  const [destBucket, setDestBucket] = useState(props.sourceBucket)
  const [destPrefix, setDestPrefix] = useState('backups/')
  const [storageClass, setStorageClass] = useState('')
  const [starting, setStarting] = useState(false)
  const wasOpenRef = useRef(false)
  const destBucketEditedRef = useRef(false)

  useEffect(() => {
    const opening = props.open && !wasOpenRef.current
    wasOpenRef.current = props.open
    if (opening) {
      destBucketEditedRef.current = false
      setDestConn(props.sourceConn)
      const list = props.bucketsByConn[props.sourceConn] || []
      const alt = list.find((b) => b.name !== props.sourceBucket)?.name || props.sourceBucket
      setDestBucket(alt)
      setDestPrefix('backups/')
      setStorageClass('')
      setStarting(false)
    }
  }, [props.open, props.sourceConn, props.sourceBucket, props.bucketsByConn])

  useEffect(() => {
    if (!props.open || !destConn || destBucketEditedRef.current) return
    const list = props.bucketsByConn[destConn]
    if (list && list.length > 0) {
      const alt =
        destConn === props.sourceConn
          ? list.find((b) => b.name !== props.sourceBucket)?.name || list[0]!.name
          : list[0]!.name
      setDestBucket((prev) => (prev.trim() ? prev : alt))
    }
  }, [props.open, destConn, props.bucketsByConn, props.sourceConn, props.sourceBucket])

  if (!props.open) return null
  const isCopy = props.sourceKeys.length > 0

  const handleStart = async () => {
    if (starting) return
    const targetBucket = destBucket.trim()
    if (!targetBucket) {
      props.onNotify(
        props.lang === 'zh' ? '请填写目标存储桶名称' : 'Destination bucket is required',
        'err',
      )
      return
    }
    setStarting(true)
    try {
      const res = isCopy
        ? await apiJson<{ job: TransferJob }>('/api/transfers/copy', {
            method: 'POST',
            body: JSON.stringify({
              sourceConn: props.sourceConn,
              sourceBucket: props.sourceBucket,
              sourceKeys: props.sourceKeys,
              destConn,
              destBucket: targetBucket,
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
              destBucket: targetBucket,
              destPrefix,
              storageClass: storageClass || undefined,
            }),
          })
      props.onStarted(res.job)
      props.onClose()
    } catch (err) {
      props.onNotify(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setStarting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isCopy ? t(props.lang, 'copySelectedTitle') : t(props.lang, 'copySyncTitle')}
        className="surface-modal animate-modal flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 items-center justify-between border-b px-5 py-4"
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

        <div className="flex-1 space-y-3.5 overflow-y-auto p-5 text-xs">
          <div
            className="break-all rounded-xl border p-3 font-mono-num"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            {props.lang === 'zh' ? '源路径' : 'Source'}: {props.sourceConn}/{props.sourceBucket}/
            {isCopy ? `(${props.sourceKeys.length})` : props.sourcePrefix || '*'}
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <select
              value={destConn}
              onChange={(e) => {
                const nextConn = e.target.value
                destBucketEditedRef.current = false
                setDestConn(nextConn)
                props.onEnsureBuckets?.(nextConn)
                const list = props.bucketsByConn[nextConn] || []
                const nextBucket =
                  nextConn === props.sourceConn
                    ? list.find((b) => b.name !== props.sourceBucket)?.name || props.sourceBucket
                    : list[0]?.name || ''
                setDestBucket(nextBucket)
              }}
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
              onChange={(e) => {
                destBucketEditedRef.current = true
                setDestBucket(e.target.value)
              }}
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

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
              disabled={starting}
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
  provider?: string
  mode?: 'apply' | 'rollback'
  onClose: () => void
  onApplied: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [applying, setApplying] = useState(false)
  const [copiedTf, setCopiedTf] = useState(false)
  if (!props.snapshot) return null
  const snap = props.snapshot
  const isRollback = props.mode === 'rollback'
  const uriScheme = props.provider === 'oss' ? 'oss' : props.provider === 'cos' ? 'cos' : 's3'

  const handleApply = async () => {
    if (applying) return
    setApplying(true)
    try {
      if (isRollback) {
        await apiJson(`/api/ops/snapshots/${encodeURIComponent(snap.id)}/rollback`, {
          method: 'POST',
          body: JSON.stringify({ conn: snap.connectionId || props.conn }),
        })
        props.onNotify(
          props.lang === 'zh' ? `已回滚快照 ${snap.id}` : `Rolled back snapshot ${snap.id}`,
        )
      } else {
        await apiJson('/api/ops/fix/apply', {
          method: 'POST',
          body: JSON.stringify({ conn: snap.connectionId || props.conn, snapshotId: snap.id }),
        })
        props.onNotify(
          props.lang === 'zh'
            ? `已应用修复并保留快照 ${snap.id}`
            : `Applied safe fix & saved rollback snapshot ${snap.id}`,
        )
      }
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
        role="dialog"
        aria-modal="true"
        aria-label={t(props.lang, 'safeFixTitle')}
        className="surface-modal animate-modal flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 items-center justify-between border-b px-5 py-4"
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
              {snap.id} · {uriScheme}://{snap.bucket}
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
                  void copyToClipboard(snap.terraformHcl).then((ok) => {
                    if (ok) {
                      setCopiedTf(true)
                      setTimeout(() => setCopiedTf(false), 1500)
                    } else {
                      props.onNotify(
                        props.lang === 'zh' ? '剪贴板写入失败' : 'Clipboard copy failed',
                        'err',
                      )
                    }
                  })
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
          className="flex shrink-0 justify-end gap-2 border-t px-5 py-3.5"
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
          {(!isRollback || (snap.applied && !snap.rolledBackAt)) && (
            <button
              type="button"
              onClick={() => void handleApply()}
              disabled={applying}
              className="btn-accent rounded-lg px-4 py-1.5 text-xs font-medium"
            >
              {isRollback
                ? applying
                  ? props.lang === 'zh'
                    ? '正在回滚...'
                    : 'Rolling back...'
                  : props.lang === 'zh'
                    ? '确认回滚到此状态'
                    : 'Confirm Rollback'
                : applying
                  ? t(props.lang, 'applying')
                  : t(props.lang, 'applyKeepSnap')}
            </button>
          )}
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
  const [loading, setLoading] = useState(false)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [rollingBackId, setRollingBackId] = useState<string | null>(null)
  const openRef = useRef(props.open)
  openRef.current = props.open

  const load = useCallback(
    async (isCancelled?: () => boolean) => {
      setLoading(true)
      try {
        const res = await apiJson<{
          opsSnapshots?: OpsSnapshot[]
          snapshots?: Array<
            Partial<OpsSnapshot> & { profileName?: string; kind?: string; bucket?: string }
          >
        }>('/api/ops/snapshots')
        if (isCancelled?.() || !openRef.current) return
        const byId = new Map<string, OpsSnapshot>()
        for (const item of res.opsSnapshots || []) {
          if (item?.id) byId.set(item.id, item)
        }
        for (const raw of res.snapshots || []) {
          if (!raw?.id || byId.has(raw.id)) continue
          const bucket = String(raw.bucket || '')
          const kind = String(raw.kind || 'config')
          byId.set(raw.id, {
            id: raw.id,
            createdAt: String(raw.createdAt || ''),
            connectionId: String(raw.connectionId || raw.profileName || 'default'),
            bucket,
            actionId: String(raw.actionId || `raw_${kind}`),
            title: String(raw.title || `Raw ${kind} change on ${bucket}`),
            diff: String(raw.diff || ''),
            terraformHcl: String(raw.terraformHcl || ''),
            applied: Boolean(raw.applied),
            ...(raw.rolledBackAt ? { rolledBackAt: raw.rolledBackAt } : {}),
            source: 'legacy',
          })
        }
        setSnaps(
          [...byId.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
        )
      } catch (err) {
        if (isCancelled?.() || !openRef.current) return
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      } finally {
        if (!isCancelled?.() && openRef.current) setLoading(false)
      }
    },
    [props.onNotify],
  )

  useEffect(() => {
    if (!props.open) return
    let cancelled = false
    setConfirmId(null)
    setRollingBackId(null)
    void load(() => cancelled)
    return () => {
      cancelled = true
    }
  }, [props.open, load])

  if (!props.open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-md"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(props.lang, 'snapshotsTitle')}
        className="surface-modal animate-modal flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 items-center justify-between border-b px-5 py-4"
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
          {loading && snaps.length === 0 ? (
            <div className="space-y-2.5">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-16 animate-pulse rounded-xl border"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-canvas)',
                  }}
                />
              ))}
            </div>
          ) : snaps.length === 0 ? (
            <div className="py-12 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, 'noSnapshots')}
            </div>
          ) : (
            snaps.map((s) => (
              <div
                key={s.id}
                data-testid="snapshots-modal-item"
                className="flex items-center justify-between gap-3 rounded-xl border p-3.5 text-xs"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <span className="truncate">{s.title}</span>
                    {(s.source === 'legacy' || s.id.startsWith('snap_')) && (
                      <span className="shrink-0 rounded bg-indigo-500/12 px-1.5 py-0.5 font-mono-num text-[9.5px] font-semibold text-indigo-700 dark:text-indigo-300">
                        RAW
                      </span>
                    )}
                  </div>
                  <div
                    className="mt-0.5 font-mono-num text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {s.id} · {s.connectionId}/{s.bucket} · {s.createdAt.slice(0, 19)}
                    {s.rolledBackAt
                      ? props.lang === 'zh'
                        ? ' · 已回滚'
                        : ' · ROLLED BACK'
                      : s.applied
                        ? props.lang === 'zh'
                          ? ' · 已应用'
                          : ' · APPLIED'
                        : props.lang === 'zh'
                          ? ' · 仅预览'
                          : ' · PREVIEW'}
                  </div>
                </div>
                {s.applied &&
                  !s.rolledBackAt &&
                  (s.actionId === 'abort_stale_multiparts' ? (
                    <span
                      className="shrink-0 rounded-lg border px-2.5 py-1 text-[10.5px]"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                    >
                      {props.lang === 'zh' ? '已中止 · 不可逆' : 'Irreversible'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(rollingBackId)}
                      onClick={async () => {
                        if (rollingBackId) return
                        if (confirmId !== s.id) {
                          setConfirmId(s.id)
                          return
                        }
                        setRollingBackId(s.id)
                        try {
                          await apiJson(`/api/ops/snapshots/${encodeURIComponent(s.id)}/rollback`, {
                            method: 'POST',
                            body: JSON.stringify({ conn: s.connectionId }),
                          })
                          props.onNotify(
                            props.lang === 'zh' ? `已回滚快照 ${s.id}` : `Rolled back ${s.id}`,
                          )
                          if (openRef.current) {
                            setConfirmId(null)
                            void load()
                          }
                          props.onRolledBack()
                        } catch (err) {
                          props.onNotify(err instanceof Error ? err.message : String(err), 'err')
                        } finally {
                          if (openRef.current) setRollingBackId(null)
                        }
                      }}
                      className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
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
                  ))}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

// ── 6. Transfer Queue Drawer ─────────────────────────────────────────────────────────────────
export function TransfersDrawer(props: {
  lang: Lang
  open: boolean
  jobs: TransferJob[]
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
  onClose: () => void
}) {
  if (!props.open) return null
  const statusLabel = (status: TransferJob['status']) => {
    if (props.lang !== 'zh') return status
    const map: Record<TransferJob['status'], string> = {
      queued: '排队中',
      running: '进行中',
      completed: '已完成',
      failed: '失败',
      cancelled: '已取消',
    }
    return map[status] || status
  }

  return (
    <div
      role="dialog"
      aria-label={t(props.lang, 'transferQueueTitle')}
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
            onClick={async () => {
              try {
                await apiJson('/api/transfers/clear', { method: 'POST' })
              } catch (err) {
                props.onNotify?.(err instanceof Error ? err.message : String(err), 'err')
              }
            }}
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
                    className={`shrink-0 font-mono-num text-[10.5px] font-semibold uppercase ${
                      j.status === 'completed'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : j.status === 'failed'
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-indigo-600 dark:text-indigo-400'
                    }`}
                  >
                    {statusLabel(j.status)}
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
                  {(j.status === 'running' || j.status === 'queued') && (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiJson(`/api/transfers/${encodeURIComponent(j.id)}/cancel`, {
                            method: 'POST',
                          })
                        } catch (err) {
                          props.onNotify?.(err instanceof Error ? err.message : String(err), 'err')
                        }
                      }}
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
