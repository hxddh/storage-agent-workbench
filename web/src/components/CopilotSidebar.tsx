import {
  ArrowUpRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  History,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson } from '../api'
import { type Lang, t } from '../i18n'
import type {
  ActiveTab,
  AgentActionCard,
  AgentUiEffect,
  InsightSummaryActionCard,
  SafeFixActionCard,
  SqlResultActionCard,
  TransferJobActionCard,
} from '../types'
import { AgentActionCardView } from './AgentActionCard'
import { BrandMark } from './BrandMark'
import { MarkdownView } from './MarkdownView'

interface ChatMessage {
  id: string
  role: 'user' | 'steer' | 'assistant' | 'tool' | 'card' | 'error'
  text: string
  thinking?: string
  toolName?: string
  ok?: boolean
  card?: AgentActionCard
}

interface PendingApproval {
  id: string
  risk: string
  category: string
  reason: string
  preview: string
}

interface SessionSummary {
  id: string
  title: string
  updatedAt: string
}

function uniqueId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
}

function parseApprovalPreview(raw: string): {
  summary: string
  diff: string
  hcl: string
} {
  const text = String(raw || '')
  const diffMarker = '--- STRUCTURAL DIFF ---'
  const hclMarker = '--- TERRAFORM EQUIVALENT ---'
  const diffIdx = text.indexOf(diffMarker)
  const hclIdx = text.indexOf(hclMarker)
  if (diffIdx === -1 && hclIdx === -1) {
    return { summary: text.trim(), diff: '', hcl: '' }
  }
  const firstIdx =
    diffIdx !== -1 && hclIdx !== -1 ? Math.min(diffIdx, hclIdx) : Math.max(diffIdx, hclIdx)
  const summary = text.slice(0, firstIdx).trim()
  let diff = ''
  let hcl = ''
  if (diffIdx !== -1) {
    const start = diffIdx + diffMarker.length
    const end = hclIdx > diffIdx ? hclIdx : text.length
    diff = text.slice(start, end).trim()
  }
  if (hclIdx !== -1) {
    const start = hclIdx + hclMarker.length
    const end = diffIdx > hclIdx ? diffIdx : text.length
    hcl = text.slice(start, end).trim()
  }
  return { summary, diff, hcl }
}

