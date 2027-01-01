import {
  ArrowRightLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  DownloadCloud,
  ExternalLink,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError, apiJson, messageOf, serverText, type UpdateCheckResponse } from '../api'
import { useChanges } from '../changes'
import { formatBytes, type Lang, t } from '../i18n'
import type {
  BucketInfo,
  ConnectionSummary,
  ModelPreset,
  ProviderCatalogItem,
  TransferJob,
  WorkbenchState,
} from '../types'
import { Dialog } from './Dialog'
import { getStorageClassOptions } from './ObjectExplorer'

const INPUT_CLS =
  'rounded-lg border px-3 py-2 text-xs outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15'

// ── 1. Connect Cloud Storage + Auto-Import Modal ─────────────────────────────────────────────
/** Regions of Baidu BOS that have no HTTPS: https://cloud.baidu.com/doc/BOS/s/xjwvyq9l4 */
const BOS_HTTP_ONLY = ['fwh', 'hkg']

export function ConnectCloudModal(props: {
  lang: Lang
  open: boolean
  initialTab: 'new' | 'discover'
  catalog: ProviderCatalogItem[]
  onClose: () => void
  onSaved: (name: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [tab, setTab] = useState<'new' | 'discover'>(props.initialTab)
  const [provider, setProvider] = useState<ProviderCatalogItem['id']>('oss')
  const [name, setName] = useState('prod-oss')
  const nameTyped = useRef(false)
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
  /** A connection of this name exists; saving again replaces it. */
  const [existing, setExisting] = useState('')
  const [discovered, setDiscovered] = useState<
    Array<{ suggestedName: string; provider: string; region: string; detail: string }>
  >([])
  const openRef = useRef(props.open)
  const notifyRef = useRef(props.onNotify)
  notifyRef.current = props.onNotify
  openRef.current = props.open

  useEffect(() => {
    setTab(props.initialTab)
    nameTyped.current = false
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
      .catch((err) => {
        if (cancelled) return
        setDiscovered([])
        notifyRef.current(messageOf(err), 'err')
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
      if (!nameTyped.current || !name.trim()) setName(`prod-${id}`)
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
          ? (props.lang === 'zh'
              ? `连接成功 (${r.latencyMs}ms) · 发现 ${r.buckets?.length ?? 0} 个存储桶`
              : `Connected in ${r.latencyMs}ms · ${r.buckets?.length ?? 0} bucket(s) visible`) +
            (r.hint ? ` · ${serverText(r.hint)}` : '')
          : testError(r),
      })
    } catch (err) {
      if (!openRef.current) return
      setTestRes({ ok: false, msg: messageOf(err) })
    } finally {
      if (openRef.current) setTesting(false)
    }
  }

  const handleSave = async () => {
    if (saving) return
    setSaving(true)
    try {
      const data = payload()
      const replace = existing === data.name || undefined
      await apiJson('/api/connections', {
        method: 'POST',
        body: JSON.stringify({ ...data, replace }),
      })
      setExisting('')
      setSecretAccessKey('')
      props.onNotify(
        props.lang === 'zh' ? `已保存连接「${data.name}」` : `Saved connection "${data.name}"`,
      )
      props.onSaved(data.name)
      if (openRef.current) props.onClose()
    } catch (err) {
      if (err instanceof ApiError && err.code === 'exists') setExisting(payload().name)
      else props.onNotify(messageOf(err), 'err')
    } finally {
      if (openRef.current) setSaving(false)
    }
  }

  return (
    <Dialog
      label={t(props.lang, 'connectModalTitle')}
      title={t(props.lang, 'connectModalTitle')}
      subtitle={t(props.lang, 'connectModalSub')}
      width="max-w-xl"
      onClose={props.onClose}
    >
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
                  <div className="truncate font-semibold text-[13px]">
                    {d.suggestedName}{' '}
                    <span className="font-mono-num text-[11px] text-indigo-600 dark:text-indigo-400">
                      ({d.provider.toUpperCase()} · {d.region})
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {serverText(d.detail)}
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
                      props.onSaved(d.suggestedName)
                      if (openRef.current) props.onClose()
                    } catch (err) {
                      props.onNotify(messageOf(err), 'err')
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
                    className="font-mono-num text-[11px] font-semibold"
                    style={{ color: active ? undefined : 'var(--text-muted)' }}
                  >
                    {c.badge}
                    {c.id === 'bos' && (props.lang === 'zh' ? ' · 试验' : ' · Experimental')}
                  </div>
                  <div className="truncate">{c.label.replace(' (experimental)', '')}</div>
                </button>
              )
            })}
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <input
              value={name}
              onChange={(e) => {
                nameTyped.current = true
                setName(e.target.value)
              }}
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

          {provider === 'bos' && (
            <div className="text-[12px] text-amber-700 dark:text-amber-300">
              {props.lang === 'zh'
                ? '试验性支持：接口按官方文档实现，还没有在真实账号上充分验证。写入前请先用测试桶确认。'
                : 'Experimental: built from the official documentation, not yet proven on a real account. Try a test bucket before you write.'}
            </div>
          )}
          {provider === 'bos' && BOS_HTTP_ONLY.includes(region.trim()) && (
            <div data-testid="http-only" className="text-[12px] text-amber-700 dark:text-amber-300">
              {props.lang === 'zh'
                ? '这个地域只提供 HTTP：传输的内容不加密，网络上的其他人可能看到或改动。'
                : 'This region only offers HTTP: transfers are not encrypted, so others on the network could read or change them.'}
            </div>
          )}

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
              className="flex items-center gap-1 text-[12px] font-medium opacity-75 transition hover:opacity-100"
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

          {existing && existing === payload().name && (
            <div
              data-testid="connection-exists"
              className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300"
            >
              {props.lang === 'zh'
                ? `已有名为「${existing}」的连接。换个名称，或再次保存来替换它。`
                : `A connection named "${existing}" exists. Use another name, or save again to replace it.`}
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
              {saving
                ? t(props.lang, 'saving')
                : existing && existing === payload().name
                  ? props.lang === 'zh'
                    ? '替换现有连接'
                    : 'Replace it'
                  : t(props.lang, 'saveConn')}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  )
}

