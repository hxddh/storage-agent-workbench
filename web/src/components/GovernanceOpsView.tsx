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
import { apiJson, qs } from '../api'
import { formatBytes, type Lang, t } from '../i18n'
import type {
  CorsProbeResult,
  DeletedObjectCandidate,
  DriverAuditReport,
  OpsSnapshot,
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

const ZH_FINDINGS: Record<
  string,
  { title: string; detail: string; remediation: string; fixLabel?: string }
> = {
  BPA_INCOMPLETE: {
    title: '公共访问阻止 (Block Public Access) 未全部开启',
    detail: '当前存储桶存在未启用的公共访问阻止开关，可能因误配策略或 ACL 导致数据外泄。',
    remediation: '立即开启全部 4 项 Block Public Access 保护。',
    fixLabel: '开启全部 4 项 BPA 保护',
  },
  PUBLIC_BUCKET_ACL: {
    title: '存储桶 ACL 暴露公共读/写权限',
    detail: '当前桶 ACL 允许匿名公网访问，存在高危数据泄露或篡改风险。',
    remediation: '将存储桶 ACL 收敛为私有 (private)，通过预签名 URL 或 CDN 鉴权分发。',
  },
  OSS_NO_REFERER: {
    title: '公开读 OSS 桶未配置防盗链 (Referer 白名单)',
    detail: '公开读权限的 OSS 桶未开启 Referer 防盗链，可能产生恶意盗刷与高额下行流量费。',
    remediation: '配置合法业务域名的 Referer 白名单并关闭空 Referer 访问。',
  },
  PUBLIC_BUCKET_POLICY: {
    title: '存储桶策略包含无条件公共放行 (Principal: "*")',
    detail: '策略中存在对任意匿名主体放行读取权限的规则，且未限制来源组织或 VPC 条件。',
    remediation: '移除通配 Principal "*" 放行规则，或补充 aws:PrincipalOrgID / SourceVpc 限制。',
    fixLabel: '移除公开通配策略',
  },
  NO_DEFAULT_ENCRYPTION: {
    title: '未开启默认服务端加密 (SSE)',
    detail: '新写入对象未启用默认加密保护，不符合生产合规基线。',
    remediation: '开启默认 AES256 (SSE-S3) 或 KMS 托管加密。',
    fixLabel: '开启 AES256 默认加密',
  },
  CORS_WILDCARD_WRITE: {
    title: 'CORS 规则对任意来源 (*) 放行写操作',
    detail: '跨域配置同时允许 AllowedOrigins "*" 与 PUT/POST/DELETE，存在跨站风险。',
    remediation: '将 AllowedOrigins 收敛为明确受信任的前端域名。',
  },
  LIFECYCLE_128KIB_TRAP: {
    title: '生命周期降冷规则缺少 128 KiB 小文件体积过滤',
    detail:
      '小于 128 KiB (AWS) / 64 KiB (OSS/COS) 的对象转入低频存储仍按最小计费容量计费，反而更贵。',
    remediation: '为转储规则补充 ObjectSizeGreaterThan = 131072 字节过滤器以保护小文件。',
    fixLabel: '补充 128 KiB 小文件过滤',
  },
  INCOMPLETE_MULTIPARTS: {
    title: '存在滞留的未完成分片上传 (Incomplete MPU)',
    detail: '中断的分片上传在普通对象列表中不可见，但仍按标准存储全额持续计费。',
    remediation: '立即清理过期分片并添加 7 天自动终止未完成分片的生命周期规则。',
    fixLabel: '配置 7 天自动清理分片',
  },
  NO_ABORT_MPU_RULE: {
    title: '未配置未完成分片自动清理生命周期规则',
    detail: '大文件上传中断后产生的碎片将永久占用容量并持续扣费。',
    remediation: '添加 7 天自动清理 AbortIncompleteMultipartUpload 规则。',
    fixLabel: '添加 7 天分片清理规则',
  },
  VERSIONING_NO_EXPIRE: {
    title: '已开启版本控制但缺少历史旧版本过期清理策略',
    detail: '每次覆盖写入都会保留历史版本，若无过期规则将持续按全额存储计费。',
    remediation: '添加非当前版本过期规则（例如保留 90 天后自动清理）。',
    fixLabel: '配置 90 天旧版本清理',
  },
}

function localizeFinding(
  lang: Lang,
  f: {
    code: string
    severity: string
    category: string
    title: string
    detail: string
    remediation: string
    fixLabel?: string
  },
) {
  if (lang !== 'zh') {
    return {
      sev: f.severity.toUpperCase(),
      cat: f.category,
      title: f.title,
      detail: f.detail,
      remediation: f.remediation,
      fixLabel: f.fixLabel,
    }
  }
  const hit = ZH_FINDINGS[f.code]
  const sevMap: Record<string, string> = {
    critical: '严重',
    high: '高危',
    medium: '中危',
    info: '提示',
  }
  const catMap: Record<string, string> = {
    security: '安全',
    cost: '成本',
    reliability: '可靠性',
    governance: '治理',
    lakehouse: '数据湖',
  }
  if (f.code === 'AUDIT_COVERAGE_INCOMPLETE') {
    const sectionsMatch = /\(([^)]+)\)/.exec(f.title)
    const sectionHint = sectionsMatch ? `（${sectionsMatch[1]}）` : ''
    return {
      sev: sevMap[f.severity] || f.severity,
      cat: catMap[f.category] || f.category,
      title: `治理审计覆盖不完整${sectionHint}`,
      detail: `${f.detail}（已跳过无读权限分区的检测与写操作安全修复，避免盲目覆盖现有配置。）`,
      remediation: '请为当前凭证补充只读治理权限后重新运行安全审计，以获取完整健康分。',
      fixLabel: undefined,
    }
  }
  return {
    sev: sevMap[f.severity] || f.severity,
    cat: catMap[f.category] || f.category,
    title: hit?.title || f.title,
    detail: hit?.detail || f.detail,
    remediation: hit?.remediation || f.remediation,
    fixLabel: hit?.fixLabel || f.fixLabel,
  }
}

