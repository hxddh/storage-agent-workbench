import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Globe,
  Link2,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, messageOf, qs } from '../api'
import { useChanges } from '../changes'
import { guard, useDirty } from '../dirty'
import { formatBytes, type Lang, t } from '../i18n'
import type {
  AuditFinding,
  AuditReport,
  BucketView,
  ConfigSection,
  CorsProbeResult,
  CorsRule,
  DeletedObject,
  FixId,
  PublicAccessBlock,
} from '../types'

const SEV_CLS: Record<string, string> = {
  critical: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30',
  high: 'bg-amber-500/12 text-amber-800 dark:text-amber-300 border-amber-500/30',
  medium: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border-indigo-500/30',
  info: 'bg-slate-500/12 text-slate-700 dark:text-slate-300 border-slate-500/25',
}

const SEV_BAR: Record<string, string> = {
  critical: 'bg-rose-500',
  high: 'bg-amber-500',
  medium: 'bg-indigo-500',
  info: 'bg-slate-400',
}

const ZH_FINDINGS: Record<string, { title: string; detail: string; remediation: string }> = {
  BPA_MISSING: {
    title: '没有配置公共访问阻止 (Block Public Access)',
    detail: '4 项桶级保护都没有打开，公开的 ACL 或策略可以生效。账号级别的设置不在检查范围内。',
    remediation: '打开全部 4 项保护，除非这个桶本来就要公开。',
  },
  PUBLIC_ACL_IGNORED: {
    title: '存储桶 ACL 是公开的，但现在不生效',
    detail: '公共访问阻止让 S3 忽略公开的 ACL。如果关掉它，这个 ACL 会重新生效。',
    remediation: '把存储桶 ACL 改为私有。',
  },
  BPA_INCOMPLETE: {
    title: '公共访问阻止 (Block Public Access) 未全部开启',
    detail: '有保护开关没有打开，公开的 ACL 或策略可以生效。账号级别的设置不在检查范围内。',
    remediation: '打开全部 4 项保护，除非这个桶本来就要公开。',
  },
  PUBLIC_ACCESS_NOT_VISIBLE: {
    title: '看不到 R2 桶是否公开',
    detail: 'R2 的 S3 接口不返回 r2.dev 访问和自定义域名的设置，所以这一项没有检查。',
    remediation: '请到 Cloudflare 控制台查看这个桶的公开访问设置。',
  },
  PUBLIC_BUCKET_ACL: {
    title: '存储桶 ACL 对账号外开放',
    detail: '当前 ACL 允许本账号以外的人访问。',
    remediation: '把桶 ACL 设为私有，通过 CDN 或签名链接分发文件。',
  },
  PUBLIC_BUCKET_POLICY: {
    title: '桶策略对所有人放行',
    detail: '有一条策略语句允许任何人访问，而且没有能限定来源的条件。',
    remediation: '写明需要访问的主体，或加上固定组织、账号、VPC、IP 段的条件。',
  },
  NO_DEFAULT_ENCRYPTION: {
    title: '没有默认服务端加密',
    detail: '桶上没有默认加密规则。',
    remediation: '用服务商托管密钥或 KMS 开启默认加密。',
  },
  OBJECT_WRITER_OWNERSHIP: {
    title: '对象归上传者所有 (ObjectWriter)',
    detail: '其他账号上传的对象可能归对方所有，桶策略无法授权访问它们。',
    remediation: '确认没有依赖 ACL 之后，改为 BucketOwnerEnforced。',
  },
  CORS_WILDCARD_WRITE: {
    title: 'CORS 允许任意网站发起写请求',
    detail: '请求仍然需要有效凭证或签名链接，但任何网站都可以发送。',
    remediation: '把 "*" 换成你自己的网站地址。',
  },
  OSS_NO_REFERER: {
    title: '没有配置防盗链 (Referer 白名单)',
    detail: '只有当这个桶直接给网页提供文件时才有影响。',
    remediation: '如果桶里放的是公开图片或视频，请设置 Referer 白名单。',
  },
  LIFECYCLE_128KIB_TRAP: {
    title: '生命周期规则可能把小文件转入低频类存储',
    detail: '低频类存储有最小计费大小，小文件转过去可能更贵，还要付转换请求费。',
    remediation:
      '如果前缀下小文件很多，另建一条带最小体积的转换规则。不要把体积过滤加到同时负责过期删除的规则上，否则小文件会不再过期。',
  },
  INCOMPLETE_MULTIPARTS: {
    title: '有超过一天未完成的分片上传',
    detail: '这些分片按存储计费，但普通列表里看不到。它们的大小没有测量。',
    remediation: '添加自动清理规则，或手动清理规则还没处理到的部分。',
  },
  NO_ABORT_MPU_RULE: {
    title: '没有（或没有完全覆盖的）未完成分片清理规则',
    detail: '上传失败留下的分片会一直计费，直到有人清理。',
    remediation: '添加 7 天后清理未完成上传的生命周期规则。',
  },
  VERSIONING_NO_EXPIRE: {
    title: '旧版本没有（或没有完全覆盖的）过期规则',
    detail: '被覆盖或删除的旧版本都会继续计费。',
    remediation: '如果保留要求允许，让旧版本在一段时间（例如 90 天）后过期。过期后无法恢复。',
  },
  VERSIONING_NONCURRENT_BLOAT: {
    title: '抽样中大部分是旧版本或删除标记',
    detail: '它们不会出现在普通列表里。',
    remediation: '检查旧版本的保留时间是否过长。',
  },
  ACTIVE_SMALL_FILES_IN_IA: {
    title: '低频类存储里有按最小体积计费的小文件',
    detail: '这些小文件的计费大小超过实际大小。',
    remediation: '小文件留在标准存储，或合并成大文件。',
  },
  LAKEHOUSE_TABLE_DETECTED: {
    title: '发现数据湖表',
    detail: '表目录下的文件可能被表元数据引用，直接删除会损坏表。',
    remediation: '用表引擎自带的合并与过期命令清理。',
  },
  AUDIT_COVERAGE_INCOMPLETE: {
    title: '有内容没能检查',
    detail: '部分配置无法读取，依赖它们的检查已跳过。',
    remediation: '给当前凭证补充读取权限后重新体检。',
  },
}

