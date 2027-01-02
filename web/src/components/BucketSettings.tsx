/** The settings of one bucket: what they are in plain words, and the ones that can be edited here. */
import { CheckCircle2, RefreshCw, XCircle } from 'lucide-react'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, messageOf, qs, serverText } from '../api'
import { useChanges } from '../changes'
import { useDirty } from '../dirty'
import { type Lang, lifecycleText, t } from '../i18n'
import type {
  BucketView,
  ConfigSection,
  CorsProbeResult,
  CorsRule,
  PublicAccessBlock,
} from '../types'
import { useShown } from './Kept'

const muted = { color: 'var(--text-muted)' }

/** Whether an object address, virtual-hosted or path style, is of this bucket. */
function isUrlOf(url: string, bucket: string): boolean {
  try {
    const { host, pathname } = new URL(url)
    return host.startsWith(`${bucket}.`) || `${pathname}/`.startsWith(`/${bucket}/`)
  } catch {
    return true
  }
}

type Editable = 'policy' | 'cors' | 'publicAccessBlock'

/** An edit in progress, and the version of the setting it started from. */
interface Drafts {
  policy?: { value: string; base?: string }
  cors?: { value: string; base?: string }
  publicAccessBlock?: { value: PublicAccessBlock; base?: string }
}

const NO_BLOCK: PublicAccessBlock = {
  blockPublicAcls: false,
  ignorePublicAcls: false,
  blockPublicPolicy: false,
  restrictPublicBuckets: false,
}

const notOffered = (lang: Lang) =>
  lang === 'zh' ? '此存储不提供这项设置' : 'Not offered by this storage'

/** Save and revert for one setting, or why it cannot be edited. */
function SectionActions(props: {
  lang: Lang
  label: string
  unreadable: boolean
  /** The storage has this setting. */
  offered: boolean
  writable: boolean
  dirty: boolean
  busy: boolean
  saving: boolean
  /** The setting changed after the draft was started. */
  stale: boolean
  onRevert: () => void
  onRebase: () => void
  onSave: () => void
}) {
  const zh = props.lang === 'zh'
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
      {props.dirty && props.stale && (
        <button
          type="button"
          onClick={props.onRebase}
          title={
            zh
              ? '保存前会显示你的草稿和最新设置的差别'
              : 'Before saving you see how your draft differs from the newest settings'
          }
          className="font-medium text-amber-700 underline dark:text-amber-300"
        >
          {zh
            ? '别人改了这项设置，和最新的对比后保存'
            : 'Someone changed this. Compare with the newest'}
        </button>
      )}
      {props.unreadable ? (
        <span className="font-medium text-amber-700 dark:text-amber-300">
          {zh ? '无法读取，不能编辑' : 'Unreadable, so it cannot be edited'}
        </span>
      ) : !props.offered ? (
        <span style={{ color: 'var(--text-muted)' }}>{notOffered(props.lang)}</span>
      ) : !props.writable ? (
        <span style={{ color: 'var(--text-muted)' }}>
          {zh ? '只能查看，不能在这里修改' : 'Can be read but not changed here'}
        </span>
      ) : props.dirty ? (
        <button type="button" disabled={props.busy} onClick={props.onRevert} className="btn">
          {zh ? '放弃修改' : 'Revert'}
        </button>
      ) : null}
      {props.offered && (
        <button
          type="button"
          disabled={props.busy || !props.writable || !props.dirty}
          onClick={props.onSave}
          className={props.dirty ? 'btn-primary' : 'btn'}
        >
          {props.saving ? t(props.lang, 'saving') : props.label}
        </button>
      )}
    </div>
  )
}