export function CopilotSidebar(props: {
  lang: Lang
  open: boolean
  configured: boolean
  model: string | null
  conn: string
  bucket: string
  prefix: string
  inspectedKey?: string | null
  selectedKeys: string[]
  activeTab: ActiveTab
  queuedPrompt: string | null
  onConsumeQueuedPrompt: () => void
  onOpenModelSetup: () => void
  onJumpUri?: (uri: string) => void
  onUiEffect?: (effect: AgentUiEffect) => void
  onPreviewSafeFix?: (card: SafeFixActionCard) => void
  onOpenSnapshots?: () => void
  onOpenSqlStudio?: (card: SqlResultActionCard) => void
  onOpenInsight?: (card: InsightSummaryActionCard, useInventory?: boolean) => void
  onOpenTransfers?: (card: TransferJobActionCard) => void
  onClose: () => void
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [steering, setSteering] = useState(false)
  const [sessionId, setSessionId] = useState<string>('')
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [wide, setWide] = useState(false)
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({})
  const [approval, setApproval] = useState<PendingApproval | null>(null)
  const [approvalTab, setApprovalTab] = useState<'diff' | 'hcl' | 'summary'>('diff')
  const [tokenUsage, setTokenUsage] = useState<{ inTok: number; outTok: number } | null>(null)
  const [resuming, setResuming] = useState(false)
  const messagesScrollRef = useRef<HTMLDivElement | null>(null)
  const approvalCardRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const streamingRef = useRef(false)
  const resumingRef = useRef(false)
  const sessionIdRef = useRef('')
  const onUiEffectRef = useRef(props.onUiEffect)
  onUiEffectRef.current = props.onUiEffect

  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  const loadSessions = useCallback(async () => {
    try {
      const res = await apiJson<{ sessions: SessionSummary[] }>('/api/sessions')
      setSessions(res.sessions || [])
    } catch {
      // ignore
    }
  }, [])

  const scrollToBottom = useCallback((instant = false, force = false) => {
    if (!force && !stickToBottomRef.current) return
    if (force) stickToBottomRef.current = true
    const el = messagesScrollRef.current
    if (el) {
      if (instant) {
        el.scrollTop = el.scrollHeight
      } else {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      }
      return
    }
    bottomRef.current?.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'end' })
  }, [])

  const abortRef = useRef<AbortController | null>(null)
  const pendingSteersRef = useRef<string[]>([])
  const pendingFollowUpRef = useRef<string | null>(null)
  const lastTurnAbortedRef = useRef(false)
  const sendPromptRef = useRef<
    ((text: string, opts?: { skipUserBubble?: boolean }) => Promise<void>) | null
  >(null)
  const [approving, setApproving] = useState(false)

  const submitApproval = useCallback(
    async (decision: 'allow-once' | 'allow-session' | 'deny') => {
      if (!approval || approving) return
      setApproving(true)
      try {
        await apiJson('/api/approve', {
          method: 'POST',
          body: JSON.stringify({ id: approval.id, decision }),
        })
        setApproval(null)
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          {
            id: uniqueId('e'),
            role: 'error',
            text: err instanceof Error ? err.message : String(err),
          },
        ])
      } finally {
        setApproving(false)
      }
    },
    [approval, approving],
  )

  // Always bring newly mounted approval card + action buttons into the visible viewport post-commit
  useEffect(() => {
    if (!approval) return
    const parsed = parseApprovalPreview(approval.preview)
    setApprovalTab(parsed.diff ? 'diff' : parsed.hcl ? 'hcl' : 'summary')
    let raf2 = 0
    const raf1 = window.requestAnimationFrame(() => {
      scrollToBottom(true, true)
      approvalCardRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
      raf2 = window.requestAnimationFrame(() => {
        scrollToBottom(true, true)
        approvalCardRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
      })
    })
    return () => {
      window.cancelAnimationFrame(raf1)
      if (raf2) window.cancelAnimationFrame(raf2)
    }
  }, [approval, scrollToBottom])

  // Keep newly committed messages scrolled into view only while pinned to bottom
  useEffect(() => {
    if (messages.length === 0) return
    const raf = window.requestAnimationFrame(() => {
      scrollToBottom(true, false)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [messages.length, scrollToBottom])

  // Keyboard shortcuts while an approval card is active: Cmd/Ctrl+Enter -> Approve Once, Esc -> Deny
  // Never hijack open modals ([role="dialog"]) or editable inputs (e.g. SQL Studio textarea)
  useEffect(() => {
    if (!props.open || !approval || approving) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"]')) return
      const target = e.target as HTMLElement | null
      const isEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        Boolean(target?.isContentEditable)
      if (isEditable) return
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        void submitApproval('allow-once')
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        void submitApproval('deny')
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [props.open, approval, approving, submitApproval])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  const dispatchSteer = useCallback(async (sid: string, clean: string) => {
    const res = await fetch('/api/chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: clean, sessionId: sid, steerOnly: true }),
    })
    if (res.status === 409) {
      // Turn already finished on the server. If our SSE stream already closed & drained
      // pendingFollowUpRef, dispatch immediately so the steering instruction is never dropped.
      if (!streamingRef.current) {
        if (!lastTurnAbortedRef.current) {
          setTimeout(() => {
            void sendPromptRef.current?.(clean, { skipUserBubble: true })
          }, 0)
        }
        return
      }
      pendingFollowUpRef.current = pendingFollowUpRef.current
        ? `${pendingFollowUpRef.current}\n${clean}`
        : clean
      return
    }
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(data.error || `Steer failed (HTTP ${res.status})`)
    }
  }, [])

  const sendSteer = useCallback(
    async (text: string) => {
      const clean = text.trim()
      if (!clean || !streamingRef.current) return
      setSteering(true)
      setInput('')
      setMessages((prev) => [...prev, { id: uniqueId('st'), role: 'steer', text: clean }])
      setTimeout(scrollToBottom, 20)
      const sid = sessionIdRef.current
      if (!sid) {
        // Queue until `event: session` arrives (or fall back to follow-up if turn finishes first)
        pendingSteersRef.current.push(clean)
        setSteering(false)
        return
      }
      try {
        await dispatchSteer(sid, clean)
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          {
            id: uniqueId('e'),
            role: 'error',
            text: err instanceof Error ? err.message : String(err),
          },
        ])
      } finally {
        setSteering(false)
      }
    },
    [scrollToBottom, dispatchSteer],
  )

  const sendPrompt = useCallback(
    async (text: string, opts?: { skipUserBubble?: boolean }) => {
      const clean = text.trim()
      if (!clean || resumingRef.current) return
      if (streamingRef.current) {
        await sendSteer(clean)
        return
      }
      if (!props.configured) {
        setInput(clean)
        props.onOpenModelSetup()
        return
      }
      streamingRef.current = true
      lastTurnAbortedRef.current = false
      pendingSteersRef.current = []
      pendingFollowUpRef.current = null
      setSessionsOpen(false)
      setInput('')
      if (!opts?.skipUserBubble) {
        setMessages((m) => [...m, { id: uniqueId('u'), role: 'user', text: clean }])
      }
      setStreaming(true)
      setTimeout(scrollToBottom, 30)

      let activeAssistantId: string | null = uniqueId('a')
      const initialAssistantId = activeAssistantId
      setMessages((m) => [
        ...m,
        { id: initialAssistantId, role: 'assistant', text: '', thinking: '' },
      ])
      const ac = new AbortController()
      abortRef.current = ac

      const ensureAssistantSegment = (): string => {
        if (activeAssistantId) return activeAssistantId
        const nextId = uniqueId('a')
        activeAssistantId = nextId
        setMessages((prev) => [...prev, { id: nextId, role: 'assistant', text: '', thinking: '' }])
        return nextId
      }

      const handleSseLine = (rawLine: string, stateRef: { curEvent: string }) => {
        const line = rawLine.trimEnd()
        if (!line) {
          stateRef.curEvent = ''
          return
        }
        if (line.startsWith('event: ')) {
          stateRef.curEvent = line.slice(7).trim()
          return
        }
        if (!line.startsWith('data: ')) return
        let payload: Record<string, any>
        try {
          payload = JSON.parse(line.slice(6)) as Record<string, any>
        } catch {
          return
        }
        const curEvent = stateRef.curEvent
        if (curEvent === 'session' && payload.sessionId) {
          const sid = String(payload.sessionId)
          sessionIdRef.current = sid
          setSessionId(sid)
          if (pendingSteersRef.current.length > 0) {
            const early = pendingSteersRef.current.splice(0, pendingSteersRef.current.length)
            void dispatchSteer(sid, early.join('\n')).catch(() => {})
          }
        } else if (curEvent === 'thinking' && payload.delta) {
          const aid = ensureAssistantSegment()
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === aid
                ? { ...msg, thinking: (msg.thinking || '') + String(payload.delta) }
                : msg,
            ),
          )
        } else if (curEvent === 'text' && payload.delta) {
          const aid = ensureAssistantSegment()
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === aid ? { ...msg, text: msg.text + String(payload.delta) } : msg,
            ),
          )
          scrollToBottom()
        } else if (curEvent === 'tool_start') {
          const closingId = activeAssistantId
          activeAssistantId = null
          setMessages((prev) => {
            const cleaned = closingId
              ? prev.filter(
                  (msg) => !(msg.id === closingId && !msg.text.trim() && !msg.thinking?.trim()),
                )
              : prev
            return [
              ...cleaned,
              {
                id: `t_${payload.callId}`,
                role: 'tool',
                toolName: String(payload.name),
                text:
                  props.lang === 'zh'
                    ? `正在执行 ${payload.name}...`
                    : `Running ${payload.name}...`,
              },
            ]
          })
          scrollToBottom()
        } else if (curEvent === 'tool_end') {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === `t_${payload.callId}`
                ? {
                    ...msg,
                    ok: Boolean(payload.ok),
                    text: String(payload.summary || (props.lang === 'zh' ? '已完成' : 'Done')),
                  }
                : msg,
            ),
          )
        } else if (curEvent === 'action_card' && payload.card) {
          const card = payload.card as AgentActionCard
          setMessages((prev) => [
            ...prev,
            {
              id: card.id || uniqueId('card'),
              role: 'card',
              text: '',
              card,
            },
          ])
          scrollToBottom()
        } else if (curEvent === 'ui_effect' && payload.effect) {
          onUiEffectRef.current?.(payload.effect as AgentUiEffect)
        } else if (curEvent === 'usage') {
          setTokenUsage({
            inTok: Number(payload.inputTokens || 0),
            outTok: Number(payload.outputTokens || 0),
          })
        } else if (curEvent === 'approval_request') {
          setApproval(payload as PendingApproval)
          scrollToBottom()
        } else if (curEvent === 'done' && Array.isArray(payload.unconsumedSteers)) {
          const remaining = (payload.unconsumedSteers as unknown[])
            .map((s) => String(s || '').trim())
            .filter(Boolean)
          if (remaining.length > 0) {
            pendingFollowUpRef.current = pendingFollowUpRef.current
              ? `${pendingFollowUpRef.current}\n${remaining.join('\n')}`
              : remaining.join('\n')
          }
        } else if (curEvent === 'error') {
          setMessages((prev) => [
            ...prev,
            {
              id: uniqueId('e'),
              role: 'error',
              text: String(payload.message || 'Error'),
            },
          ])
        }
      }

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          signal: ac.signal,
          body: JSON.stringify({
            prompt: clean,
            sessionId: sessionIdRef.current || sessionId || undefined,
            workbenchContext: {
              conn: props.conn,
              bucket: props.bucket,
              prefix: props.prefix,
              inspectedKey: props.inspectedKey || undefined,
              selectedKeys: props.selectedKeys,
              activeTab: props.activeTab,
            },
          }),
        })
        if (!res.ok || !res.body) {
          throw new Error(`Chat failed (HTTP ${res.status})`)
        }
        const reader = res.body.getReader()
        const dec = new TextDecoder()
        let buf = ''
        const sseState = { curEvent: '' }

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          const lines = buf.split('\n')
          buf = lines.pop() || ''
          for (const line of lines) handleSseLine(line, sseState)
        }
        buf += dec.decode()
        if (buf.trim()) {
          for (const line of buf.split('\n')) handleSseLine(line, sseState)
        }
        void loadSessions()
      } catch (err) {
        if ((err as { name?: string })?.name !== 'AbortError') {
          setMessages((prev) => [
            ...prev,
            {
              id: uniqueId('e'),
              role: 'error',
              text: err instanceof Error ? err.message : String(err),
            },
          ])
        }
      } finally {
        const wasAborted = ac.signal.aborted
        lastTurnAbortedRef.current = wasAborted
        abortRef.current = null
        streamingRef.current = false
        setStreaming(false)
        setApproval(null)
        setMessages((prev) =>
          prev
            .filter(
              (msg) =>
                !(
                  (msg.id === initialAssistantId || msg.id === activeAssistantId) &&
                  !msg.text.trim() &&
                  !msg.thinking?.trim()
                ),
            )
            .map((msg) =>
              msg.role === 'tool' && msg.ok === undefined
                ? { ...msg, ok: false, text: props.lang === 'zh' ? '已中止' : 'Cancelled' }
                : msg,
            ),
        )
        const leftoverEarly = pendingSteersRef.current.splice(0, pendingSteersRef.current.length)
        const queuedFollowUp = [pendingFollowUpRef.current, ...leftoverEarly]
          .filter((s): s is string => Boolean(s?.trim()))
          .join('\n')
        pendingFollowUpRef.current = null
        if (!wasAborted && queuedFollowUp) {
          setTimeout(() => {
            void sendPrompt(queuedFollowUp, { skipUserBubble: true })
          }, 0)
        }
      }
    },
    [
      props.lang,
      props.configured,
      props.onOpenModelSetup,
      props.conn,
      props.bucket,
      props.prefix,
      props.inspectedKey,
      props.selectedKeys,
      props.activeTab,
      sessionId,
      scrollToBottom,
      loadSessions,
      sendSteer,
      dispatchSteer,
    ],
  )
  sendPromptRef.current = sendPrompt

  const queuedRef = useRef(props.onConsumeQueuedPrompt)
  queuedRef.current = props.onConsumeQueuedPrompt

  useEffect(() => {
    if (!props.queuedPrompt || !props.open) return
    if (streaming || resuming) return
    const p = props.queuedPrompt
    queuedRef.current()
    void sendPrompt(p)
  }, [props.queuedPrompt, props.open, streaming, resuming, sendPrompt])

  const resumeSession = async (id: string) => {
    if (streamingRef.current || resumingRef.current) return
    resumingRef.current = true
    setResuming(true)
    try {
      const data = await apiJson<{
        meta: { id: string }
        messages: Array<{ role: string; content: unknown }>
        cardsByCallId?: Record<string, AgentActionCard[]>
      }>(`/api/sessions/${encodeURIComponent(id)}`)
      sessionIdRef.current = data.meta.id
      setSessionId(data.meta.id)
      const parsed: ChatMessage[] = []
      const toolIdxByCallId = new Map<string, number>()
      const cardsByCallId = data.cardsByCallId || {}

      data.messages.forEach((m, i) => {
        if (m.role === 'user') {
          const text =
            typeof m.content === 'string'
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((part: any) => (part?.type === 'text' ? String(part.text || '') : ''))
                    .filter(Boolean)
                    .join('\n')
                : ''
          const cleaned = text.replace(/^\[Active Workbench Context:[\s\S]*?\]\n\n/, '').trim()
          if (cleaned) {
            const isSteer = cleaned.startsWith('[Live user steering note]\n')
            parsed.push({
              id: `hist_u_${i}`,
              role: isSteer ? 'steer' : 'user',
              text: isSteer ? cleaned.replace(/^\[Live user steering note\]\n/, '') : cleaned,
            })
          }
          return
        }

        if (m.role === 'assistant') {
          if (typeof m.content === 'string') {
            if (m.content.trim()) {
              parsed.push({ id: `hist_a_${i}`, role: 'assistant', text: m.content })
            }
            return
          }
          if (Array.isArray(m.content)) {
            let textBuf = ''
            let thinkBuf = ''
            const flushAssistant = (suffix: string) => {
              if (textBuf.trim() || thinkBuf.trim()) {
                parsed.push({
                  id: `hist_a_${i}_${suffix}`,
                  role: 'assistant',
                  text: textBuf,
                  thinking: thinkBuf || undefined,
                })
                textBuf = ''
                thinkBuf = ''
              }
            }
            m.content.forEach((part: any, j: number) => {
              if (part?.type === 'reasoning' && part.text) {
                thinkBuf += String(part.text)
              } else if (part?.type === 'text' && part.text) {
                textBuf += String(part.text)
              } else if (part?.type === 'tool-call' && part.toolCallId) {
                flushAssistant(`pre_${j}`)
                const callId = String(part.toolCallId)
                const idx = parsed.length
                toolIdxByCallId.set(callId, idx)
                parsed.push({
                  id: `t_${callId}`,
                  role: 'tool',
                  toolName: String(part.toolName || 'tool'),
                  ok: true,
                  text: props.lang === 'zh' ? '已完成' : 'Done',
                })
              }
            })
            flushAssistant('end')
          }
          return
        }

        if (m.role === 'tool' && Array.isArray(m.content)) {
          for (const part of m.content as Array<Record<string, any>>) {
            if (part?.type !== 'tool-result' || !part.toolCallId) continue
            const callId = String(part.toolCallId)
            const outObj = part.output && typeof part.output === 'object' ? part.output : null
            const outType = outObj ? String(outObj.type || '') : ''
            const isExplicitError =
              outType === 'error-text' || outType === 'error-json' || outType === 'execution-denied'
            const rawVal = outObj && 'value' in outObj ? outObj.value : (part.output ?? part.result)
            const rawStr = typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal ?? '')
            const ok =
              !isExplicitError &&
              !rawStr.startsWith('Error:') &&
              !/^exit_code=(?!0\b)\S+\n/.test(rawStr)
            const summary = rawStr.replace(/\s+/g, ' ').slice(0, 140)
            const existingIdx = toolIdxByCallId.get(callId)
            if (existingIdx !== undefined && parsed[existingIdx]) {
              parsed[existingIdx] = {
                ...parsed[existingIdx]!,
                ok,
                text: summary || parsed[existingIdx]!.text,
              }
            }
            const cards = ok ? cardsByCallId[callId] : undefined
            if (cards && cards.length > 0) {
              for (const card of cards) {
                parsed.push({ id: card.id, role: 'card', text: '', card })
              }
            }
          }
        }
      })

      setMessages(parsed)
      setTokenUsage(null)
      setApproval(null)
      setExpandedThinking({})
      setSessionsOpen(false)
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: uniqueId('e'),
          role: 'error',
          text: err instanceof Error ? err.message : String(err),
        },
      ])
    } finally {
      resumingRef.current = false
      setResuming(false)
    }
  }

  if (!props.open) return null

  const zh = props.lang === 'zh'
  const bucketLabel = props.bucket || (zh ? '当前桶' : 'this bucket')
  const inspectedName = props.inspectedKey
    ? props.inspectedKey.split('/').pop() || props.inspectedKey
    : ''
  const inspectedLower = inspectedName.toLowerCase()

  const quickPrompts = (() => {
    if (props.inspectedKey) {
      if (/\.(parquet|csv|tsv|jsonl|ndjson)$/i.test(inspectedLower)) {
        return zh
          ? [
              `分析 ${inspectedName} 的 Schema 结构、空值分布与潜在异常字段`,
              `针对 ${inspectedName} 写 2 条高频业务分析 SQL 并解读结果`,
              `检查 ${inspectedName} 所在前缀的分区命名与小文件合并建议`,
            ]
          : [
              `Inspect ${inspectedName} schema, null ratios, and potential data anomalies`,
              `Write 2 practical SQL queries for ${inspectedName} and summarize insights`,
              `Review partitioning and small-file compaction strategy around ${inspectedName}`,
            ]
      }
      if (/\.(json|ya?ml|toml|env|conf|ini|log|txt)$/i.test(inspectedLower)) {
        return zh
          ? [
              `审查 ${inspectedName} 是否存在敏感密钥、错误配置或异常日志`,
              `总结 ${inspectedName} 的核心配置结构并指出可优化项`,
              `检查 ${bucketLabel} 中与 ${inspectedName} 相关的访问权限与安全风险`,
            ]
          : [
              `Audit ${inspectedName} for leaked secrets, misconfigurations, or error spikes`,
              `Summarize key settings in ${inspectedName} and highlight improvements`,
              `Check bucket permissions and exposure risks around ${inspectedName}`,
            ]
      }
      return zh
        ? [
            `解读当前正在查看的对象 ${inspectedName} 及其元数据、存储类型与成本影响`,
            `检查 ${inspectedName} 的版本历史、缓存头 (Cache-Control) 与分发建议`,
            `分析 ${bucketLabel} 的费用热点与安全风险`,
          ]
        : [
            `Explain ${inspectedName}, its metadata, storage class, and cost impact`,
            `Review ${inspectedName} versions, Cache-Control headers, and delivery best practices`,
            `Analyze cost hotspots and security posture in ${bucketLabel}`,
          ]
    }
    if (props.activeTab === 'insights') {
      return zh
        ? [
            `基于 ${bucketLabel} 的容量与小文件分布，给出 Top 3 可直接落地的降本方案`,
            `对比 ${bucketLabel} 转为低频/归档存储的收益与 128 KiB 计费陷阱`,
            `诊断 ${bucketLabel} 中的 Delta/Iceberg/Lance 表健康度、小文件与孤儿文件风险`,
          ]
        : [
            `Give the top 3 concrete cost-saving actions for ${bucketLabel} based on size distribution`,
            `Compare IA/Archive savings vs 128 KiB minimum-billing traps in ${bucketLabel}`,
            `Inspect Delta/Iceberg/Lance health, small files, and orphan file risks in ${bucketLabel}`,
          ]
    }
    if (props.activeTab === 'governance') {
      return zh
        ? [
            `按最小权限原则为 ${bucketLabel} 生成可落地的安全加固与 Bucket Policy 草案`,
            `逐项解释 ${bucketLabel} 体检中的高危发现并给出零中断整改顺序`,
            `排查 ${bucketLabel} 的 CORS 跨域策略与防盗链最佳实践`,
          ]
        : [
            `Draft a least-privilege Bucket Policy and security hardening plan for ${bucketLabel}`,
            `Prioritize audit findings in ${bucketLabel} into a zero-downtime remediation plan`,
            `Review CORS rules and anti-hotlink protection for ${bucketLabel}`,
          ]
    }
    return zh
      ? [
          `分析 ${bucketLabel} 费用热点和小文件浪费，给出可落地的省钱方案`,
          `全面检查 ${bucketLabel} 的安全暴露风险与最小权限整改方案`,
          `诊断 ${bucketLabel} 中的 Delta/Iceberg/Lance 表结构、快照和孤儿文件风险`,
        ]
      : [
          `Analyze ${bucketLabel} storage hotspots & small-file IA traps`,
          `Audit ${bucketLabel} for public exposure and least-privilege fixes`,
          `Inspect Delta/Iceberg/Lance tables and orphan file risk in ${bucketLabel}`,
        ]
  })()

  const busy = streaming || resuming

  return (
    <>
      <div
        className="fixed inset-0 z-30 bg-black/40 backdrop-blur-xs xl:hidden"
        onClick={props.onClose}
      />
      <aside
        data-agent-panel="true"
        className={`workspace-sheet animate-drawer fixed inset-y-2 right-2 left-2 z-40 flex shrink-0 flex-col overflow-hidden transition-[width] duration-200 sm:left-auto sm:w-[372px] xl:static xl:inset-auto xl:z-auto xl:h-full ${
          wide ? 'xl:w-[500px]' : 'xl:w-[372px]'
        }`}
      >
        {/* Header */}
        <div
          data-tauri-drag-region="deep"
          className="flex h-[52px] shrink-0 items-center justify-between border-b px-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 font-semibold tracking-tight">
            <span
              className="flex h-6 w-6 items-center justify-center rounded-lg border"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              <BrandMark className="h-3.5 w-3.5" />
            </span>
            <span className="text-[13px]">{t(props.lang, 'agent')}</span>
          </div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              disabled={busy}
              title={t(props.lang, 'newChat')}
              onClick={() => {
                if (streamingRef.current || resumingRef.current) return
                sessionIdRef.current = ''
                setSessionId('')
                setMessages([])
                setTokenUsage(null)
                setApproval(null)
                setExpandedThinking({})
                setSessionsOpen(false)
              }}
              className="btn-ghost rounded-lg p-1.5 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={busy}
              title={t(props.lang, 'sessionHistory')}
              onClick={() => {
                if (streamingRef.current || resumingRef.current) return
                const next = !sessionsOpen
                setSessionsOpen(next)
                if (next) void loadSessions()
              }}
              className={`btn-ghost rounded-lg p-1.5 disabled:cursor-not-allowed disabled:opacity-40 ${sessionsOpen ? 'text-indigo-600 dark:text-indigo-400' : ''}`}
            >
              <History className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={wide ? (zh ? '标准宽度' : 'Compact width') : zh ? '宽屏模式' : 'Wide mode'}
              onClick={() => setWide((w) => !w)}
              className="btn-ghost hidden rounded-lg p-1.5 xl:inline-flex"
            >
              {wide ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={props.onOpenModelSetup}
              className="btn-ghost ml-1 flex items-center gap-1 rounded-lg border bg-[var(--bg-panel)] px-2 py-1 font-mono-num text-[11px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <Cpu className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
              <span className="max-w-[88px] truncate">
                {props.model || t(props.lang, 'connectModel')}
              </span>
            </button>
            <button
              type="button"
              onClick={props.onClose}
              className="btn-ghost ml-0.5 rounded-lg p-1.5"
              aria-label="Close Agent"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Session History Drawer */}
        {sessionsOpen && (
          <div
            className="max-h-56 overflow-y-auto border-b p-2.5 text-xs"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
          >
            <div
              className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              {t(props.lang, 'recentSessions')} ({sessions.length})
            </div>
            {sessions.length === 0 ? (
              <div className="px-2 py-4 text-center" style={{ color: 'var(--text-muted)' }}>
                {t(props.lang, 'noSessions')}
              </div>
            ) : (
              <div className="space-y-0.5">
                {sessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void resumeSession(s.id)}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-indigo-500/10 disabled:cursor-not-allowed disabled:opacity-45 ${
                      s.id === sessionId
                        ? 'bg-indigo-500/12 font-semibold text-indigo-700 dark:text-indigo-300'
                        : ''
                    }`}
                  >
                    <span className="truncate">{s.title}</span>
                    <span
                      className="shrink-0 font-mono-num text-[10px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {s.updatedAt.slice(5, 16)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Quiet Live Context Strip */}
        <div
          className="flex items-center justify-between gap-2 border-b px-4 py-1.5 font-mono-num text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <div className="flex min-w-0 items-center gap-1.5 truncate">
            <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
              @{props.conn}/{props.bucket || '*'}
              {props.prefix ? `/${props.prefix}` : ''}
            </span>
            {props.inspectedKey && (
              <span className="truncate opacity-80" title={props.inspectedKey}>
                · {props.inspectedKey.split('/').pop()}
              </span>
            )}
            {props.selectedKeys.length > 0 && (
              <span className="shrink-0 text-indigo-600 dark:text-indigo-400">
                · {props.selectedKeys.length} {t(props.lang, 'selectedCount')}
              </span>
            )}
          </div>
          {tokenUsage && (
            <span className="shrink-0 text-[10px] opacity-75">
              {tokenUsage.inTok + tokenUsage.outTok} tok
            </span>
          )}
        </div>

        {/* Messages Feed */}
        <div
          ref={messagesScrollRef}
          data-testid="agent-messages-scroll"
          onScroll={(e) => {
            const el = e.currentTarget
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72
          }}
          className="flex-1 space-y-3.5 overflow-y-auto p-4"
        >
          {messages.length === 0 && (
            <div className="flex flex-col items-center pt-5 pb-2 text-center">
              <div
                className="flex h-11 w-11 items-center justify-center rounded-2xl border shadow-xs"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-elevated)',
                  color: 'var(--text-primary)',
                }}
              >
                <BrandMark className="h-5.5 w-5.5" />
              </div>
              <div className="mt-3 text-[14px] font-semibold tracking-[-0.015em]">
                {props.lang === 'zh' ? 'Storage Agent 智能体' : 'Storage Agent'}
              </div>
              <p
                className="mt-1 max-w-[280px] text-[11.5px] leading-relaxed"
                style={{ color: 'var(--text-muted)' }}
              >
                {props.configured
                  ? props.lang === 'zh'
                    ? '已自动感知当前桶、前缀与正在预览的文件，直接提问即可分析与排障。'
                    : 'Aware of your active bucket, prefix, and currently inspected file.'
                  : t(props.lang, 'noModelBanner')}
              </p>
              {!props.configured && (
                <button
                  type="button"
                  onClick={props.onOpenModelSetup}
                  className="btn-primary mt-3 rounded-xl px-4 py-1.5 text-[11.5px] font-medium"
                >
                  DeepSeek / Qwen / Claude / Ollama →
                </button>
              )}
            </div>
          )}

          {messages.length === 0 && (
            <div className="space-y-2 pt-2">
              <div
                className="px-0.5 text-[10.5px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                {t(props.lang, 'quickActions')}
              </div>
              {quickPrompts.map((qp) => (
                <button
                  key={qp}
                  type="button"
                  disabled={busy}
                  onClick={() => void sendPrompt(qp)}
                  className="surface-card group flex w-full items-start justify-between gap-2 rounded-xl p-3 text-left text-[12px] leading-relaxed transition hover:border-indigo-500/40 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span>{qp}</span>
                  <ArrowUpRight className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-30 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-indigo-500 group-hover:opacity-100" />
                </button>
              ))}
            </div>
          )}

          {messages.map((m) =>
            m.role === 'user' ? (
              <div
                key={m.id}
                className="ml-8 break-words rounded-2xl bg-indigo-500/10 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-slate-900 dark:text-slate-100"
              >
                {m.text}
              </div>
            ) : m.role === 'steer' ? (
              <div
                key={m.id}
                className="ml-8 flex items-start gap-1.5 break-words rounded-xl border border-indigo-500/25 bg-indigo-500/8 px-3 py-1.5 text-[11.5px] leading-relaxed text-indigo-800 dark:text-indigo-200"
              >
                <span className="shrink-0 font-mono-num text-[10px] font-semibold uppercase opacity-75">
                  ↪ {zh ? '纠偏' : 'Steer'}
                </span>
                <span>{m.text}</span>
              </div>
            ) : m.role === 'card' && m.card ? (
              <AgentActionCardView
                key={m.id}
                lang={props.lang}
                card={m.card}
                onPreviewSafeFix={props.onPreviewSafeFix}
                onOpenSnapshots={props.onOpenSnapshots}
                onOpenSqlStudio={props.onOpenSqlStudio}
                onOpenInsight={props.onOpenInsight}
                onOpenTransfers={props.onOpenTransfers}
              />
            ) : m.role === 'tool' ? (
              <div
                key={m.id}
                className="flex items-center gap-2 rounded-xl px-2.5 py-1.5 font-mono-num text-[11px]"
                style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
              >
                <span className="shrink-0">
                  {m.ok === true ? (
                    <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                  ) : m.ok === false ? (
                    <XCircle className="h-3 w-3 text-rose-600 dark:text-rose-400" />
                  ) : (
                    <Loader2 className="h-3 w-3 animate-spin text-indigo-500" />
                  )}
                </span>
                <Terminal className="h-3 w-3 shrink-0 opacity-55" />
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {m.toolName}
                </span>
                <span className="truncate opacity-80">{m.text}</span>
              </div>
            ) : m.role === 'error' ? (
              <div
                key={m.id}
                className="break-words rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-[12px] text-rose-700 dark:text-rose-300"
              >
                {m.text}
              </div>
            ) : (
              <div key={m.id} className="space-y-2 px-1 py-0.5">
                <div
                  className="flex items-center gap-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <BrandMark className="h-3.5 w-3.5" />
                  <span>Storage Agent</span>
                </div>
                {m.thinking && (
                  <div
                    className="rounded-xl border p-2.5 text-[11px]"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-panel)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedThinking((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                      }
                      className="flex w-full items-center gap-1.5 font-medium opacity-80 hover:opacity-100"
                    >
                      <Brain className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                      <span>{t(props.lang, 'reasoning')}</span>
                      {expandedThinking[m.id] ? (
                        <ChevronDown className="ml-auto h-3 w-3" />
                      ) : (
                        <ChevronRight className="ml-auto h-3 w-3" />
                      )}
                    </button>
                    {expandedThinking[m.id] && (
                      <div
                        className="mt-2 whitespace-pre-wrap leading-relaxed"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {m.thinking}
                      </div>
                    )}
                  </div>
                )}
                {m.text ? (
                  <MarkdownView text={m.text} uiLang={props.lang} onJumpUri={props.onJumpUri} />
                ) : streaming ? (
                  <div
                    className="flex items-center gap-1.5 text-xs"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                    {t(props.lang, 'thinking')}
                  </div>
                ) : null}
              </div>
            ),
          )}

          {/* Inline Approval Card */}
          {approval &&
            (() => {
              const parsed = parseApprovalPreview(approval.preview)
              const hasStructured = Boolean(parsed.diff || parsed.hcl)
              const activeTab =
                approvalTab === 'diff' && parsed.diff
                  ? 'diff'
                  : approvalTab === 'hcl' && parsed.hcl
                    ? 'hcl'
                    : parsed.summary
                      ? 'summary'
                      : parsed.diff
                        ? 'diff'
                        : 'hcl'
              return (
                <div
                  ref={approvalCardRef}
                  data-testid="agent-approval-card"
                  className="space-y-2.5 rounded-2xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-[12px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
                      <ShieldAlert className="h-4 w-4 shrink-0" />
                      {t(props.lang, 'approvalRequired')} ({approval.risk})
                    </div>
                    <span className="font-mono-num text-[10px] opacity-65">⌘↵ / Esc</span>
                  </div>
                  <div className="text-[11.5px] leading-relaxed">{approval.reason}</div>
                  {hasStructured ? (
                    <div
                      className="overflow-hidden rounded-xl border"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      <div
                        className="flex items-center gap-1 border-b px-2 py-1 text-[10px] font-medium"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-elevated)',
                        }}
                      >
                        {parsed.diff && (
                          <button
                            type="button"
                            onClick={() => setApprovalTab('diff')}
                            className={`rounded px-2 py-0.5 transition ${
                              activeTab === 'diff'
                                ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                                : 'opacity-65 hover:opacity-100'
                            }`}
                          >
                            Diff
                          </button>
                        )}
                        {parsed.hcl && (
                          <button
                            type="button"
                            onClick={() => setApprovalTab('hcl')}
                            className={`rounded px-2 py-0.5 transition ${
                              activeTab === 'hcl'
                                ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                                : 'opacity-65 hover:opacity-100'
                            }`}
                          >
                            Terraform HCL
                          </button>
                        )}
                        {parsed.summary && (
                          <button
                            type="button"
                            onClick={() => setApprovalTab('summary')}
                            className={`rounded px-2 py-0.5 transition ${
                              activeTab === 'summary'
                                ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                                : 'opacity-65 hover:opacity-100'
                            }`}
                          >
                            {zh ? '摘要' : 'Summary'}
                          </button>
                        )}
                      </div>
                      <pre className="max-h-40 overflow-auto p-2.5 font-mono-num text-[10.5px] leading-relaxed">
                        {activeTab === 'diff'
                          ? parsed.diff.split('\n').map((ln, idx) => (
                              <div
                                key={idx}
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
                            ))
                          : activeTab === 'hcl'
                            ? parsed.hcl
                            : parsed.summary}
                      </pre>
                    </div>
                  ) : (
                    <pre
                      className="max-h-36 overflow-auto rounded-xl border p-2.5 font-mono-num text-[10.5px]"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                    >
                      {approval.preview}
                    </pre>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: 'allow-once', label: t(props.lang, 'allowOnce') },
                        { id: 'allow-session', label: t(props.lang, 'allowSession') },
                        { id: 'deny', label: t(props.lang, 'deny') },
                      ] as const
                    ).map((dec) => (
                      <button
                        key={dec.id}
                        type="button"
                        data-approval-action={dec.id}
                        disabled={approving}
                        onClick={() => void submitApproval(dec.id)}
                        className={`rounded-lg px-3 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                          dec.id === 'deny'
                            ? 'border border-rose-500/30 bg-rose-500/12 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300'
                            : 'btn-primary'
                        }`}
                      >
                        {dec.label}
                      </button>
                    ))}
                  </div>
                </div>
              )
            })()}
          <div ref={bottomRef} />
        </div>

        {/* Floating Input Composer (stays active during streaming for live Mid-Turn Steer) */}
        <div className="space-y-1.5 p-3">
          {props.selectedKeys.length > 0 && (
            <div
              className="flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1 text-[10.5px]"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-secondary)',
              }}
            >
              <span className="truncate font-mono-num">
                {zh
                  ? `已关联选中 ${props.selectedKeys.length} 个对象`
                  : `Grounded on ${props.selectedKeys.length} selected object(s)`}
                {props.selectedKeys.length === 1
                  ? `: ${props.selectedKeys[0]!.split('/').pop()}`
                  : ''}
              </span>
              <span className="shrink-0 text-[10px] opacity-65">
                {zh ? '直接对话即可操作' : 'Ready'}
              </span>
            </div>
          )}
          <div className="surface-card flex items-end gap-1.5 rounded-2xl p-2.5 transition focus-within:border-indigo-500/60 focus-within:ring-2 focus-within:ring-indigo-500/15">
            <textarea
              rows={2}
              disabled={resuming}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void sendPrompt(input)
                }
              }}
              placeholder={
                streaming
                  ? zh
                    ? '中途纠偏 / 补充指令，按 Enter 实时注入...'
                    : 'Steer mid-turn... press Enter to inject live'
                  : t(props.lang, 'askPlaceholder')
              }
              className="flex-1 resize-none bg-transparent px-1 text-[12.5px] leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />
            {streaming ? (
              <div className="flex shrink-0 items-center gap-1">
                {input.trim().length > 0 && (
                  <button
                    type="button"
                    disabled={steering}
                    onClick={() => void sendSteer(input)}
                    title={zh ? '发送中途纠偏' : 'Send live steer'}
                    className="btn-primary rounded-xl p-2 disabled:opacity-45"
                    aria-label="Steer"
                  >
                    <Send className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    abortRef.current?.abort()
                    const sid = sessionIdRef.current || sessionId
                    if (sid) {
                      void apiJson('/api/cancel', {
                        method: 'POST',
                        body: JSON.stringify({ sessionId: sid }),
                      }).catch(() => {})
                    }
                  }}
                  className="rounded-xl bg-rose-600 p-2 text-white transition hover:bg-rose-500"
                  aria-label="Stop"
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={resuming}
                onClick={() => void sendPrompt(input)}
                className="btn-primary rounded-xl p-2 disabled:cursor-not-allowed disabled:opacity-45"
                aria-label="Send"
              >
                <Send className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </aside>
    </>
  )
}