const testError = (r: { error?: string; message?: string; hint?: string }) =>
  serverText(r.error || r.message || 'Failed') + (r.hint ? ` — ${serverText(r.hint)}` : '')

const originOf = (url: string) => {
  try {
    return new URL(url.trim()).origin
  } catch {
    return url.trim()
  }
}

/** No model has this name. */
const OTHER_MODEL = '\n'

// ── 2. AI Model & Preferences Modal (China + Global + Local Ollama + Privacy) ────────────────
export function ModelSetupModal(props: {
  lang: Lang
  open: boolean
  presets: ModelPreset[]
  current: WorkbenchState['modelSettings']
  savedKeys: string[]
  autoUpdateCheck?: boolean
  updateCheckDisabledByEnv?: boolean
  availableUpdate?: { version: string; url: string } | null
  onToggleAutoUpdate?: (enabled: boolean) => Promise<void> | void
  onManualUpdateCheck?: () => Promise<UpdateCheckResponse>
  onClose: () => void
  onSaved: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [selectedId, setSelectedId] = useState('')
  const [modelId, setModelId] = useState('')
  /** Chosen by the person, now or earlier. A suggestion gives way to a better one. */
  const [chosen, setChosen] = useState(false)
  /** What the provider has now. Empty: not read, so the name is typed. */
  const [offered, setOffered] = useState<string[]>([])
  const [typing, setTyping] = useState(false)
  const listRead = useRef(0)
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [testRes, setTestRes] = useState<{ ok: boolean; msg: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [togglingUpdate, setTogglingUpdate] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateCheckRes, setUpdateCheckRes] = useState<UpdateCheckResponse | null>(null)
  const openRef = useRef(props.open)
  openRef.current = props.open
  const { presets, current } = props
  const latest = useRef({ presets, current, readModels })
  latest.current = { presets, current, readModels }

  // Opens on what is configured, not on a suggestion.
  useEffect(() => {
    if (!props.open) return
    const { presets, current, readModels } = latest.current
    const p = current
      ? (presets.find(
          (x) =>
            x.provider === current.provider &&
            (x.provider !== 'compatible' ||
              originOf(x.baseUrl ?? '') === originOf(current.baseUrl)),
        ) ??
        presets.find((x) => x.id === 'custom') ??
        presets[0])
      : presets[0]
    if (!p) return
    setSelectedId(p.id)
    setModelId(current?.model ?? p.models[0] ?? '')
    setChosen(Boolean(current))
    setBaseUrl(current ? current.baseUrl : p.baseUrl || '')
    setOffered([])
    setTyping(false)
    if (current?.keySource) void readModels(p, { baseUrl: current.baseUrl, chosen: true })
  }, [props.open])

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

  const askProvider = (p: ModelPreset, key: string, url: string) =>
    apiJson<{
      ok: boolean
      latencyMs?: number
      models?: string[]
      defaultModel?: string
      message?: string
      error?: string
      hint?: string
    }>('/api/test-model', {
      method: 'POST',
      body: JSON.stringify({
        provider: p.provider,
        apiKey: key.trim() || undefined,
        baseUrl: url.trim() || undefined,
      }),
    })

  /** Fills the list. A failure is only shown when the person asks for a check. */
  async function readModels(
    p: ModelPreset,
    at: { baseUrl: string; apiKey?: string; chosen: boolean },
  ) {
    const own = ++listRead.current
    const r = await askProvider(p, at.apiKey ?? '', at.baseUrl).catch(() => null)
    if (!openRef.current || own !== listRead.current) return
    offer(r?.ok ? r : {}, at.chosen)
  }

  function offer(r: { models?: string[]; defaultModel?: string }, keep: boolean) {
    setOffered(r.models ?? [])
    if (!keep && r.defaultModel) setModelId(r.defaultModel)
  }

  if (!props.open) return null
  const preset = props.presets.find((p) => p.id === selectedId) || props.presets[0]
  const zh = props.lang === 'zh'
  // A key belongs to one address: it must never go to another vendor.
  const slot =
    preset && (baseUrl.trim() ? `${preset.provider} ${originOf(baseUrl)}` : preset.provider)
  const hasKey =
    current?.keySource === 'env' && current.provider === preset?.provider
      ? true
      : Boolean(slot && props.savedKeys.includes(slot))
  // The keys of the other providers can also come from the environment, so only the server knows.
  const needsKey = preset?.provider === 'compatible' && preset.needsKey && !hasKey && !apiKey.trim()

  const savedFor = (p: ModelPreset, url: string) =>
    props.savedKeys.includes(url.trim() ? `${p.provider} ${originOf(url)}` : p.provider)

  const pickPreset = (p: ModelPreset) => {
    setSelectedId(p.id)
    setModelId(p.models[0] ?? '')
    setChosen(false)
    setBaseUrl(p.baseUrl || '')
    setTestRes(null)
    setOffered([])
    setTyping(false)
    listRead.current++
    if (!p.needsKey || savedFor(p, p.baseUrl || '')) {
      void readModels(p, { baseUrl: p.baseUrl || '', chosen: false })
    }
  }

  /**
   * Once a field is complete, and not while it is typed: a key must not go to half an address. The
   * short wait is for a click on another provider, which the key was then meant for.
   */
  const fieldDone = () => {
    if (!preset || testing || !(apiKey.trim() || hasKey || !preset.needsKey)) return
    const own = ++listRead.current
    setTimeout(() => {
      if (openRef.current && own === listRead.current) {
        void readModels(preset, { baseUrl, apiKey, chosen })
      }
    }, 300)
  }

  const handleTest = async () => {
    if (!preset || testing) return
    setTesting(true)
    setTestRes(null)
    try {
      const own = ++listRead.current
      const r = await askProvider(preset, apiKey, baseUrl)
      if (!openRef.current) return
      if (own === listRead.current) offer(r.ok ? r : {}, chosen)
      const okMsg =
        (r.message && serverText(r.message)) ||
        (zh
          ? `连通性校验通过${typeof r.latencyMs === 'number' ? ` (${r.latencyMs}ms)` : ''}${
              r.models && r.models.length > 0 ? ` · 可用模型 ${r.models.length} 个` : ''
            }`
          : `Verified${typeof r.latencyMs === 'number' ? ` (${r.latencyMs}ms)` : ''}${
              r.models && r.models.length > 0 ? ` · ${r.models.length} model(s) visible` : ''
            }`)
      setTestRes({
        ok: r.ok,
        msg: r.ok ? okMsg : testError(r),
      })
    } catch (err) {
      if (!openRef.current) return
      setTestRes({ ok: false, msg: messageOf(err) })
    } finally {
      if (openRef.current) setTesting(false)
    }
  }

  const handleSave = async () => {
    const finalModel = modelId.trim()
    if (!preset || saving || needsKey || !finalModel) return
    setSaving(true)
    try {
      await apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          provider: preset.provider,
          model: finalModel,
          apiKey: apiKey.trim() || undefined,
          baseUrl: baseUrl.trim(),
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
      props.onNotify(messageOf(err), 'err')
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
      props.onNotify(messageOf(err), 'err')
    } finally {
      if (openRef.current) setCheckingUpdate(false)
    }
  }

  const autoUpdateChecked = Boolean(props.autoUpdateCheck && !props.updateCheckDisabledByEnv)

  return (
    <Dialog
      label={t(props.lang, 'modelModalTitle')}
      title={
        <>
          <Cpu className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
          {t(props.lang, 'modelModalTitle')}
        </>
      }
      width="max-w-2xl"
      onClose={props.onClose}
    >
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
            {serverText(preset.hint)}
          </div>
        )}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {offered.length > 0 && !typing ? (
            <select
              aria-label={zh ? '模型' : 'Model'}
              value={modelId}
              onChange={(e) => {
                if (e.target.value === OTHER_MODEL) return setTyping(true)
                setModelId(e.target.value)
                setChosen(true)
              }}
              className={`font-mono-num ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            >
              {!offered.includes(modelId) && (
                <option value={modelId}>{modelId || (zh ? '请选择模型' : 'Choose a model')}</option>
              )}
              {offered.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              <option value={OTHER_MODEL}>{zh ? '输入其他名称…' : 'Type another name…'}</option>
            </select>
          ) : (
            <input
              value={modelId}
              onChange={(e) => {
                setModelId(e.target.value)
                setChosen(true)
              }}
              list="model-suggestions"
              placeholder={zh ? '模型 ID' : 'Model ID'}
              className={`font-mono-num ${INPUT_CLS}`}
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
            />
          )}
          <datalist id="model-suggestions">
            {(preset?.models || []).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            onBlur={fieldDone}
            placeholder={
              hasKey
                ? zh
                  ? '已保存密钥，留空则继续使用'
                  : 'A key is saved. Leave empty to keep it'
                : preset?.needsKey
                  ? zh
                    ? 'API Key（保存在本机，仅当前用户可读）'
                    : 'API Key (kept on this computer, readable only by you)'
                  : zh
                    ? '可选（本地 Ollama 无需 Key）'
                    : 'Optional (Ollama needs no key)'
            }
            className={`font-mono-num ${INPUT_CLS}`}
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
          />
        </div>

        {(preset?.provider === 'compatible' || baseUrl) && (
          <input
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value)
              setOffered([])
            }}
            onBlur={fieldDone}
            placeholder={zh ? '接口地址 Base URL (https://.../v1)' : 'Base URL (https://.../v1)'}
            className={`w-full font-mono-num ${INPUT_CLS}`}
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
          />
        )}

        {needsKey && (
          <div
            data-testid="model-needs-key"
            className="text-[12px] text-amber-700 dark:text-amber-300"
          >
            {zh
              ? `还没有为 ${originOf(baseUrl) || preset?.label} 保存过密钥，请填写。其他地址的密钥不会发给它。`
              : `No key is saved for ${originOf(baseUrl) || preset?.label}. Enter one: keys of other addresses are never sent to it.`}
          </div>
        )}

        {offered.length > 0 && modelId.trim() && !offered.includes(modelId.trim()) && (
          <div data-testid="model-gone" className="text-[12px] text-amber-700 dark:text-amber-300">
            {zh
              ? `服务商的列表里没有模型 ${modelId}，它可能已下线。请从列表中另选一个。`
              : `The provider does not list the model ${modelId}. It may have been retired. Choose another one from the list.`}
          </div>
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
            disabled={saving || needsKey || !modelId.trim()}
            onClick={() => void handleSave()}
            className="btn-primary rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            {saving ? t(props.lang, 'saving') : t(props.lang, 'saveModel')}
          </button>
        </div>

        {/* Privacy & Updates Section */}
        {(props.onToggleAutoUpdate || props.onManualUpdateCheck) && (
          <div className="space-y-3 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold">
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
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => void handleManualCheck()}
                  className="btn-ghost inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium disabled:opacity-50"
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
    </Dialog>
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
  onStarted: () => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [destConn, setDestConn] = useState(props.sourceConn)
  const [destBucket, setDestBucket] = useState(props.sourceBucket)
  const [destPrefix, setDestPrefix] = useState('backups/')
  const [storageClass, setStorageClass] = useState('')
  const [starting, setStarting] = useState(false)
  const changes = useChanges()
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
      const dest = {
        destConnectionId: destConn,
        destBucket: targetBucket,
        destPrefix,
        storageClass: storageClass || undefined,
      }
      const change = await changes.run({
        conn: props.sourceConn,
        bucket: props.sourceBucket,
        intent: isCopy
          ? { type: 'copy', keys: props.sourceKeys, ...dest }
          : { type: 'sync', prefix: props.sourcePrefix, ...dest },
      })
      if (!change) return
      props.onClose()
      if (change.status === 'applying') props.onStarted()
    } finally {
      setStarting(false)
    }
  }

  return (
    <Dialog
      label={isCopy ? t(props.lang, 'copySelectedTitle') : t(props.lang, 'copySyncTitle')}
      title={
        <>
          <ArrowRightLeft className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
          {isCopy
            ? `${t(props.lang, 'copySelectedTitle')} (${props.sourceKeys.length})`
            : t(props.lang, 'copySyncTitle')}
        </>
      }
      width="max-w-lg"
      onClose={props.onClose}
    >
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
              // Every provider names its classes differently.
              setStorageClass('')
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
              {destConn === props.sourceConn
                ? props.lang === 'zh'
                  ? '保留原存储类型'
                  : 'Keep the storage class'
                : props.lang === 'zh'
                  ? '目标的默认存储类型'
                  : 'Default storage class there'}
            </option>
            {getStorageClassOptions(props.connections.find((c) => c.id === destConn)?.provider).map(
              (c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ),
            )}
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
    </Dialog>
  )
}

// ── 4. Transfer Queue Drawer ─────────────────────────────────────────────────────────────────
export function TransfersDrawer(props: {
  lang: Lang
  open: boolean
  jobs: TransferJob[]
  onNotify?: (msg: string, tone?: 'ok' | 'err') => void
  onClose: () => void
}) {
  const changes = useChanges()
  if (!props.open) return null
  const statusLabel = (status: TransferJob['status']) => {
    if (props.lang !== 'zh') return status
    const map: Record<TransferJob['status'], string> = {
      running: '进行中',
      completed: '已完成',
      partial: '部分完成',
      failed: '失败',
      cancelled: '已取消',
    }
    return map[status] || status
  }

  return (
    <section
      aria-label={t(props.lang, 'transferQueueTitle')}
      className="surface-glass animate-modal fixed bottom-12 left-4 z-40 w-[420px] max-w-[92vw] overflow-hidden rounded-2xl border"
      style={{ borderColor: 'var(--border-strong)' }}
    >
      <div
        className="flex items-center justify-between border-b px-4 py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span className="font-semibold text-[13px] tracking-tight">
          {t(props.lang, 'transferQueueTitle')} ({props.jobs.length})
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={async () => {
              try {
                await apiJson('/api/transfers/clear', { method: 'POST' })
              } catch (err) {
                props.onNotify?.(messageOf(err), 'err')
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
            aria-label={serverText('Close')}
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
                className="rounded-xl border p-3 text-[12px]"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold">{serverText(j.title)}</span>
                  <span
                    className={`shrink-0 font-mono-num text-[11px] font-semibold uppercase ${
                      j.status === 'completed'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : j.status === 'failed' || j.status === 'partial'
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
                      j.status === 'failed' || j.status === 'partial'
                        ? 'bg-rose-500'
                        : j.status === 'completed'
                          ? 'bg-emerald-500'
                          : 'bg-indigo-500'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div
                  className="mt-1.5 flex justify-between font-mono-num text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>
                    {j.itemsDone}/{j.itemsTotal} · {formatBytes(j.bytesDone)}
                    {j.speedBytesPerSec > 0 ? ` · ${formatBytes(j.speedBytesPerSec)}/s` : ''}
                  </span>
                  {j.status === 'running' ? (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiJson(`/api/transfers/${encodeURIComponent(j.id)}/cancel`, {
                            method: 'POST',
                          })
                        } catch (err) {
                          props.onNotify?.(messageOf(err), 'err')
                        }
                      }}
                      className="text-rose-600 hover:underline dark:text-rose-400"
                    >
                      {t(props.lang, 'cancel')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => changes.open(j.changeId)}
                      className="hover:underline"
                    >
                      {props.lang === 'zh' ? '查看结果' : 'Result'}
                    </button>
                  )}
                </div>
                {j.error && (
                  <div className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
                    {serverText(j.error)}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}
