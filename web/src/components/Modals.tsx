import { ExternalLink, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { ApiError, apiJson, messageOf, serverText, type UpdateCheckResponse } from '../api'
import { useChanges } from '../changes'
import { formatBytes, formatCount, type Lang, t } from '../i18n'
import type { ModelPreset, ProviderCatalogItem, TransferJob, WorkbenchState } from '../types'
import { Dialog } from './Dialog'

const line = { borderColor: 'var(--border-subtle)' }
const muted = { color: 'var(--text-muted)' }

/** One line of a form: its name, the control, and what to know about it. */
function Row(props: { label: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[112px_minmax(0,1fr)]">
      {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is the child */}
      <label className="contents">
        <span className="leading-7 sm:text-right" style={{ color: 'var(--text-secondary)' }}>
          {props.label}
        </span>
        {props.children}
      </label>
      {props.note && (
        <div className="text-[11px] sm:col-start-2" style={muted}>
          {props.note}
        </div>
      )}
    </div>
  )
}

function Answer(props: { ok: boolean; text: string }) {
  return (
    <div
      role="status"
      className={`break-words ${props.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}`}
    >
      {props.text}
    </div>
  )
}

// ── 1. Connect Cloud Storage + Auto-Import Modal ─────────────────────────────────────────────
/** Regions of Baidu BOS that have no HTTPS: https://cloud.baidu.com/doc/BOS/s/xjwvyq9l4 */
const BOS_HTTP_ONLY = ['fwh', 'hkg']

const PROVIDER: Record<string, { zh: string; en: string }> = {
  aws: { zh: 'AWS S3', en: 'AWS S3' },
  oss: { zh: '阿里云 OSS', en: 'Alibaba OSS' },
  cos: { zh: '腾讯云 COS', en: 'Tencent COS' },
  bos: { zh: '百度云 BOS', en: 'Baidu BOS' },
  r2: { zh: 'Cloudflare', en: 'Cloudflare' },
  minio: { zh: 'MinIO', en: 'MinIO' },
  's3-compatible': { zh: '其他 S3', en: 'Other S3' },
}

export function ConnectCloudModal(props: {
  lang: Lang
  open: boolean
  catalog: ProviderCatalogItem[]
  onClose: () => void
  onSaved: (name: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [provider, setProvider] = useState<ProviderCatalogItem['id']>('oss')
  const [name, setName] = useState('prod-oss')
  const nameTyped = useRef(false)
  const [region, setRegion] = useState('oss-cn-hangzhou')
  const [endpoint, setEndpoint] = useState('')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretAccessKey, setSecretAccessKey] = useState('')
  const [defaultBucket, setDefaultBucket] = useState('')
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
    nameTyped.current = false
    setSecretAccessKey('')
    setTestRes(null)
    if (!props.open) return
    let cancelled = false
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
  }, [props.open])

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

  const zh = props.lang === 'zh'
  const bring = async (suggestedName: string) => {
    setImportingName(suggestedName)
    try {
      await apiJson('/api/connections/import', {
        method: 'POST',
        body: JSON.stringify({ suggestedName }),
      })
      props.onNotify(zh ? `已导入 ${suggestedName}` : `Imported ${suggestedName}`)
      props.onSaved(suggestedName)
      if (openRef.current) props.onClose()
    } catch (err) {
      props.onNotify(messageOf(err), 'err')
    } finally {
      if (openRef.current) setImportingName(null)
    }
  }

  return (
    <Dialog
      label={t(props.lang, 'connectModalTitle')}
      title={t(props.lang, 'connectModalTitle')}
      subtitle={t(props.lang, 'connectModalSub')}
      width="max-w-xl"
      closable={!saving && !importingName}
      onClose={props.onClose}
    >
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault()
          void handleSave()
        }}
      >
        <div className="flex-1 space-y-3 overflow-y-auto p-5">
          {discovered.length > 0 && (
            <div data-testid="discovered" className="border-b pb-3" style={line}>
              <div style={muted}>
                {zh ? '在这台电脑上找到的密钥' : 'Credentials found on this computer'}
              </div>
              <ul className="max-h-40 overflow-y-auto">
                {discovered.map((d) => (
                  <li key={d.suggestedName} className="flex items-center gap-3 py-1.5">
                    <div className="min-w-0 flex-1">
                      <div className="truncate">
                        {d.suggestedName}{' '}
                        <span style={muted}>
                          {d.provider.toUpperCase()} · {d.region}
                        </span>
                      </div>
                      <div className="truncate text-[11px]" style={muted}>
                        {serverText(d.detail)}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={importingName === d.suggestedName}
                      onClick={() => void bring(d.suggestedName)}
                      className="btn"
                    >
                      {t(props.lang, 'importBtn')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <fieldset
            aria-label={zh ? '存储服务' : 'Storage service'}
            className="grid grid-cols-2 gap-2 sm:grid-cols-4"
          >
            {props.catalog.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={provider === c.id}
                onClick={() => selectProvider(c.id)}
                className="btn aria-pressed:!bg-[var(--accent-soft)] aria-pressed:!text-[var(--accent-text)]"
              >
                <span className="truncate">{PROVIDER[c.id]?.[props.lang] ?? c.label}</span>
              </button>
            ))}
          </fieldset>

          {provider === 'bos' && (
            <div className="text-amber-700 dark:text-amber-300">
              {zh
                ? '试验性支持：接口按官方文档实现，还没有在真实账号上充分验证。写入前请先用测试桶确认。'
                : 'Experimental: built from the official documentation, not yet proven on a real account. Try a test bucket before you write.'}
            </div>
          )}
          {provider === 'bos' && BOS_HTTP_ONLY.includes(region.trim()) && (
            <div data-testid="http-only" className="text-amber-700 dark:text-amber-300">
              {zh
                ? '这个地域只提供 HTTP：传输的内容不加密，网络上的其他人可能看到或改动。'
                : 'This region only offers HTTP: transfers are not encrypted, so others on the network could read or change them.'}
            </div>
          )}

          {curCat?.requiresEndpoint && (
            <Row label={zh ? '地址' : 'Address'}>
              <input
                data-autofocus
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder={curCat.endpointPlaceholder}
                className="field"
              />
            </Row>
          )}
          <Row label={zh ? '密钥 ID' : 'Key ID'}>
            <input
              data-autofocus={curCat?.requiresEndpoint ? undefined : true}
              value={accessKeyId}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setAccessKeyId(e.target.value)}
              placeholder={provider === 'cos' ? 'SecretId' : 'Access Key ID'}
              className="field"
            />
          </Row>
          <Row label={zh ? '密钥' : 'Secret key'}>
            <input
              type="password"
              value={secretAccessKey}
              onChange={(e) => setSecretAccessKey(e.target.value)}
              placeholder={provider === 'cos' ? 'SecretKey' : 'Secret Access Key'}
              className="field"
            />
          </Row>
          <Row label={zh ? '地域' : 'Region'}>
            <input
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              placeholder={curCat?.defaultRegion}
              list="region-suggestions"
              className="field"
            />
          </Row>
          <datalist id="region-suggestions">
            {(curCat?.regions || []).map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>
          <Row label={zh ? '名称' : 'Name'} note={zh ? '只在这里显示。' : 'Only shown here.'}>
            <input
              value={name}
              onChange={(e) => {
                nameTyped.current = true
                setName(e.target.value)
              }}
              className="field"
            />
          </Row>
          <Row
            label={zh ? '只用一个桶' : 'One bucket only'}
            note={
              provider === 'cos'
                ? zh
                  ? '可不填。密钥不能列出桶时要填，要带 -AppID。'
                  : 'Optional. Needed when the key may not list buckets. Include -AppID.'
                : zh
                  ? '可不填。密钥不能列出桶时要填。'
                  : 'Optional. Needed when the key may not list buckets.'
            }
          >
            <input
              value={defaultBucket}
              onChange={(e) => setDefaultBucket(e.target.value)}
              className="field"
            />
          </Row>
          {!curCat?.requiresEndpoint && (
            <Row
              label={zh ? '自定义地址' : 'Own address'}
              note={
                zh
                  ? '一般不用填，例如内网地址或绑定的域名。'
                  : 'Usually empty. For an internal address or your own domain.'
              }
            >
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder={curCat?.endpointPlaceholder}
                className="field"
              />
            </Row>
          )}
          {testRes && <Answer ok={testRes.ok} text={testRes.msg} />}
          {existing && existing === payload().name && (
            <div data-testid="connection-exists" className="text-amber-800 dark:text-amber-300">
              {zh
                ? `已有名为「${existing}」的连接。换个名称，或再次保存来替换它。`
                : `A connection named "${existing}" exists. Use another name, or save again to replace it.`}
            </div>
          )}
        </div>
        <div className="flex shrink-0 justify-end gap-2 border-t px-5 py-3" style={line}>
          <button
            type="button"
            onClick={() => void handleTest()}
            disabled={testing || saving}
            className="btn mr-auto"
          >
            {testing ? t(props.lang, 'testingConn') : t(props.lang, 'testConn')}
          </button>
          <button type="button" onClick={props.onClose} className="btn">
            {t(props.lang, 'cancel')}
          </button>
          <button type="submit" disabled={saving} className="btn-primary">
            {saving
              ? t(props.lang, 'saving')
              : existing && existing === payload().name
                ? zh
                  ? '替换现有连接'
                  : 'Replace it'
                : t(props.lang, 'saveConn')}
          </button>
        </div>
      </form>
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
  version: string
  theme: 'dark' | 'light' | null
  onLang: (lang: Lang) => void
  onTheme: (theme: 'dark' | 'light' | null) => void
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
      label={zh ? '设置' : 'Settings'}
      title={zh ? '设置' : 'Settings'}
      subtitle={`Storage Agent ${props.version}`}
      width="max-w-2xl"
      closable={!saving}
      onClose={props.onClose}
    >
      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <div className="flex items-center gap-2">
            {zh ? '语言' : 'Language'}
            <div className="segmented">
              {(['zh', 'en'] as const).map((l) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={props.lang === l}
                  onClick={() => props.onLang(l)}
                >
                  {l === 'zh' ? '中文' : 'English'}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2">
            {zh ? '外观' : 'Appearance'}
            <div className="segmented">
              {(
                [
                  [null, '跟随系统', 'System'],
                  ['light', '浅色', 'Light'],
                  ['dark', '深色', 'Dark'],
                ] as const
              ).map(([value, zhText, enText]) => (
                <button
                  key={enText}
                  type="button"
                  aria-pressed={props.theme === value}
                  onClick={() => props.onTheme(value)}
                >
                  {zh ? zhText : enText}
                </button>
              ))}
            </div>
          </div>
        </div>

        <h3 className="border-t pt-4 font-semibold" style={{ borderColor: 'var(--border-subtle)' }}>
          {t(props.lang, 'modelModalTitle')}
        </h3>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSave()
          }}
        >
          <Row label={zh ? '服务商' : 'Provider'} note={preset && serverText(preset.hint)}>
            <select
              value={selectedId}
              onChange={(e) => {
                const p = props.presets.find((x) => x.id === e.target.value)
                if (p) pickPreset(p)
              }}
              className="field"
            >
              {props.presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </Row>
          {(preset?.provider === 'compatible' || baseUrl) && (
            <Row label={zh ? '接口地址' : 'Address'}>
              <input
                value={baseUrl}
                onChange={(e) => {
                  setBaseUrl(e.target.value)
                  setOffered([])
                }}
                onBlur={fieldDone}
                placeholder="https://…/v1"
                className="field"
              />
            </Row>
          )}
          <Row label="API Key">
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              onBlur={fieldDone}
              placeholder={
                hasKey
                  ? zh
                    ? '已保存，留空则继续使用'
                    : 'Saved. Leave empty to keep it'
                  : preset?.needsKey
                    ? zh
                      ? '保存在本机，仅当前用户可读'
                      : 'Kept on this computer, readable only by you'
                    : zh
                      ? '不需要'
                      : 'Not needed'
              }
              className="field"
            />
          </Row>
          <Row label={zh ? '模型' : 'Model'}>
            {offered.length > 0 && !typing ? (
              <select
                value={modelId}
                onChange={(e) => {
                  if (e.target.value === OTHER_MODEL) return setTyping(true)
                  setModelId(e.target.value)
                  setChosen(true)
                }}
                className="field"
              >
                {!offered.includes(modelId) && (
                  <option value={modelId}>
                    {modelId || (zh ? '请选择模型' : 'Choose a model')}
                  </option>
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
                className="field"
              />
            )}
          </Row>
          <datalist id="model-suggestions">
            {(preset?.models || []).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>

          {needsKey && (
            <div data-testid="model-needs-key" style={muted}>
              {zh
                ? `还没有为 ${originOf(baseUrl) || preset?.label} 保存过密钥，请填写。其他地址的密钥不会发给它。`
                : `No key is saved for ${originOf(baseUrl) || preset?.label}. Enter one: keys of other addresses are never sent to it.`}
            </div>
          )}
          {offered.length > 0 && modelId.trim() && !offered.includes(modelId.trim()) && (
            <div data-testid="model-gone" className="text-amber-700 dark:text-amber-300">
              {zh
                ? `服务商的列表里没有模型 ${modelId}，它可能已下线。请从列表中另选一个。`
                : `The provider does not list the model ${modelId}. It may have been retired. Choose another one from the list.`}
            </div>
          )}
          {testRes && <Answer ok={testRes.ok} text={testRes.msg} />}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={testing || saving}
              className="btn"
            >
              {testing ? t(props.lang, 'verifying') : t(props.lang, 'verifyKey')}
            </button>
            <button
              type="submit"
              disabled={saving || needsKey || !modelId.trim()}
              className="btn-primary"
            >
              {saving ? t(props.lang, 'saving') : t(props.lang, 'saveModel')}
            </button>
          </div>
        </form>

        {/* Privacy & Updates Section */}
        {(props.onToggleAutoUpdate || props.onManualUpdateCheck) && (
          <div className="space-y-3 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h3 className="font-semibold">
                  {zh ? '启动时检查更新' : 'Look for updates at start'}
                </h3>
                <p
                  className="mt-1 text-[11px] leading-relaxed"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {props.updateCheckDisabledByEnv
                    ? zh
                      ? '已由环境变量 SAGENT_NO_UPDATE_CHECK=1 强制禁用自动更新检查。'
                      : 'Automatic update checks are disabled by SAGENT_NO_UPDATE_CHECK=1.'
                    : zh
                      ? '关闭时，启动不会联网。'
                      : 'While this is off, starting makes no request to the internet.'}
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
                    autoUpdateChecked ? 'bg-[var(--accent)]' : 'bg-slate-300 dark:bg-slate-700'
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
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => void handleManualCheck()}
                  className="btn"
                >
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
                        className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline"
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
                      className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline"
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

  const titleOf = (j: TransferJob) => {
    if (props.lang !== 'zh') return serverText(j.title)
    const n = `${formatCount(j.itemsTotal)} 个对象`
    const what = {
      upload: `上传 ${n}`,
      copy: `拷贝 ${n}到 ${j.destination}`,
      move: `移动 ${n}到 ${j.destination}`,
      delete: `删除 ${n}`,
      restore: `恢复 ${n}`,
      'storage-class': `更改 ${n}的存储类型`,
    }[j.kind]
    return j.title.startsWith('Undo: ') ? `撤销：${what}` : what
  }

  return (
    <section
      aria-label={t(props.lang, 'transferQueueTitle')}
      className="surface-float animate-modal fixed right-3 bottom-9 z-40 w-[400px] max-w-[92vw] overflow-hidden rounded-lg border"
      style={line}
    >
      <div
        className="flex items-center justify-between border-b px-4 py-2"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span className="font-semibold">{t(props.lang, 'transferQueueTitle')}</span>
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
            className="link text-[11px]"
          >
            {t(props.lang, 'clearQueue')}
          </button>
          <button
            type="button"
            onClick={props.onClose}
            className="icon-btn"
            aria-label={serverText('Close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
      <div className="max-h-72 overflow-y-auto px-4">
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
              <div key={j.id} className="border-b py-2.5 last:border-b-0" style={line}>
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate" title={titleOf(j)}>
                    {titleOf(j)}
                  </span>
                  <span
                    className={`shrink-0 text-[11px] ${
                      j.status === 'completed'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : j.status === 'failed' || j.status === 'partial'
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-[var(--accent-text)]'
                    }`}
                  >
                    {statusLabel(j.status)}
                  </span>
                </div>
                {j.status === 'running' && (
                  <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--bg-field)]">
                    <div
                      className="h-full rounded-full bg-[var(--accent)]"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}
                <div
                  className="mt-0.5 flex justify-between text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>
                    {j.itemsTotal > 1 &&
                      `${formatCount(j.itemsDone)} / ${formatCount(j.itemsTotal)} · `}
                    {formatBytes(j.bytesDone)}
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