export function BucketSettings(props: {
  lang: Lang
  conn: string
  bucket: string
  refreshNonce?: number
  /** Opens the test of a web page. */
  testNonce: number
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const zh = props.lang === 'zh'
  const shown = useShown()
  const changes = useChanges()
  const [gov, setGov] = useState<BucketView | null>(null)
  const [govLoading, setGovLoading] = useState(false)
  const [govError, setGovError] = useState('')
  const [drafts, setDrafts] = useState<Drafts>({})
  const [savingKind, setSavingKind] = useState<Editable | null>(null)
  useDirty('governance', Object.keys(drafts).length > 0, () => setDrafts({}))

  const [testOpen, setTestOpen] = useState(false)
  const [corsOrigin, setCorsOrigin] = useState('https://app.example.com')
  const [corsMethod, setCorsMethod] = useState('GET')
  const [corsUrl, setCorsUrl] = useState('')
  const [corsResult, setCorsResult] = useState<CorsProbeResult | null>(null)
  /** False when the tested address is not of the open bucket, so a fix here would not help. */
  const [corsHere, setCorsHere] = useState(true)
  const [corsLoading, setCorsLoading] = useState(false)
  const govSeqRef = useRef(0)
  const govAbortRef = useRef<AbortController | null>(null)
  const loadedScopeRef = useRef('')
  const corsSeqRef = useRef(0)
  useEffect(() => {
    if (props.testNonce) setTestOpen(true)
  }, [props.testNonce])

  const scopeKey = `${props.conn}\0${props.bucket}`
  const [shownScope, setShownScope] = useState(scopeKey)
  if (shownScope !== scopeKey) {
    setShownScope(scopeKey)
    setGov(null)
    setGovError('')
    setDrafts({})
    setCorsResult(null)
    setCorsLoading(false)
    loadedScopeRef.current = ''
  }

  const loadGovernance = useCallback(async () => {
    if (!props.bucket) return
    govAbortRef.current?.abort()
    const ac = new AbortController()
    govAbortRef.current = ac
    const seq = ++govSeqRef.current
    setGovLoading(true)
    setGovError('')
    try {
      const data = await apiJson<BucketView>(
        `/api/governance${qs({ conn: props.conn, bucket: props.bucket })}`,
        { signal: ac.signal },
      )
      if (govSeqRef.current !== seq || ac.signal.aborted) return
      // Drafts stay, each with the version it started from.
      setGov(data)
      loadedScopeRef.current = scopeKey
    } catch (err) {
      if (govSeqRef.current !== seq || ac.signal.aborted) return
      const msg = messageOf(err)
      setGovError(msg)
      setGov(null)
    } finally {
      if (govSeqRef.current === seq) setGovLoading(false)
    }
  }, [props.conn, props.bucket, scopeKey])

  // Nothing of another bucket stays on screen; hidden view pauses loads.
  useEffect(() => {
    if (!shown) {
      govAbortRef.current?.abort()
      setGovLoading(false)
      return
    }
    if (loadedScopeRef.current !== scopeKey) void loadGovernance()
    return () => {
      govAbortRef.current?.abort()
      govSeqRef.current += 1
      corsSeqRef.current += 1
    }
  }, [shown, scopeKey, loadGovernance])
  const read = useRef(props.refreshNonce ?? 0)
  useEffect(() => {
    if ((props.refreshNonce ?? 0) === read.current) return
    read.current = props.refreshNonce ?? 0
    if (!shown) loadedScopeRef.current = ''
    else void loadGovernance()
  }, [props.refreshNonce, shown, loadGovernance])

  const isStale = (section: Editable) =>
    Boolean(drafts[section]) && gov !== null && drafts[section]!.base !== gov.versions[section]
  /** Keeps the text. Saving then shows how it differs from the settings of now. */
  const rebase = (section: Editable) =>
    setDrafts((d) => ({ ...d, [section]: { ...d[section], base: gov?.versions[section] } }))
  const dropDraft = (section: Editable) => setDrafts(({ [section]: _, ...rest }) => rest)

  const policyText =
    drafts.policy?.value ?? (gov?.policy ? JSON.stringify(gov.policy, null, 2) : '')
  const corsText = drafts.cors?.value ?? JSON.stringify(gov?.corsRules ?? [], null, 2)
  const accessBlock = drafts.publicAccessBlock?.value ?? gov?.publicAccessBlock ?? NO_BLOCK
  const unreadable = (section: string) => Boolean(gov?.unreadableSections?.includes(section))
  const writable = (section: ConfigSection) => gov?.versions[section] !== undefined
  const offered = (section: string) => !gov?.unsupportedSections?.includes(section)

  const save = async (section: Editable) => {
    const draft = drafts[section]
    if (savingKind || !draft) return
    let value: unknown = draft.value
    if (typeof value === 'string') {
      try {
        value = value.trim() ? JSON.parse(value) : section === 'cors' ? [] : null
      } catch (err) {
        props.onNotify(`${zh ? 'JSON 格式无效' : 'Invalid JSON'}: ${messageOf(err)}`, 'err')
        return
      }
    }
    setSavingKind(section)
    try {
      const done = await changes.run({
        conn: props.conn,
        bucket: props.bucket,
        intent: { type: 'config', section, value, baseVersion: draft.base ?? '' },
      })
      // The app reloads the settings after every applied change.
      if (done?.status === 'applied') dropDraft(section)
      // It may have been refused because the setting changed. The newest version offers a way on.
      else void loadGovernance()
    } finally {
      setSavingKind(null)
    }
  }

  const addCorsRule = async (corsRule: CorsRule) => {
    const done = await changes.run({
      conn: props.conn,
      bucket: props.bucket,
      intent: { type: 'fix', fix: 'add_cors_rule', corsRule },
    })
    if (done?.status === 'applied') setCorsResult(null)
  }

  const handleCorsProbe = async () => {
    const seq = ++corsSeqRef.current
    const here = !corsUrl.trim() || isUrlOf(corsUrl.trim(), props.bucket)
    setCorsLoading(true)
    try {
      const res = await apiJson<CorsProbeResult>('/api/cors-probe', {
        method: 'POST',
        body: JSON.stringify({
          conn: props.conn,
          bucket: props.bucket,
          origin: corsOrigin,
          method: corsMethod,
          url: corsUrl.trim() || undefined,
        }),
      })
      if (corsSeqRef.current !== seq) return
      setCorsResult(res)
      setCorsHere(here)
    } catch (err) {
      if (corsSeqRef.current === seq) {
        props.onNotify(messageOf(err), 'err')
      }
    } finally {
      if (corsSeqRef.current === seq) setCorsLoading(false)
    }
  }

  const summary = (g: BucketView): [string, string][] => {
    const value = (section: string, read: string) =>
      !offered(section)
        ? notOffered(props.lang)
        : unreadable(section)
          ? zh
            ? '无法读取'
            : 'Unreadable'
          : read
    const versioning: Record<string, string> = zh
      ? { Enabled: '已开启', Suspended: '已暂停', Disabled: '未开启' }
      : { Enabled: 'On', Suspended: 'Suspended', Disabled: 'Off' }
    return [
      [
        zh ? '版本控制' : 'Versioning',
        value('versioning', versioning[g.versioning] ?? g.versioning ?? '—'),
      ],
      [zh ? '默认加密' : 'Encryption', value('encryption', g.encryption || (zh ? '无' : 'None'))],
      [
        zh ? 'ACL / 所有权' : 'ACL / ownership',
        g.ownership || g.acl || value(offered('acl') ? 'acl' : 'ownership', '—'),
      ],
    ]
  }

  return (
    <div className="max-w-4xl">
      {govLoading && !gov ? (
        <div
          className="flex h-36 items-center justify-center gap-2.5 text-xs"
          style={{ color: 'var(--text-muted)' }}
        >
          <RefreshCw className="h-4 w-4 animate-spin text-[var(--accent-text)]" />
          {t(props.lang, 'loadingConfig')}
        </div>
      ) : !gov && govError ? (
        <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
          <XCircle className="h-6 w-6 text-rose-500" />
          <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
            {props.lang === 'zh' ? '加载存储桶配置失败' : 'Failed to load bucket config'}
          </div>
          <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
            {govError}
          </div>
          <button type="button" onClick={() => void loadGovernance()} className="btn">
            {props.lang === 'zh' ? '重试加载' : 'Retry'}
          </button>
        </div>
      ) : gov ? (
        <>
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 pb-4">
            {summary(gov).map(([k, v]) => (
              <Fragment key={k}>
                <dt style={muted}>{k}</dt>
                <dd className="break-words">{v}</dd>
              </Fragment>
            ))}
          </dl>

          <section data-testid="lifecycle-rules" className="surface-card py-4">
            <h3 className="font-semibold">{zh ? '生命周期规则' : 'Lifecycle rules'}</h3>
            {!offered('lifecycle') || unreadable('lifecycle') ? (
              <p className="mt-1" style={muted}>
                {offered('lifecycle') ? (zh ? '无法读取' : 'Unreadable') : notOffered(props.lang)}
              </p>
            ) : gov.lifecycleRules.length === 0 ? (
              <p className="mt-1" style={muted}>
                {zh
                  ? '没有规则，数据会一直保留。要自动删除或转换，在首页添加目标。'
                  : 'No rule, so data stays forever. Add a goal on the first page to delete or move it in time.'}
              </p>
            ) : (
              <ul className="mt-1 space-y-1">
                {gov.lifecycleRules.map((r) => (
                  <li key={r.id} title={r.id} className="break-words">
                    {lifecycleText(r, props.lang)}
                    {r.status === 'Disabled' && (
                      <span style={muted}>{zh ? '（已停用）' : ' (off)'}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <div className="surface-card py-4 space-y-3.5">
            <div className="flex items-center justify-between">
              <h3 className="text-[13px] font-semibold">{t(props.lang, 'blockPublicAccess')}</h3>
              <SectionActions
                lang={props.lang}
                label={t(props.lang, 'saveBpa')}
                unreadable={unreadable('publicAccessBlock')}
                offered={offered('publicAccessBlock')}
                writable={writable('publicAccessBlock')}
                dirty={Boolean(drafts.publicAccessBlock)}
                busy={Boolean(savingKind)}
                saving={savingKind === 'publicAccessBlock'}
                stale={isStale('publicAccessBlock')}
                onRevert={() => dropDraft('publicAccessBlock')}
                onRebase={() => rebase('publicAccessBlock')}
                onSave={() => void save('publicAccessBlock')}
              />
            </div>
            {offered('publicAccessBlock') && (
              <div className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
                {(
                  [
                    {
                      flag: 'blockPublicAcls',
                      zh: '阻止新增公开 ACL',
                      en: 'Block new public ACLs',
                    },
                    {
                      flag: 'ignorePublicAcls',
                      zh: '忽略现有公开 ACL',
                      en: 'Ignore existing public ACLs',
                    },
                    {
                      flag: 'blockPublicPolicy',
                      zh: '阻止新增公开存储桶策略',
                      en: 'Block new public bucket policies',
                    },
                    {
                      flag: 'restrictPublicBuckets',
                      zh: '限制公开存储桶的跨账号访问',
                      en: 'Restrict cross-account access to public buckets',
                    },
                  ] as const
                ).map(({ flag, zh, en }) => (
                  <label
                    key={flag}
                    className="flex cursor-pointer items-start gap-2"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={accessBlock[flag]}
                      disabled={!writable('publicAccessBlock')}
                      onChange={(e) => {
                        const value = { ...accessBlock, [flag]: e.target.checked }
                        setDrafts((d) => ({
                          ...d,
                          publicAccessBlock: {
                            value,
                            base: d.publicAccessBlock?.base ?? gov.versions.publicAccessBlock,
                          },
                        }))
                      }}
                      className="mt-0.5 accent-[var(--accent)]"
                    />
                    <div className="min-w-0">
                      <div className="font-medium">{props.lang === 'zh' ? zh : en}</div>
                      <div
                        className="font-mono-num text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {flag}
                      </div>
                    </div>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="surface-card py-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-[13px] font-semibold">{t(props.lang, 'bucketPolicyJson')}</h3>
              <SectionActions
                lang={props.lang}
                label={t(props.lang, 'savePolicy')}
                unreadable={unreadable('policy')}
                offered={offered('policy')}
                writable={writable('policy')}
                dirty={Boolean(drafts.policy)}
                busy={Boolean(savingKind)}
                saving={savingKind === 'policy'}
                stale={isStale('policy')}
                onRevert={() => dropDraft('policy')}
                onRebase={() => rebase('policy')}
                onSave={() => void save('policy')}
              />
            </div>
            {offered('policy') && (
              <textarea
                rows={8}
                value={policyText}
                aria-label={t(props.lang, 'bucketPolicyJson')}
                readOnly={!writable('policy')}
                onChange={(e) => {
                  const { value } = e.target
                  setDrafts((d) => ({
                    ...d,
                    policy: { value, base: d.policy?.base ?? gov.versions.policy },
                  }))
                }}
                placeholder={
                  unreadable('policy')
                    ? ''
                    : props.lang === 'zh'
                      ? '（空 — 当前未附加存储桶策略）'
                      : '(Empty — no bucket policy attached)'
                }
                className="field font-code w-full !h-auto p-3"
              />
            )}
          </div>

          <div className="surface-card py-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-[13px] font-semibold">{t(props.lang, 'corsRulesJson')}</h3>
              <SectionActions
                lang={props.lang}
                label={t(props.lang, 'saveCors')}
                unreadable={unreadable('cors')}
                offered={offered('cors')}
                writable={writable('cors')}
                dirty={Boolean(drafts.cors)}
                busy={Boolean(savingKind)}
                saving={savingKind === 'cors'}
                stale={isStale('cors')}
                onRevert={() => dropDraft('cors')}
                onRebase={() => rebase('cors')}
                onSave={() => void save('cors')}
              />
            </div>
            {offered('cors') && (
              <textarea
                rows={6}
                value={unreadable('cors') ? '' : corsText}
                aria-label={t(props.lang, 'corsRulesJson')}
                readOnly={!writable('cors')}
                onChange={(e) => {
                  const { value } = e.target
                  setDrafts((d) => ({
                    ...d,
                    cors: { value, base: d.cors?.base ?? gov.versions.cors },
                  }))
                }}
                className="field font-code w-full !h-auto p-3"
              />
            )}
            {offered('cors') && (
              <details
                open={testOpen}
                onToggle={(e) => setTestOpen(e.currentTarget.open)}
                className="space-y-2.5"
              >
                <summary className="link cursor-pointer">
                  {zh ? '测试某个网页能否访问' : 'Test whether a web page gets in'}
                </summary>
                <div className="space-y-2.5">
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <input
                      value={corsOrigin}
                      onChange={(e) => setCorsOrigin(e.target.value)}
                      placeholder="https://your-frontend.com"
                      className="field sm:col-span-2"
                    />
                    <select
                      value={corsMethod}
                      onChange={(e) => setCorsMethod(e.target.value)}
                      className="field "
                    >
                      <option value="GET">GET</option>
                      <option value="PUT">PUT</option>
                      <option value="POST">POST</option>
                      <option value="DELETE">DELETE</option>
                      <option value="HEAD">HEAD</option>
                    </select>
                  </div>
                  <input
                    value={corsUrl}
                    onChange={(e) => setCorsUrl(e.target.value)}
                    placeholder={
                      props.lang === 'zh'
                        ? '可选：实际对象 URL（留空则直接校验当前存储桶 CORS 规则）'
                        : 'Optional live object URL (leave empty to evaluate bucket CORS rules directly)'
                    }
                    className="field w-full"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCorsProbe()}
                    disabled={corsLoading}
                    className="btn-primary"
                  >
                    {corsLoading ? t(props.lang, 'probing') : t(props.lang, 'runCorsTest')}
                  </button>
                </div>

                {corsResult && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-semibold">
                        {corsResult.allowed ? (
                          <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                        ) : (
                          <XCircle className="h-5 w-5 text-rose-500" />
                        )}
                        <span>
                          {corsResult.allowed
                            ? t(props.lang, 'corsAllowed')
                            : t(props.lang, 'corsBlocked')}
                        </span>
                        <span
                          className="font-mono-num text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          (
                          {props.lang === 'zh'
                            ? corsResult.mode === 'live-http'
                              ? '实时 HTTP 预检'
                              : '规则模拟'
                            : corsResult.mode}
                          )
                        </span>
                      </div>
                      {!corsResult.allowed && corsHere && (
                        <button
                          type="button"
                          onClick={() => void addCorsRule(corsResult.suggestedRule)}
                          className="btn-primary"
                        >
                          {t(props.lang, 'applyCorsFix')}
                        </button>
                      )}
                    </div>
                    <div
                      className="text-[13px] leading-relaxed"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {serverText(corsResult.diagnosis)}
                    </div>
                    {!corsResult.allowed && !corsHere && (
                      <div className="text-[13px] text-amber-700 dark:text-amber-300">
                        {props.lang === 'zh'
                          ? `这个地址不属于当前打开的桶 ${props.bucket}。要修复，请先打开它所在的桶。`
                          : `This address is not of the open bucket ${props.bucket}. Open its bucket to fix it.`}
                      </div>
                    )}
                  </div>
                )}
              </details>
            )}
          </div>
        </>
      ) : null}
    </div>
  )
}