const ZH_FIX: Record<FixId, string> = {
  enable_bpa: '打开全部 4 项保护',
  remove_public_policy: '移除公开语句',
  enable_encryption: '开启默认加密',
  add_abort_multipart_rule: '添加 7 天清理规则',
  add_noncurrent_expiration_rule: '添加 90 天过期规则',
  add_cors_rule: '添加 CORS 规则',
}

const ZH_SEV: Record<string, string> = {
  critical: '严重',
  high: '高危',
  medium: '中危',
  info: '提示',
}
const ZH_CAT: Record<string, string> = {
  security: '安全',
  cost: '成本',
  reliability: '可靠性',
  lakehouse: '数据湖',
}

function localizeFinding(lang: Lang, f: AuditFinding) {
  const zh = lang === 'zh' ? ZH_FINDINGS[f.code] : undefined
  return {
    sev: (lang === 'zh' && ZH_SEV[f.severity]) || f.severity.toUpperCase(),
    cat: (lang === 'zh' && ZH_CAT[f.category]) || f.category,
    title: zh?.title ?? f.title,
    detail: zh?.detail ?? f.detail,
    /** The names and numbers, which only the server's text has. */
    facts: zh ? `${f.title} ${f.detail}` : undefined,
    remediation: zh?.remediation ?? f.remediation,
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

function HealthScoreRing(props: {
  /** Null when the audit was incomplete. */
  score: number | null
  grade: string
  lang?: Lang
}) {
  const incomplete = props.score === null
  const clamped = Math.max(0, Math.min(100, props.score ?? 0))
  const r = 32
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - clamped / 100)
  const tone = incomplete
    ? { stroke: '#f59e0b', text: 'text-amber-600 dark:text-amber-400' }
    : clamped >= 85
      ? { stroke: '#10b981', text: 'text-emerald-600 dark:text-emerald-400' }
      : clamped >= 65
        ? { stroke: '#f59e0b', text: 'text-amber-600 dark:text-amber-400' }
        : { stroke: '#f43f5e', text: 'text-rose-600 dark:text-rose-400' }

  return (
    <div className="relative flex h-[76px] w-[76px] shrink-0 items-center justify-center">
      <svg viewBox="0 0 80 80" className="h-full w-full -rotate-90" aria-hidden="true">
        <circle
          cx="40"
          cy="40"
          r={r}
          fill="none"
          stroke="var(--border-strong)"
          strokeWidth="5.5"
          opacity="0.55"
        />
        <circle
          cx="40"
          cy="40"
          r={r}
          fill="none"
          stroke={tone.stroke}
          strokeWidth="5.5"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={{ transition: 'stroke-dashoffset 600ms cubic-bezier(0.16, 1, 0.3, 1)' }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center font-mono-num">
        <span className={`text-[21px] font-bold leading-none tracking-tight ${tone.text}`}>
          {incomplete ? '?' : props.grade}
        </span>
        <span className="mt-0.5 text-[10px] font-semibold" style={{ color: 'var(--text-muted)' }}>
          {incomplete ? (props.lang === 'zh' ? '不完整' : 'Partial') : `${clamped}/100`}
        </span>
      </div>
    </div>
  )
}

/** Save and revert for one setting, or why it cannot be edited. */
function SectionActions(props: {
  lang: Lang
  label: string
  unreadable: boolean
  writable: boolean
  dirty: boolean
  busy: boolean
  saving: boolean
  onRevert: () => void
  onSave: () => void
}) {
  const zh = props.lang === 'zh'
  return (
    <div className="flex items-center gap-2 text-xs">
      {props.unreadable ? (
        <span className="font-medium text-amber-700 dark:text-amber-300">
          {zh ? '无法读取，不能编辑' : 'Unreadable, so it cannot be edited'}
        </span>
      ) : !props.writable ? (
        <span style={{ color: 'var(--text-muted)' }}>
          {zh ? '此服务商不支持在这里修改' : 'Not editable for this provider'}
        </span>
      ) : props.dirty ? (
        <button
          type="button"
          disabled={props.busy}
          onClick={props.onRevert}
          className="btn-ghost rounded-xl border px-3 py-1.5 font-medium"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {zh ? '放弃修改' : 'Revert'}
        </button>
      ) : null}
      <button
        type="button"
        disabled={props.busy || !props.writable || !props.dirty}
        onClick={props.onSave}
        className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 font-medium disabled:cursor-not-allowed disabled:opacity-45"
      >
        <Save className="h-3.5 w-3.5" />
        {props.saving ? t(props.lang, 'saving') : props.label}
      </button>
    </div>
  )
}

export function GovernanceOpsView(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  refreshNonce?: number
  focusTool?: { tool: 'undelete' | 'cors' | 'xray'; xrayUrl?: string; nonce: number } | null
  headerLeading?: ReactNode
  headerTrailing?: ReactNode
  onAskCopilot?: (prompt: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const changes = useChanges()
  const [subTab, setSubTab] = useState<'audit' | 'config' | 'undelete' | 'cors' | 'xray'>('audit')
  const [lastTool, setLastTool] = useState<'undelete' | 'cors' | 'xray'>('undelete')

  // Audit state
  const [audit, setAudit] = useState<AuditReport | null>(null)
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditError, setAuditError] = useState('')
  const [sevFilter, setSevFilter] = useState<'all' | 'critical' | 'high' | 'medium'>('all')

  // Bucket Config Editor state
  const [gov, setGov] = useState<BucketView | null>(null)
  const [govLoading, setGovLoading] = useState(false)
  const [govError, setGovError] = useState('')
  const [drafts, setDrafts] = useState<Drafts>({})
  const [savingKind, setSavingKind] = useState<Editable | null>(null)
  useDirty('governance', Object.keys(drafts).length > 0, () => setDrafts({}))

  // Undelete state
  const [deleted, setDeleted] = useState<DeletedObject[]>([])
  const [delTruncated, setDelTruncated] = useState(false)
  const [delLoading, setDelLoading] = useState(false)
  const [delError, setDelError] = useState('')
  const [delSelected, setDelSelected] = useState<Set<string>>(new Set())
  const [restoring, setRestoring] = useState(false)

  // CORS Probe state
  const [corsOrigin, setCorsOrigin] = useState('https://app.example.com')
  const [corsMethod, setCorsMethod] = useState('GET')
  const [corsUrl, setCorsUrl] = useState('')
  const [corsResult, setCorsResult] = useState<CorsProbeResult | null>(null)
  const [corsLoading, setCorsLoading] = useState(false)

  // Presigned URL X-Ray state
  const [xrayInput, setXrayInput] = useState('')
  const [xrayResult, setXrayResult] = useState<Record<string, any> | null>(null)
  const [xrayLoading, setXrayLoading] = useState(false)

  const auditSeqRef = useRef(0)
  const govSeqRef = useRef(0)
  const delSeqRef = useRef(0)
  const corsSeqRef = useRef(0)
  const xraySeqRef = useRef(0)
  const onNotifyRef = useRef(props.onNotify)
  onNotifyRef.current = props.onNotify

  const runAudit = useCallback(async () => {
    if (!props.bucket) return
    const seq = ++auditSeqRef.current
    setAuditLoading(true)
    setAuditError('')
    try {
      const data = await apiJson<AuditReport>('/api/audit', {
        method: 'POST',
        body: JSON.stringify({ conn: props.conn, bucket: props.bucket }),
      })
      if (auditSeqRef.current !== seq) return
      setAudit(data)
    } catch (err) {
      if (auditSeqRef.current !== seq) return
      const msg = messageOf(err)
      setAuditError(msg)
      setAudit(null)
    } finally {
      if (auditSeqRef.current === seq) setAuditLoading(false)
    }
  }, [props.conn, props.bucket])

  const loadGovernance = useCallback(async () => {
    if (!props.bucket) return
    const seq = ++govSeqRef.current
    setGovLoading(true)
    setGovError('')
    try {
      const data = await apiJson<BucketView>(
        `/api/governance${qs({ conn: props.conn, bucket: props.bucket })}`,
      )
      if (govSeqRef.current !== seq) return
      // Drafts stay, each with the version it started from.
      setGov(data)
    } catch (err) {
      if (govSeqRef.current !== seq) return
      const msg = messageOf(err)
      setGovError(msg)
      setGov(null)
    } finally {
      if (govSeqRef.current === seq) setGovLoading(false)
    }
  }, [props.conn, props.bucket])

  const loadDeleted = useCallback(async () => {
    if (!props.bucket) return
    const seq = ++delSeqRef.current
    setDelLoading(true)
    setDelError('')
    try {
      const res = await apiJson<{ deleted: DeletedObject[]; truncated: boolean }>(
        `/api/deleted${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix })}`,
      )
      if (delSeqRef.current !== seq) return
      setDeleted(res.deleted)
      setDelTruncated(res.truncated)
      setDelSelected(new Set())
    } catch (err) {
      if (delSeqRef.current !== seq) return
      const msg = messageOf(err)
      setDelError(msg)
    } finally {
      if (delSeqRef.current === seq) setDelLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const subTabRef = useRef(subTab)
  subTabRef.current = subTab

  // Clear stale cross-bucket governance & audit state immediately when conn/bucket changes
  useEffect(() => {
    auditSeqRef.current += 1
    govSeqRef.current += 1
    corsSeqRef.current += 1
    setAudit(null)
    setAuditError('')
    setGov(null)
    setGovError('')
    setGovLoading(false)
    setDrafts({})
    setCorsResult(null)
    setCorsLoading(false)
    setSevFilter('all')
    void runAudit()
  }, [runAudit])

  // Clear stale undelete candidates & restore indicators when conn/bucket/prefix changes
  const delScopeKey = `${props.conn}\0${props.bucket}\0${props.prefix}`
  const lastDelScopeRef = useRef(delScopeKey)
  useEffect(() => {
    if (lastDelScopeRef.current === delScopeKey) return
    lastDelScopeRef.current = delScopeKey
    delSeqRef.current += 1
    setDeleted([])
    setDelError('')
    setDelLoading(false)
    setDelSelected(new Set())
  }, [delScopeKey])

  useEffect(() => {
    const nextNonce = props.refreshNonce ?? 0
    if (nextNonce > 0 && nextNonce !== lastRefreshNonceRef.current) {
      lastRefreshNonceRef.current = nextNonce
      void runAudit()
      if (subTabRef.current === 'config') void loadGovernance()
      else if (subTabRef.current === 'undelete') void loadDeleted()
    }
  }, [props.refreshNonce, runAudit, loadGovernance, loadDeleted])

  useEffect(() => {
    if (subTab === 'config') void loadGovernance()
  }, [subTab, loadGovernance])

  useEffect(() => {
    if (subTab === 'undelete') void loadDeleted()
  }, [subTab, loadDeleted])

  useEffect(() => {
    if (!props.focusTool) return
    const { tool } = props.focusTool
    setLastTool(tool)
    setSubTab(tool)
    if (props.focusTool.tool === 'xray' && props.focusTool.xrayUrl) {
      const targetUrl = props.focusTool.xrayUrl
      const seq = ++xraySeqRef.current
      setXrayInput(targetUrl)
      setXrayResult(null)
      setXrayLoading(true)
      void apiJson<Record<string, any>>('/api/explain-url', {
        method: 'POST',
        body: JSON.stringify({ url: targetUrl }),
      })
        .then((res) => {
          if (xraySeqRef.current === seq) setXrayResult(res)
        })
        .catch((err) => {
          if (xraySeqRef.current === seq) {
            onNotifyRef.current(messageOf(err), 'err')
          }
        })
        .finally(() => {
          if (xraySeqRef.current === seq) setXrayLoading(false)
        })
    }
  }, [props.focusTool])

  const dropDraft = (section: Editable) => setDrafts(({ [section]: _, ...rest }) => rest)

  const policyText =
    drafts.policy?.value ?? (gov?.policy ? JSON.stringify(gov.policy, null, 2) : '')
  const corsText = drafts.cors?.value ?? JSON.stringify(gov?.corsRules ?? [], null, 2)
  const accessBlock = drafts.publicAccessBlock?.value ?? gov?.publicAccessBlock ?? NO_BLOCK
  const unreadable = (section: string) => Boolean(gov?.unreadableSections?.includes(section))
  const writable = (section: ConfigSection) => gov?.versions[section] !== undefined

  const save = async (section: Editable) => {
    const draft = drafts[section]
    if (savingKind || !draft) return
    let value: unknown = draft.value
    if (typeof value === 'string') {
      try {
        value = value.trim() ? JSON.parse(value) : section === 'cors' ? [] : null
      } catch (err) {
        props.onNotify(
          `${props.lang === 'zh' ? 'JSON 格式无效' : 'Invalid JSON'}: ${messageOf(err)}`,
          'err',
        )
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
    } finally {
      setSavingKind(null)
    }
  }

  const fixIt = async (bucket: string, fix: FixId, corsRule?: CorsRule) => {
    const done = await changes.run({
      conn: props.conn,
      bucket,
      intent: { type: 'fix', fix, corsRule },
    })
    if (done?.status === 'applied' && fix === 'add_cors_rule') setCorsResult(null)
  }

  const restore = async (keys: string[]) => {
    if (keys.length === 0 || restoring) return
    setRestoring(true)
    try {
      await changes.run({
        conn: props.conn,
        bucket: props.bucket,
        intent: { type: 'undelete', keys },
      })
    } finally {
      setRestoring(false)
    }
  }

  const handleCorsProbe = async () => {
    const seq = ++corsSeqRef.current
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
    } catch (err) {
      if (corsSeqRef.current === seq) {
        props.onNotify(messageOf(err), 'err')
      }
    } finally {
      if (corsSeqRef.current === seq) setCorsLoading(false)
    }
  }

  const handleXray = async () => {
    if (!xrayInput.trim() || xrayLoading) return
    const seq = ++xraySeqRef.current
    setXrayLoading(true)
    try {
      const res = await apiJson<Record<string, any>>('/api/explain-url', {
        method: 'POST',
        body: JSON.stringify({ url: xrayInput.trim() }),
      })
      if (xraySeqRef.current !== seq) return
      setXrayResult(res)
    } catch (err) {
      if (xraySeqRef.current === seq) {
        props.onNotify(messageOf(err), 'err')
      }
    } finally {
      if (xraySeqRef.current === seq) setXrayLoading(false)
    }
  }

  const allFindings = audit?.buckets.flatMap((b) => b.findings) || []
  const findings = allFindings.filter((f) => sevFilter === 'all' || f.severity === sevFilter)
  const totalIssues = audit ? audit.summary.critical + audit.summary.high + audit.summary.medium : 0

  const sevLabels: Record<'all' | 'critical' | 'high' | 'medium', string> = {
    all: t(props.lang, 'allSev'),
    critical: t(props.lang, 'criticalSev'),
    high: t(props.lang, 'highSev'),
    medium: t(props.lang, 'mediumSev'),
  }

  const isToolTab = subTab === 'undelete' || subTab === 'cors' || subTab === 'xray'

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* ONE Unified 52px Header with 3 spacious segmented workspaces */}
      <header
        data-tauri-drag-region="deep"
        className="flex h-[52px] shrink-0 items-center justify-between gap-1.5 border-b px-3 sm:gap-2.5 sm:px-5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
          {props.headerLeading}
          <div
            className="inline-flex items-center gap-0.5 rounded-xl p-1"
            style={{ backgroundColor: 'var(--bg-elevated)' }}
          >
            {[
              { id: 'audit' as const, label: t(props.lang, 'runAudit'), icon: ShieldAlert },
              {
                id: 'config' as const,
                label: t(props.lang, 'bucketConfig'),
                icon: SlidersHorizontal,
              },
              { id: 'tools' as const, label: t(props.lang, 'diagnostics'), icon: Wrench },
            ].map((item) => {
              const Icon = item.icon
              const active = item.id === 'tools' ? isToolTab : subTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  title={item.label}
                  onClick={() => guard(() => setSubTab(item.id === 'tools' ? lastTool : item.id))}
                  className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-all sm:px-3 ${
                    active ? 'shadow-xs' : 'opacity-70 hover:opacity-100'
                  }`}
                  style={{
                    backgroundColor: active ? 'var(--bg-panel)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  <Icon
                    className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-indigo-600 dark:text-indigo-400' : ''}`}
                  />
                  <span className={active ? 'inline' : 'hidden sm:inline'}>{item.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {subTab === 'audit' && audit && (
            <a
              href={`/api/audit/${encodeURIComponent(audit.reportId)}/report.html`}
              target="_blank"
              rel="noreferrer"
              title={t(props.lang, 'printPdf')}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border px-2 py-1.5 text-[12px] font-medium sm:px-3"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t(props.lang, 'printPdf')}</span>
            </a>
          )}
          {subTab === 'audit' && (
            <button
              type="button"
              onClick={() => void runAudit()}
              title={t(props.lang, 'rescan')}
              className="btn-primary flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium sm:px-3.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${auditLoading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{t(props.lang, 'rescan')}</span>
            </button>
          )}
          {props.headerTrailing}
        </div>
      </header>

      {/* Sub-tab body */}
      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
        {isToolTab && (
          <div className="mb-5 flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'undelete', label: t(props.lang, 'undelete'), icon: RotateCcw },
                { id: 'cors', label: t(props.lang, 'corsProbe'), icon: Globe },
                { id: 'xray', label: t(props.lang, 'urlXray'), icon: Link2 },
              ] as const
            ).map((tool) => {
              const Icon = tool.icon
              const active = subTab === tool.id
              return (
                <button
                  key={tool.id}
                  type="button"
                  onClick={() => {
                    setLastTool(tool.id)
                    setSubTab(tool.id)
                  }}
                  className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium transition ${
                    active
                      ? 'border-indigo-500/35 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                      : 'btn-ghost'
                  }`}
                  style={{
                    borderColor: active ? undefined : 'var(--border-subtle)',
                  }}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tool.label}
                </button>
              )
            })}
          </div>
        )}
        {subTab === 'audit' && auditLoading && !audit && (
          <div className="space-y-4">
            <div className="surface-card flex items-center gap-4 rounded-2xl p-5">
              <div className="h-[76px] w-[76px] animate-pulse rounded-full bg-current opacity-10" />
              <div className="space-y-2.5">
                <div className="h-4 w-48 animate-pulse rounded bg-current opacity-15" />
                <div className="h-3 w-64 animate-pulse rounded bg-current opacity-8" />
              </div>
            </div>
            {[0, 1, 2].map((k) => (
              <div key={k} className="surface-card h-24 animate-pulse rounded-2xl opacity-60" />
            ))}
          </div>
        )}
        {subTab === 'audit' && !auditLoading && !audit && auditError && (
          <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
            <XCircle className="h-6 w-6 text-rose-500" />
            <div className="text-[13.5px] font-semibold text-rose-700 dark:text-rose-300">
              {props.lang === 'zh' ? '安全审计扫描失败' : 'Governance audit failed'}
            </div>
            <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
              {auditError}
            </div>
            <button
              type="button"
              onClick={() => void runAudit()}
              className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-medium"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {props.lang === 'zh' ? '重试扫描' : 'Retry scan'}
            </button>
          </div>
        )}
        {subTab === 'audit' && audit && (
          <div className="space-y-4">
            {/* Health Score Banner with Circular SVG Ring */}
            <div className="surface-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
              <div className="flex items-center gap-4">
                <HealthScoreRing
                  score={audit.healthScore.score}
                  grade={audit.healthScore.grade}
                  lang={props.lang}
                />
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-[14.5px] font-semibold tracking-tight">
                    <span>
                      {t(props.lang, 'healthScore')}:{' '}
                      {audit.healthScore.score === null
                        ? props.lang === 'zh'
                          ? '体检不完整，不给分'
                          : 'No score, the audit is incomplete'
                        : `${audit.healthScore.score}/100`}
                    </span>
                    {audit.healthScore.score !== null &&
                      audit.healthScore.projectedScore !== null &&
                      audit.healthScore.projectedScore > audit.healthScore.score && (
                        <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono-num text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                          → {audit.healthScore.projectedScore}/100 {t(props.lang, 'afterFixes')}
                        </span>
                      )}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono-num text-[12px]">
                    <span className="font-medium text-rose-600 dark:text-rose-400">
                      {audit.summary.critical} {t(props.lang, 'criticalSev')}
                    </span>
                    <span className="font-medium text-amber-700 dark:text-amber-400">
                      {audit.summary.high} {t(props.lang, 'highSev')}
                    </span>
                    <span className="font-medium text-indigo-600 dark:text-indigo-400">
                      {audit.summary.medium} {t(props.lang, 'mediumSev')}
                    </span>
                  </div>
                </div>
              </div>

              <div
                className="inline-flex items-center gap-0.5 rounded-xl p-1 text-[11.5px]"
                style={{ backgroundColor: 'var(--bg-elevated)' }}
              >
                {(['all', 'critical', 'high', 'medium'] as const).map((sev) => (
                  <button
                    key={sev}
                    type="button"
                    onClick={() => setSevFilter(sev)}
                    className={`rounded-lg px-2.5 py-1 transition-all ${
                      sevFilter === sev ? 'font-semibold shadow-xs' : 'opacity-70 hover:opacity-100'
                    }`}
                    style={{
                      backgroundColor: sevFilter === sev ? 'var(--bg-panel)' : 'transparent',
                      color: sevFilter === sev ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    {sevLabels[sev]}
                  </button>
                ))}
              </div>
            </div>

            {!audit.complete && (
              <div
                data-testid="audit-incomplete"
                className="rounded-2xl border border-amber-500/30 bg-amber-500/8 px-4 py-3 text-xs text-amber-800 dark:text-amber-300"
              >
                <div className="font-semibold">
                  {props.lang === 'zh'
                    ? '下面的内容没能检查，不代表没有问题：'
                    : 'These could not be checked, which does not mean they are fine:'}
                </div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {audit.incompleteReasons.map((r) => (
                    <li key={r} className="break-words">
                      {r}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Findings List with 100% Localized Titles, Explanations & 1-Click Safe Fix */}
            {findings.length === 0 ? (
              totalIssues === 0 && audit.complete ? (
                <div className="surface-card flex flex-col items-center justify-center gap-2 rounded-2xl py-14 text-center">
                  <CheckCircle2 className="h-9 w-9 text-emerald-500" />
                  <div className="text-[13.5px] font-semibold">
                    {t(props.lang, 'zeroIssues')} ({props.bucket})
                  </div>
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    {t(props.lang, 'allPassed')}
                  </div>
                </div>
              ) : totalIssues === 0 ? (
                <div className="surface-card flex flex-col items-center justify-center gap-2 rounded-2xl border-amber-500/25 py-14 text-center">
                  <AlertTriangle className="h-8 w-8 text-amber-500" />
                  <div className="text-[13.5px] font-semibold text-amber-700 dark:text-amber-300">
                    {props.lang === 'zh'
                      ? `审计覆盖不完整 (${props.bucket})`
                      : `Incomplete audit coverage (${props.bucket})`}
                  </div>
                  <div className="max-w-md text-xs" style={{ color: 'var(--text-muted)' }}>
                    {props.lang === 'zh'
                      ? '部分内容没能读取，当前结果不代表全部检查都已通过。'
                      : 'Some of it could not be read, so this bucket cannot be called clean.'}
                  </div>
                </div>
              ) : (
                <div className="surface-card flex flex-col items-center justify-center gap-2.5 rounded-2xl py-12 text-center">
                  <div
                    className="text-[13px] font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {props.lang === 'zh'
                      ? `当前筛选（${sevLabels[sevFilter]}）下无风险项`
                      : `No findings match the "${sevLabels[sevFilter]}" filter`}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSevFilter('all')}
                    className="btn-ghost rounded-xl border px-3 py-1.5 text-xs font-medium"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {props.lang === 'zh' ? '查看全部问题' : 'Show all findings'}
                  </button>
                </div>
              )
            ) : (
              <div className="space-y-3">
                {findings.map((f, idx) => {
                  const loc = localizeFinding(props.lang, f)
                  return (
                    <div
                      key={`${f.bucket}-${f.code}-${idx}`}
                      className="surface-card relative flex flex-col gap-3.5 overflow-hidden rounded-2xl py-4 pl-5 pr-4 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
                    >
                      <span
                        className={`absolute inset-y-0 left-0 w-[3px] ${SEV_BAR[f.severity] || SEV_BAR.info}`}
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-md border px-1.5 py-0.5 font-mono-num text-[10px] font-semibold ${
                              SEV_CLS[f.severity] || SEV_CLS.info
                            }`}
                          >
                            {loc.sev}
                          </span>
                          <span
                            className="font-mono-num text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {loc.cat}
                          </span>
                          <span className="font-semibold text-[13px] tracking-tight">
                            {loc.title}
                          </span>
                        </div>
                        <p
                          className="text-[12.5px] leading-relaxed"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {loc.detail}
                        </p>
                        {loc.facts && (
                          <p
                            className="break-words font-mono-num text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {loc.facts}
                          </p>
                        )}
                        <div className="text-[11.5px] font-medium text-emerald-700 dark:text-emerald-400">
                          → {loc.remediation}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {props.onAskCopilot && (
                          <button
                            type="button"
                            onClick={() =>
                              props.onAskCopilot?.(
                                props.lang === 'zh'
                                  ? `针对存储桶 ${f.bucket} 的审计问题「${loc.title}」(${f.code})：${f.title} ${f.detail} 请给出零中断的最小权限整改方案和验证步骤。`
                                  : `For bucket ${f.bucket} audit finding "${loc.title}" (${f.code}): ${loc.detail} Provide a zero-downtime least-privilege remediation plan and verification steps.`,
                              )
                            }
                            className="btn-ghost flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[12px] font-medium"
                            style={{ borderColor: 'var(--border-subtle)' }}
                          >
                            <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
                            {t(props.lang, 'askAi')}
                          </button>
                        )}
                        {f.fix && (
                          <button
                            type="button"
                            onClick={() => void fixIt(f.bucket, f.fix!)}
                            className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium"
                          >
                            <Wrench className="h-3.5 w-3.5" />
                            {props.lang === 'zh' ? ZH_FIX[f.fix] : t(props.lang, 'previewSafeFix')}
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Time-Travel Undelete */}
        {subTab === 'undelete' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-[14px] font-semibold tracking-tight">
                  {t(props.lang, 'undeleteTitle')}
                </h3>
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  {t(props.lang, 'undeleteSubtitle')}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {delSelected.size > 0 && (
                  <button
                    type="button"
                    disabled={restoring}
                    onClick={() => void restore([...delSelected])}
                    className="btn-accent flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t(props.lang, 'restoreSelected')} ({delSelected.size})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void loadDeleted()}
                  className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-medium"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${delLoading ? 'animate-spin' : ''}`} />
                  {t(props.lang, 'rescan')}
                </button>
              </div>
            </div>

            {delTruncated && !delError && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/8 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300">
                {props.lang === 'zh'
                  ? '对象版本太多，只扫描了一部分。进入更具体的目录后再扫描，可以看到其余内容。'
                  : 'There are too many versions, so only part was scanned. Open a deeper folder to see the rest.'}
              </div>
            )}

            {delError ? (
              <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
                <XCircle className="h-6 w-6 text-rose-500" />
                <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
                  {props.lang === 'zh' ? '扫描已删除对象失败' : 'Failed to scan deleted objects'}
                </div>
                <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
                  {delError}
                </div>
                <button
                  type="button"
                  onClick={() => void loadDeleted()}
                  className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-medium"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {props.lang === 'zh' ? '重试扫描' : 'Retry scan'}
                </button>
              </div>
            ) : delLoading && deleted.length === 0 ? (
              <div className="surface-card space-y-2.5 rounded-2xl p-5">
                {[0, 1, 2].map((k) => (
                  <div key={k} className="h-9 animate-pulse rounded-xl bg-current opacity-8" />
                ))}
              </div>
            ) : deleted.length === 0 ? (
              <div
                className="surface-card rounded-2xl py-14 text-center text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                {t(props.lang, 'noDeleteMarkers')}
              </div>
            ) : (
              <div className="surface-card overflow-x-auto rounded-2xl">
                <table className="w-full min-w-[520px] text-left text-[12px]">
                  <thead>
                    <tr
                      className="border-b text-[11px] font-medium"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-muted)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <th className="w-9 px-3 py-2.5" />
                      <th className="px-3 py-2.5">{t(props.lang, 'colName')}</th>
                      <th className="px-3 py-2.5">{t(props.lang, 'colSize')}</th>
                      <th className="px-3 py-2.5">{t(props.lang, 'colModified')}</th>
                      <th className="px-3 py-2.5 text-right">{t(props.lang, 'undeleteAction')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {deleted.map((d) => {
                      const checked = delSelected.has(d.key)
                      const lost = !d.previousVersionId
                      return (
                        <tr
                          key={d.key}
                          className="border-b last:border-b-0 transition hover:bg-black/[0.025] dark:hover:bg-white/[0.025]"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          <td className="px-3 py-2.5">
                            <input
                              type="checkbox"
                              aria-label={d.key}
                              checked={checked}
                              disabled={lost}
                              onChange={() => {
                                const next = new Set(delSelected)
                                if (checked) next.delete(d.key)
                                else next.add(d.key)
                                setDelSelected(next)
                              }}
                              className="accent-indigo-500"
                            />
                          </td>
                          <td className="break-all px-3 py-2.5 font-mono-num font-medium">
                            {d.key}
                          </td>
                          <td
                            className="px-3 py-2.5 font-mono-num"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {d.previousSize === undefined ? '—' : formatBytes(d.previousSize)}
                          </td>
                          <td
                            className="px-3 py-2.5 font-mono-num"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {d.deletedAt.slice(0, 19)}
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            {lost ? (
                              <span style={{ color: 'var(--text-muted)' }}>
                                {props.lang === 'zh' ? '旧版本已不在' : 'No version left'}
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={restoring}
                                onClick={() => void restore([d.key])}
                                className="rounded-lg bg-emerald-500/12 px-2.5 py-1 text-[11.5px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-400"
                              >
                                {t(props.lang, 'restoreNow')}
                              </button>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* CORS Live Preflight Probe */}
        {subTab === 'cors' && (
          <div className="max-w-3xl space-y-4">
            <div className="surface-card rounded-2xl p-5 space-y-3.5">
              <h3 className="text-[14px] font-semibold tracking-tight">
                {t(props.lang, 'corsTitle')}
              </h3>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <input
                  value={corsOrigin}
                  onChange={(e) => setCorsOrigin(e.target.value)}
                  placeholder="https://your-frontend.com"
                  className="sm:col-span-2 rounded-xl border px-3 py-2 text-[12.5px] outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
                <select
                  value={corsMethod}
                  onChange={(e) => setCorsMethod(e.target.value)}
                  className="rounded-xl border px-3 py-2 text-[12.5px] outline-none focus:border-indigo-500"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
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
                className="w-full rounded-xl border px-3 py-2 text-[12.5px] outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <button
                type="button"
                onClick={() => void handleCorsProbe()}
                disabled={corsLoading}
                className="btn-primary rounded-xl px-4 py-2 text-[12px] font-medium"
              >
                {corsLoading ? t(props.lang, 'probing') : t(props.lang, 'runCorsTest')}
              </button>
            </div>

            {corsResult && (
              <div className="surface-card rounded-2xl p-5 space-y-3">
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
                  {!corsResult.allowed && (
                    <button
                      type="button"
                      onClick={() =>
                        void fixIt(props.bucket, 'add_cors_rule', corsResult.suggestedRule)
                      }
                      className="btn-accent flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium"
                    >
                      <Wrench className="h-3.5 w-3.5" />
                      {t(props.lang, 'applyCorsFix')}
                    </button>
                  )}
                </div>
                <div
                  className="text-[12.5px] leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {corsResult.diagnosis}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Presigned URL 403 X-Ray */}
        {subTab === 'xray' && (
          <div className="max-w-3xl space-y-4">
            <div className="surface-card rounded-2xl p-5 space-y-3.5">
              <h3 className="text-[14px] font-semibold tracking-tight">
                {t(props.lang, 'xrayTitle')}
              </h3>
              <textarea
                rows={3}
                value={xrayInput}
                onChange={(e) => setXrayInput(e.target.value)}
                placeholder={
                  props.lang === 'zh'
                    ? '粘贴任意 AWS S3 / R2 / OSS / MinIO 预签名 URL...'
                    : 'Paste any AWS S3 / R2 / OSS / MinIO Presigned URL (X-Amz-Algorithm=AWS4-HMAC-SHA256...)'
                }
                className="w-full rounded-xl border p-3 font-mono-num text-[12px] outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
              />
              <button
                type="button"
                disabled={xrayLoading}
                onClick={() => void handleXray()}
                className="btn-primary rounded-xl px-4 py-2 text-[12px] font-medium"
              >
                {xrayLoading ? t(props.lang, 'probing') : t(props.lang, 'decodeDiagnose')}
              </button>
            </div>
            {xrayResult && (
              <div className="surface-card space-y-4 rounded-2xl p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[13.5px] font-semibold">
                    {xrayResult.status === 'expired' || xrayResult.valid === false ? (
                      <XCircle className="h-4.5 w-4.5 text-rose-500" />
                    ) : xrayResult.status === 'not-yet-valid' ? (
                      <AlertTriangle className="h-4.5 w-4.5 text-amber-500" />
                    ) : (
                      <CheckCircle2 className="h-4.5 w-4.5 text-emerald-500" />
                    )}
                    <span>
                      {xrayResult.status === 'expired'
                        ? props.lang === 'zh'
                          ? '链接已过期'
                          : 'Presigned URL expired'
                        : xrayResult.status === 'not-yet-valid'
                          ? props.lang === 'zh'
                            ? '签名尚未生效'
                            : 'Presigned URL not yet valid'
                          : xrayResult.valid === false
                            ? props.lang === 'zh'
                              ? '签名格式异常'
                              : 'Invalid presigned URL'
                            : props.lang === 'zh'
                              ? '预签名结构正常'
                              : 'Valid presigned URL'}
                    </span>
                  </div>
                  {xrayResult.scheme && (
                    <span
                      className="rounded-md px-2 py-0.5 font-mono-num text-[11px]"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {String(xrayResult.scheme)}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3 text-[12px] sm:grid-cols-3">
                  {[
                    [
                      props.lang === 'zh' ? '主机 / 桶' : 'Host / Bucket',
                      xrayResult.bucket || xrayResult.host,
                    ],
                    [props.lang === 'zh' ? '对象键' : 'Object Key', xrayResult.key],
                    [props.lang === 'zh' ? '区域' : 'Region', xrayResult.region],
                    [props.lang === 'zh' ? '过期时间' : 'Expires At', xrayResult.expiresAt],
                    [
                      props.lang === 'zh' ? '剩余时长' : 'Remaining',
                      xrayResult.humanTimeDelta ||
                        (xrayResult.expiresInSeconds != null
                          ? `${xrayResult.expiresInSeconds}s`
                          : ''),
                    ],
                    [
                      props.lang === 'zh' ? '签名头' : 'Signed Headers',
                      Array.isArray(xrayResult.signedHeaders)
                        ? xrayResult.signedHeaders.join(', ')
                        : xrayResult.signedHeaders,
                    ],
                  ]
                    .filter(([, val]) => val !== undefined && val !== null && val !== '')
                    .map(([label, val]) => (
                      <div
                        key={String(label)}
                        className="rounded-xl border px-3 py-2"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {label}
                        </div>
                        <div
                          className="mt-0.5 truncate font-mono-num text-[11.5px] font-medium"
                          title={String(val)}
                        >
                          {String(val)}
                        </div>
                      </div>
                    ))}
                </div>
                {Array.isArray(xrayResult.issues) && xrayResult.issues.length > 0 && (
                  <div className="space-y-2">
                    {xrayResult.issues.map(
                      (
                        issue: {
                          severity?: string
                          code?: string
                          message?: string
                          fix?: string
                        },
                        i: number,
                      ) => {
                        const tone =
                          issue.severity === 'critical'
                            ? 'border-rose-500/25 bg-rose-500/8 text-rose-700 dark:text-rose-300'
                            : issue.severity === 'warning'
                              ? 'border-amber-500/25 bg-amber-500/8 text-amber-700 dark:text-amber-300'
                              : 'border-indigo-500/20 bg-indigo-500/6 text-indigo-700 dark:text-indigo-300'
                        return (
                          <div
                            key={issue.code || i}
                            className={`space-y-1 rounded-xl border px-3.5 py-2.5 text-[12px] ${tone}`}
                          >
                            <div className="font-medium">
                              {issue.code ? `[${issue.code}] ` : ''}
                              {issue.message}
                            </div>
                            {issue.fix && (
                              <div className="text-[11.5px] opacity-90">
                                {props.lang === 'zh' ? '修复建议：' : 'Fix: '}
                                {issue.fix}
                              </div>
                            )}
                          </div>
                        )
                      },
                    )}
                  </div>
                )}
                <details className="text-[11.5px]">
                  <summary
                    className="cursor-pointer select-none font-medium"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {props.lang === 'zh' ? '查看原始解析 JSON' : 'Show raw decoded JSON'}
                  </summary>
                  <pre
                    className="mt-2 overflow-auto whitespace-pre-wrap break-words rounded-xl border p-3 font-mono-num text-[11px] leading-relaxed"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    {JSON.stringify(xrayResult, null, 2)}
                  </pre>
                </details>
              </div>
            )}
          </div>
        )}

        {/* Live Bucket Config Editor */}
        {subTab === 'config' && (
          <div className="max-w-4xl space-y-4">
            {govLoading && !gov ? (
              <div
                className="flex h-36 items-center justify-center gap-2.5 text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                <RefreshCw className="h-4 w-4 animate-spin text-indigo-500" />
                {t(props.lang, 'loadingConfig')}
              </div>
            ) : !gov && govError ? (
              <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-500/25 px-6 py-12 text-center">
                <XCircle className="h-6 w-6 text-rose-500" />
                <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
                  {props.lang === 'zh' ? '加载存储桶配置失败' : 'Failed to load bucket config'}
                </div>
                <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
                  {govError}
                </div>
                <button
                  type="button"
                  onClick={() => void loadGovernance()}
                  className="btn-ghost flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-medium"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {props.lang === 'zh' ? '重试加载' : 'Retry'}
                </button>
              </div>
            ) : gov ? (
              <>
                <div
                  className="surface-card grid grid-cols-2 divide-y overflow-hidden rounded-2xl lg:grid-cols-4 lg:divide-x lg:divide-y-0"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  {[
                    [
                      props.lang === 'zh' ? '版本控制' : 'Versioning',
                      unreadable('versioning')
                        ? props.lang === 'zh'
                          ? '无法读取'
                          : 'Unreadable'
                        : String(gov.versioning || (props.lang === 'zh' ? '未开启' : 'Disabled')),
                    ],
                    [
                      props.lang === 'zh' ? '默认加密' : 'Encryption',
                      unreadable('encryption')
                        ? props.lang === 'zh'
                          ? '无法读取'
                          : 'Unreadable'
                        : String(gov.encryption || (props.lang === 'zh' ? '无' : 'None')),
                    ],
                    [
                      props.lang === 'zh' ? 'ACL / 所有权' : 'ACL / Ownership',
                      gov.ownership ||
                        gov.acl ||
                        (unreadable('acl') || unreadable('ownership')
                          ? props.lang === 'zh'
                            ? '无法读取'
                            : 'Unreadable'
                          : '—'),
                    ],
                    [
                      props.lang === 'zh' ? '生命周期规则' : 'Lifecycle Rules',
                      unreadable('lifecycle')
                        ? props.lang === 'zh'
                          ? '无法读取'
                          : 'Unreadable'
                        : `${gov.lifecycleRules.length}`,
                    ],
                  ].map(([k, v]) => (
                    <div
                      key={k}
                      className="min-w-0 px-4 py-3.5"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <div
                        className="truncate text-[11px] font-medium"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {k}
                      </div>
                      <div
                        title={v}
                        className="mt-1.5 truncate font-mono-num text-[13px] font-semibold"
                      >
                        {v}
                      </div>
                    </div>
                  ))}
                </div>

                {(writable('publicAccessBlock') ||
                  unreadable('publicAccessBlock') ||
                  gov.publicAccessBlock) && (
                  <div className="surface-card space-y-3.5 rounded-2xl p-5">
                    <div className="flex items-center justify-between">
                      <h3 className="text-[13.5px] font-semibold tracking-tight">
                        {t(props.lang, 'blockPublicAccess')}
                      </h3>
                      <SectionActions
                        lang={props.lang}
                        label={t(props.lang, 'saveBpa')}
                        unreadable={unreadable('publicAccessBlock')}
                        writable={writable('publicAccessBlock')}
                        dirty={Boolean(drafts.publicAccessBlock)}
                        busy={Boolean(savingKind)}
                        saving={savingKind === 'publicAccessBlock'}
                        onRevert={() => dropDraft('publicAccessBlock')}
                        onSave={() => void save('publicAccessBlock')}
                      />
                    </div>
                    <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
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
                          className="flex cursor-pointer items-start gap-2.5 rounded-xl border px-3.5 py-2.5 transition hover:border-indigo-500/40"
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
                            className="mt-0.5 accent-indigo-500"
                          />
                          <div className="min-w-0">
                            <div className="font-medium">{props.lang === 'zh' ? zh : en}</div>
                            <div
                              className="font-mono-num text-[10.5px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {flag}
                            </div>
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                <div className="surface-card space-y-3 rounded-2xl p-5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[13.5px] font-semibold tracking-tight">
                      {t(props.lang, 'bucketPolicyJson')}
                    </h3>
                    <SectionActions
                      lang={props.lang}
                      label={t(props.lang, 'savePolicy')}
                      unreadable={unreadable('policy')}
                      writable={writable('policy')}
                      dirty={Boolean(drafts.policy)}
                      busy={Boolean(savingKind)}
                      saving={savingKind === 'policy'}
                      onRevert={() => dropDraft('policy')}
                      onSave={() => void save('policy')}
                    />
                  </div>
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
                    className="w-full rounded-xl border p-3 font-mono-num text-[11.5px] outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                </div>

                <div className="surface-card space-y-3 rounded-2xl p-5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[13.5px] font-semibold tracking-tight">
                      {t(props.lang, 'corsRulesJson')}
                    </h3>
                    <SectionActions
                      lang={props.lang}
                      label={t(props.lang, 'saveCors')}
                      unreadable={unreadable('cors')}
                      writable={writable('cors')}
                      dirty={Boolean(drafts.cors)}
                      busy={Boolean(savingKind)}
                      saving={savingKind === 'cors'}
                      onRevert={() => dropDraft('cors')}
                      onSave={() => void save('cors')}
                    />
                  </div>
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
                    className="w-full rounded-xl border p-3 font-mono-num text-[11.5px] outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                </div>
              </>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}