function HealthScoreRing(props: {
  score: number
  grade: string
  incomplete?: boolean
  lang?: Lang
}) {
  const clamped = Math.max(0, Math.min(100, props.score))
  const r = 32
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - clamped / 100)
  const tone = props.incomplete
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
          {props.incomplete ? '?' : props.grade}
        </span>
        <span className="mt-0.5 text-[10px] font-semibold" style={{ color: 'var(--text-muted)' }}>
          {props.incomplete ? (props.lang === 'zh' ? '不完整' : 'Partial') : `${clamped}/100`}
        </span>
      </div>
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
  onOpenFixModal: (snap: OpsSnapshot, onApplied: () => void) => void
  onAskCopilot?: (prompt: string) => void
  onNotify: (msg: string, tone?: 'ok' | 'err') => void
}) {
  const [subTab, setSubTab] = useState<'audit' | 'config' | 'undelete' | 'cors' | 'xray'>('audit')
  const [lastTool, setLastTool] = useState<'undelete' | 'cors' | 'xray'>('undelete')

  // Audit state
  const [audit, setAudit] = useState<DriverAuditReport | null>(null)
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditError, setAuditError] = useState('')
  const [sevFilter, setSevFilter] = useState<'all' | 'critical' | 'high' | 'medium'>('all')

  // Bucket Config Editor state
  const [gov, setGov] = useState<Record<string, any> | null>(null)
  const [govLoading, setGovLoading] = useState(false)
  const [govError, setGovError] = useState('')
  const [policyDraft, setPolicyDraft] = useState('')
  const [corsDraft, setCorsDraft] = useState('[]')
  const [savingKind, setSavingKind] = useState<string | null>(null)

  // Undelete state
  const [deleted, setDeleted] = useState<DeletedObjectCandidate[]>([])
  const [delLoading, setDelLoading] = useState(false)
  const [delError, setDelError] = useState('')
  const [delSelected, setDelSelected] = useState<Set<string>>(new Set())
  const [restoringIds, setRestoringIds] = useState<Set<string>>(new Set())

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
      const data = await apiJson<DriverAuditReport>('/api/audit', {
        method: 'POST',
        body: JSON.stringify({ conn: props.conn, bucket: props.bucket }),
      })
      if (auditSeqRef.current !== seq) return
      setAudit(data)
    } catch (err) {
      if (auditSeqRef.current !== seq) return
      const msg = err instanceof Error ? err.message : String(err)
      setAuditError(msg)
      onNotifyRef.current(msg, 'err')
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
      const data = await apiJson<Record<string, any>>(
        `/api/governance${qs({ conn: props.conn, bucket: props.bucket })}`,
      )
      if (govSeqRef.current !== seq) return
      setGov(data)
      setPolicyDraft(data.policy ? JSON.stringify(data.policy, null, 2) : '')
      setCorsDraft(JSON.stringify(data.corsRules || [], null, 2))
    } catch (err) {
      if (govSeqRef.current !== seq) return
      const msg = err instanceof Error ? err.message : String(err)
      setGovError(msg)
      onNotifyRef.current(msg, 'err')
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
      const res = await apiJson<{ deleted: DeletedObjectCandidate[] }>(
        `/api/ops/deleted${qs({ conn: props.conn, bucket: props.bucket, prefix: props.prefix })}`,
      )
      if (delSeqRef.current !== seq) return
      setDeleted(res.deleted || [])
      setDelSelected(new Set())
    } catch (err) {
      if (delSeqRef.current !== seq) return
      const msg = err instanceof Error ? err.message : String(err)
      setDelError(msg)
      onNotifyRef.current(msg, 'err')
    } finally {
      if (delSeqRef.current === seq) setDelLoading(false)
    }
  }, [props.conn, props.bucket, props.prefix])

  const lastRefreshNonceRef = useRef(props.refreshNonce ?? 0)
  const subTabRef = useRef(subTab)
  subTabRef.current = subTab

  const activeScopeRef = useRef({ conn: props.conn, bucket: props.bucket, prefix: props.prefix })
  activeScopeRef.current = { conn: props.conn, bucket: props.bucket, prefix: props.prefix }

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
    setPolicyDraft('')
    setCorsDraft('[]')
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
    setRestoringIds(new Set())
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
    setLastTool(props.focusTool.tool)
    setSubTab(props.focusTool.tool)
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
            onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
          }
        })
        .finally(() => {
          if (xraySeqRef.current === seq) setXrayLoading(false)
        })
    }
  }, [props.focusTool])

  const saveGov = async (kind: string, payload: Record<string, unknown>) => {
    if (savingKind) return
    const targetConn = props.conn
    const targetBucket = props.bucket
    setSavingKind(kind)
    try {
      const res = await apiJson<{ governance: Record<string, any> }>('/api/governance/save', {
        method: 'POST',
        body: JSON.stringify({ conn: targetConn, bucket: targetBucket, kind, ...payload }),
      })
      onNotifyRef.current(
        props.lang === 'zh'
          ? `已保存 ${targetBucket} 的 ${kind} 配置`
          : `Saved ${kind} on ${targetBucket}`,
      )
      if (
        activeScopeRef.current.conn === targetConn &&
        activeScopeRef.current.bucket === targetBucket
      ) {
        setGov(res.governance)
        setPolicyDraft(res.governance.policy ? JSON.stringify(res.governance.policy, null, 2) : '')
        setCorsDraft(JSON.stringify(res.governance.corsRules || [], null, 2))
        void runAudit()
      }
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      setSavingKind(null)
    }
  }

  const handlePreviewFix = async (bucket: string, actionId: string, corsRule?: unknown) => {
    const targetConn = props.conn
    try {
      const snap = await apiJson<OpsSnapshot>('/api/ops/fix/preview', {
        method: 'POST',
        body: JSON.stringify({ conn: targetConn, bucket, actionId, corsRule }),
      })
      if (activeScopeRef.current.conn !== targetConn || activeScopeRef.current.bucket !== bucket) {
        return
      }
      props.onOpenFixModal(snap, () => {
        if (
          activeScopeRef.current.conn !== targetConn ||
          activeScopeRef.current.bucket !== bucket
        ) {
          return
        }
        void runAudit()
        if (subTabRef.current === 'config') void loadGovernance()
        if (actionId === 'apply_cors_rule') setCorsResult(null)
      })
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    }
  }

  const handleRestoreSelected = async () => {
    const items = deleted
      .filter((d) => delSelected.has(d.deleteMarkerVersionId))
      .map((d) => ({ key: d.key, deleteMarkerVersionId: d.deleteMarkerVersionId }))
    if (items.length === 0 || restoringIds.size > 0) return
    const targetScope = { ...activeScopeRef.current }
    const batchIds = new Set(items.map((it) => it.deleteMarkerVersionId))
    setRestoringIds(batchIds)
    try {
      const res = await apiJson<{
        restored: number
        errors?: Array<{ key: string; message: string }>
      }>('/api/ops/undelete', {
        method: 'POST',
        body: JSON.stringify({ conn: targetScope.conn, bucket: targetScope.bucket, items }),
      })
      if (res.errors && res.errors.length > 0) {
        onNotifyRef.current(
          props.lang === 'zh'
            ? `已恢复 ${res.restored} 个，${res.errors.length} 个失败：${res.errors[0]?.message || ''}`
            : `Restored ${res.restored}, ${res.errors.length} failed: ${res.errors[0]?.message || ''}`,
          res.restored > 0 ? 'ok' : 'err',
        )
      } else {
        onNotifyRef.current(
          props.lang === 'zh'
            ? `已恢复 ${res.restored} 个误删对象`
            : `Restored ${res.restored} deleted object(s)`,
        )
      }
      if (
        activeScopeRef.current.conn === targetScope.conn &&
        activeScopeRef.current.bucket === targetScope.bucket &&
        activeScopeRef.current.prefix === targetScope.prefix
      ) {
        void loadDeleted()
      }
    } catch (err) {
      onNotifyRef.current(err instanceof Error ? err.message : String(err), 'err')
    } finally {
      if (
        activeScopeRef.current.conn === targetScope.conn &&
        activeScopeRef.current.bucket === targetScope.bucket &&
        activeScopeRef.current.prefix === targetScope.prefix
      ) {
        setRestoringIds(new Set())
      }
    }
  }

  const handleCorsProbe = async () => {
    const seq = ++corsSeqRef.current
    setCorsLoading(true)
    try {
      const res = await apiJson<CorsProbeResult>('/api/ops/cors-probe', {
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
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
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
        props.onNotify(err instanceof Error ? err.message : String(err), 'err')
      }
    } finally {
      if (xraySeqRef.current === seq) setXrayLoading(false)
    }
  }

  const allFindings = audit?.actionableFindings || audit?.buckets.flatMap((b) => b.findings) || []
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
                  onClick={() => setSubTab(item.id === 'tools' ? lastTool : item.id)}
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
              href="/api/audit/report.html"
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
                  incomplete={Boolean(audit.incompleteAudit || audit.healthScore.incomplete)}
                  lang={props.lang}
                />
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-[14.5px] font-semibold tracking-tight">
                    <span>
                      {t(props.lang, 'healthScore')}:{' '}
                      {audit.incompleteAudit || audit.healthScore.incomplete
                        ? props.lang === 'zh'
                          ? `不完整 (≤${audit.healthScore.score}/100)`
                          : `Incomplete (≤${audit.healthScore.score}/100)`
                        : `${audit.healthScore.score}/100`}
                    </span>
                    {(audit.incompleteAudit || audit.healthScore.incomplete) && (
                      <span className="rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        {props.lang === 'zh'
                          ? '部分配置无读取权限'
                          : 'Some sections unreadable (403)'}
                      </span>
                    )}
                    {!audit.incompleteAudit &&
                      !audit.healthScore.incomplete &&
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
                    {audit.summary.estimatedMonthlyWasteUsd > 0 && (
                      <span className="font-medium text-emerald-600 dark:text-emerald-400">
                        {t(props.lang, 'estWaste')}: ${audit.summary.estimatedMonthlyWasteUsd}/mo
                      </span>
                    )}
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

            {/* Findings List with 100% Localized Titles, Explanations & 1-Click Safe Fix */}
            {findings.length === 0 ? (
              totalIssues === 0 && !audit.incompleteAudit && !audit.healthScore.incomplete ? (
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
                      ? '部分存储桶治理配置因 403 权限不足未能读取，当前结果不代表全部安全检查均已通过。'
                      : 'One or more governance sections were unreadable (403 AccessDenied), so this bucket cannot be marked fully passing.'}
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
                                  ? `针对存储桶 ${f.bucket} 的审计问题「${loc.title}」(${f.code})：${loc.detail} 请给出零中断的最小权限整改方案和验证步骤。`
                                  : `For bucket ${f.bucket} audit finding "${loc.title}" (${f.code}): ${loc.detail} Provide a zero-downtime least-privilege remediation plan and verification steps.`,
                              )
                            }
                            className="btn-ghost flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[12px] font-medium"
                            style={{ borderColor: 'var(--border-subtle)' }}
                          >
                            <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
                            {props.lang === 'zh' ? '问 AI' : 'Ask AI'}
                          </button>
                        )}
                        {f.fixActionId && (
                          <button
                            type="button"
                            onClick={() => void handlePreviewFix(f.bucket, f.fixActionId!)}
                            className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium"
                          >
                            <Wrench className="h-3.5 w-3.5" />
                            {loc.fixLabel || t(props.lang, 'previewSafeFix')}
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
                    disabled={restoringIds.size > 0}
                    onClick={() => void handleRestoreSelected()}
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
                      const checked = delSelected.has(d.deleteMarkerVersionId)
                      const isRestoring = restoringIds.has(d.deleteMarkerVersionId)
                      return (
                        <tr
                          key={d.deleteMarkerVersionId}
                          className="border-b last:border-b-0 transition hover:bg-black/[0.025] dark:hover:bg-white/[0.025]"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          <td className="px-3 py-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                const next = new Set(delSelected)
                                if (checked) next.delete(d.deleteMarkerVersionId)
                                else next.add(d.deleteMarkerVersionId)
                                setDelSelected(next)
                              }}
                              className="accent-indigo-500"
                            />
                          </td>
                          <td className="px-3 py-2.5 font-mono-num font-medium">{d.key}</td>
                          <td
                            className="px-3 py-2.5 font-mono-num"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {formatBytes(d.previousSize)}
                          </td>
                          <td
                            className="px-3 py-2.5 font-mono-num"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {d.deletedAt.slice(0, 19)}
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            <button
                              type="button"
                              disabled={isRestoring}
                              onClick={async () => {
                                if (restoringIds.has(d.deleteMarkerVersionId)) return
                                const targetScope = { ...activeScopeRef.current }
                                setRestoringIds((prev) =>
                                  new Set(prev).add(d.deleteMarkerVersionId),
                                )
                                try {
                                  const res = await apiJson<{
                                    restored: number
                                    errors?: Array<{ key: string; message: string }>
                                  }>('/api/ops/undelete', {
                                    method: 'POST',
                                    body: JSON.stringify({
                                      conn: targetScope.conn,
                                      bucket: targetScope.bucket,
                                      items: [
                                        {
                                          key: d.key,
                                          deleteMarkerVersionId: d.deleteMarkerVersionId,
                                        },
                                      ],
                                    }),
                                  })
                                  if (res.errors && res.errors.length > 0) {
                                    onNotifyRef.current(
                                      res.errors[0]?.message || 'Restore failed',
                                      'err',
                                    )
                                  } else {
                                    onNotifyRef.current(
                                      props.lang === 'zh' ? `已恢复 ${d.key}` : `Restored ${d.key}`,
                                    )
                                  }
                                  if (
                                    activeScopeRef.current.conn === targetScope.conn &&
                                    activeScopeRef.current.bucket === targetScope.bucket &&
                                    activeScopeRef.current.prefix === targetScope.prefix
                                  ) {
                                    void loadDeleted()
                                  }
                                } catch (err) {
                                  onNotifyRef.current(
                                    err instanceof Error ? err.message : String(err),
                                    'err',
                                  )
                                } finally {
                                  if (
                                    activeScopeRef.current.conn === targetScope.conn &&
                                    activeScopeRef.current.bucket === targetScope.bucket &&
                                    activeScopeRef.current.prefix === targetScope.prefix
                                  ) {
                                    setRestoringIds((prev) => {
                                      const next = new Set(prev)
                                      next.delete(d.deleteMarkerVersionId)
                                      return next
                                    })
                                  }
                                }
                              }}
                              className="rounded-lg bg-emerald-500/12 px-2.5 py-1 text-[11.5px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-400"
                            >
                              {isRestoring ? t(props.lang, 'saving') : t(props.lang, 'restoreNow')}
                            </button>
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
                        void handlePreviewFix(
                          props.bucket,
                          'apply_cors_rule',
                          corsResult.suggestedRule,
                        )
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
                      String(gov.versioning || (props.lang === 'zh' ? '未开启' : 'Disabled')),
                    ],
                    [
                      props.lang === 'zh' ? '默认加密' : 'Encryption',
                      String(gov.encryption || (props.lang === 'zh' ? '无' : 'None')),
                    ],
                    [
                      props.lang === 'zh' ? 'ACL / 所有权' : 'ACL / Ownership',
                      String(
                        gov.ownership || gov.acl || (props.lang === 'zh' ? '标准' : 'Standard'),
                      ),
                    ],
                    [
                      props.lang === 'zh' ? '生命周期规则' : 'Lifecycle Rules',
                      `${(gov.lifecycleRules || []).length}`,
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

                {gov.publicAccessBlock && (
                  <div className="surface-card space-y-3.5 rounded-2xl p-5">
                    <div className="flex items-center justify-between">
                      <h3 className="text-[13.5px] font-semibold tracking-tight">
                        {t(props.lang, 'blockPublicAccess')}
                      </h3>
                      <button
                        type="button"
                        disabled={Boolean(savingKind)}
                        onClick={() =>
                          void saveGov('bpa', { publicAccessBlock: gov.publicAccessBlock })
                        }
                        className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium"
                      >
                        <Save className="h-3.5 w-3.5" />
                        {savingKind === 'bpa' ? t(props.lang, 'saving') : t(props.lang, 'saveBpa')}
                      </button>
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
                            checked={Boolean(gov.publicAccessBlock[flag])}
                            onChange={(e) =>
                              setGov({
                                ...gov,
                                publicAccessBlock: {
                                  ...gov.publicAccessBlock,
                                  [flag]: e.target.checked,
                                },
                              })
                            }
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
                    <button
                      type="button"
                      disabled={Boolean(savingKind)}
                      onClick={() => {
                        try {
                          const parsed = policyDraft.trim() ? JSON.parse(policyDraft) : null
                          void saveGov('policy', { policy: parsed })
                        } catch (err) {
                          props.onNotify(
                            `${props.lang === 'zh' ? '策略 JSON 格式无效' : 'Invalid Policy JSON'}: ${err instanceof Error ? err.message : String(err)}`,
                            'err',
                          )
                        }
                      }}
                      className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium"
                    >
                      <Save className="h-3.5 w-3.5" />
                      {savingKind === 'policy'
                        ? t(props.lang, 'saving')
                        : t(props.lang, 'savePolicy')}
                    </button>
                  </div>
                  <textarea
                    rows={8}
                    value={policyDraft}
                    onChange={(e) => setPolicyDraft(e.target.value)}
                    placeholder={
                      props.lang === 'zh'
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
                    <button
                      type="button"
                      disabled={Boolean(savingKind)}
                      onClick={() => {
                        try {
                          const parsed = JSON.parse(corsDraft || '[]')
                          void saveGov('cors', { corsRules: parsed })
                        } catch (err) {
                          props.onNotify(
                            `${props.lang === 'zh' ? 'CORS JSON 格式无效' : 'Invalid CORS JSON'}: ${err instanceof Error ? err.message : String(err)}`,
                            'err',
                          )
                        }
                      }}
                      className="btn-primary flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium"
                    >
                      <Save className="h-3.5 w-3.5" />
                      {savingKind === 'cors' ? t(props.lang, 'saving') : t(props.lang, 'saveCors')}
                    </button>
                  </div>
                  <textarea
                    rows={6}
                    value={corsDraft}
                    onChange={(e) => setCorsDraft(e.target.value)}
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
