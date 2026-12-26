import {
  Bot,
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
  Sparkles,
  Square,
  Terminal,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson } from '../api'
import { type Lang, t } from '../i18n'
import type { ActiveTab } from '../types'
import { MarkdownView } from './MarkdownView'

interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'error'
  text: string
  thinking?: string
  toolName?: string
  ok?: boolean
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

export function CopilotSidebar(props: {
  lang: Lang
  open: boolean
  configured: boolean
  model: string | null
  conn: string
  bucket: string
  prefix: string
  selectedKeys: string[]
  activeTab: ActiveTab
  queuedPrompt: string | null
  onConsumeQueuedPrompt: () => void
  onOpenModelSetup: () => void
  onJumpUri?: (uri: string) => void
  onClose: () => void
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [sessionId, setSessionId] = useState<string>('')
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [wide, setWide] = useState(false)
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({})
  const [approval, setApproval] = useState<PendingApproval | null>(null)
  const [tokenUsage, setTokenUsage] = useState<{ inTok: number; outTok: number } | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  const loadSessions = useCallback(async () => {
    try {
      const res = await apiJson<{ sessions: SessionSummary[] }>('/api/sessions')
      setSessions(res.sessions || [])
    } catch {
      // ignore
    }
  }, [])

  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [])

  const sendPrompt = useCallback(
    async (text: string) => {
      const clean = text.trim()
      if (!clean) return
      if (!props.configured) {
        props.onOpenModelSetup()
        return
      }
      setInput('')
      setMessages((m) => [...m, { id: `u_${Date.now()}`, role: 'user', text: clean }])
      setStreaming(true)
      setTimeout(scrollToBottom, 30)

      const assistantId = `a_${Date.now()}`
      setMessages((m) => [...m, { id: assistantId, role: 'assistant', text: '', thinking: '' }])

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            prompt: clean,
            sessionId: sessionId || undefined,
            workbenchContext: {
              conn: props.conn,
              bucket: props.bucket,
              prefix: props.prefix,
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
        let curEvent = ''

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          const lines = buf.split('\n')
          buf = lines.pop() || ''
          for (const line of lines) {
            if (line.startsWith('event: ')) {
              curEvent = line.slice(7).trim()
            } else if (line.startsWith('data: ')) {
              const payload = JSON.parse(line.slice(6)) as Record<string, any>
              if (curEvent === 'session' && payload.sessionId) {
                setSessionId(String(payload.sessionId))
              } else if (curEvent === 'thinking' && payload.delta) {
                setMessages((prev) =>
                  prev.map((msg) =>
                    msg.id === assistantId
                      ? { ...msg, thinking: (msg.thinking || '') + String(payload.delta) }
                      : msg,
                  ),
                )
              } else if (curEvent === 'text' && payload.delta) {
                setMessages((prev) =>
                  prev.map((msg) =>
                    msg.id === assistantId
                      ? { ...msg, text: msg.text + String(payload.delta) }
                      : msg,
                  ),
                )
                scrollToBottom()
              } else if (curEvent === 'tool_start') {
                setMessages((prev) => [
                  ...prev,
                  {
                    id: `t_${payload.callId}`,
                    role: 'tool',
                    toolName: String(payload.name),
                    text: `Running ${payload.name}...`,
                  },
                ])
              } else if (curEvent === 'tool_end') {
                setMessages((prev) =>
                  prev.map((msg) =>
                    msg.id === `t_${payload.callId}`
                      ? {
                          ...msg,
                          ok: Boolean(payload.ok),
                          text: String(payload.summary || 'Done'),
                        }
                      : msg,
                  ),
                )
              } else if (curEvent === 'usage') {
                setTokenUsage({
                  inTok: Number(payload.inputTokens || 0),
                  outTok: Number(payload.outputTokens || 0),
                })
              } else if (curEvent === 'approval_request') {
                setApproval(payload as PendingApproval)
                scrollToBottom()
              } else if (curEvent === 'error') {
                setMessages((prev) => [
                  ...prev,
                  {
                    id: `e_${Date.now()}`,
                    role: 'error',
                    text: String(payload.message || 'Error'),
                  },
                ])
              }
            }
          }
        }
        void loadSessions()
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          {
            id: `e_${Date.now()}`,
            role: 'error',
            text: err instanceof Error ? err.message : String(err),
          },
        ])
      } finally {
        setStreaming(false)
        setApproval(null)
      }
    },
    [
      props.configured,
      props.onOpenModelSetup,
      props.conn,
      props.bucket,
      props.prefix,
      props.selectedKeys,
      props.activeTab,
      sessionId,
      scrollToBottom,
      loadSessions,
    ],
  )

  const queuedRef = useRef(props.onConsumeQueuedPrompt)
  queuedRef.current = props.onConsumeQueuedPrompt

  useEffect(() => {
    if (props.queuedPrompt && props.open) {
      const p = props.queuedPrompt
      queuedRef.current()
      void sendPrompt(p)
    }
  }, [props.queuedPrompt, props.open, sendPrompt])

  const resumeSession = async (id: string) => {
    try {
      const data = await apiJson<{
        meta: { id: string }
        messages: Array<{ role: string; content: unknown }>
      }>(`/api/sessions/${encodeURIComponent(id)}`)
      setSessionId(data.meta.id)
      const parsed: ChatMessage[] = []
      data.messages.forEach((m, i) => {
        if (m.role !== 'user' && m.role !== 'assistant') return
        const text =
          typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
              ? m.content
                  .map((part: any) => (part?.type === 'text' ? String(part.text || '') : ''))
                  .filter(Boolean)
                  .join('\n')
              : ''
        if (text.trim()) {
          parsed.push({
            id: `hist_${i}`,
            role: m.role as 'user' | 'assistant',
            text: text.replace(/^\[Active Workbench Context:[\s\S]*?\]\n\n/, ''),
          })
        }
      })
      setMessages(parsed)
      setSessionsOpen(false)
    } catch {
      // ignore
    }
  }

  if (!props.open) return null

  const quickPrompts =
    props.lang === 'zh'
      ? [
          `分析 ${props.bucket || '当前桶'} 费用热点和小文件浪费，给出可落地的省钱方案`,
          `全面检查 ${props.bucket || '当前桶'} 的安全暴露风险与最小权限整改方案`,
          `诊断 ${props.bucket || '当前桶'} 中的 Delta/Iceberg 表结构、快照和孤儿文件风险`,
        ]
      : [
          `Analyze ${props.bucket || 'this bucket'} storage hotspots & small-file IA traps`,
          `Audit ${props.bucket || 'this bucket'} for public exposure and least-privilege fixes`,
          `Inspect Delta/Iceberg tables and orphan Parquet risk in ${props.bucket || 'this bucket'}`,
        ]

  return (
    <aside
      className={`flex h-full shrink-0 flex-col border-l transition-[width] duration-150 ${
        wide ? 'w-[540px]' : 'w-[370px]'
      }`}
      style={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)' }}
    >
      {/* Header */}
      <div
        className="flex h-11 items-center justify-between border-b px-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <Sparkles className="h-4 w-4 text-sky-400" />
          <span>{t(props.lang, 'copilot')}</span>
          <span className="font-mono-num text-[10.5px] opacity-55">⌘L</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title={props.lang === 'zh' ? '新建会话' : 'New Chat'}
            onClick={() => {
              setSessionId('')
              setMessages([])
              setTokenUsage(null)
              setSessionsOpen(false)
            }}
            className="rounded p-1 opacity-70 hover:bg-white/[0.06] hover:opacity-100"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={props.lang === 'zh' ? '历史会话' : 'Session History'}
            onClick={() => {
              const next = !sessionsOpen
              setSessionsOpen(next)
              if (next) void loadSessions()
            }}
            className={`rounded p-1 hover:bg-white/[0.06] ${sessionsOpen ? 'text-sky-400' : 'opacity-70 hover:opacity-100'}`}
          >
            <History className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={wide ? 'Compact width' : 'Wide mode'}
            onClick={() => setWide((w) => !w)}
            className="rounded p-1 opacity-70 hover:bg-white/[0.06] hover:opacity-100"
          >
            {wide ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={props.onOpenModelSetup}
            className="flex items-center gap-1 rounded border px-2 py-0.5 font-mono-num text-[11px] hover:border-sky-500/50"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
          >
            <Cpu className="h-3 w-3 text-sky-400" />
            <span className="max-w-[96px] truncate">
              {props.model || t(props.lang, 'connectModel')}
            </span>
          </button>
          <button
            type="button"
            onClick={props.onClose}
            className="rounded p-1 opacity-60 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Session History Drawer */}
      {sessionsOpen && (
        <div
          className="max-h-56 overflow-y-auto border-b p-2 text-xs"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
        >
          <div className="mb-1.5 px-1.5 text-[10.5px] font-semibold uppercase opacity-55">
            {props.lang === 'zh' ? '最近会话' : 'Recent Sessions'} ({sessions.length})
          </div>
          {sessions.length === 0 ? (
            <div className="px-2 py-3 text-center opacity-55">
              {props.lang === 'zh' ? '暂无历史会话' : 'No saved sessions yet'}
            </div>
          ) : (
            <div className="space-y-0.5">
              {sessions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => void resumeSession(s.id)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition hover:bg-sky-500/10 ${
                    s.id === sessionId ? 'bg-sky-500/15 text-sky-400' : ''
                  }`}
                >
                  <span className="truncate font-medium">{s.title}</span>
                  <span className="shrink-0 font-mono-num text-[10px] opacity-55">
                    {s.updatedAt.slice(5, 16)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Live Context Pill */}
      <div
        className="flex flex-wrap items-center justify-between gap-1.5 border-b px-3 py-1.5 text-[11px]"
        style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span style={{ color: 'var(--text-muted)' }}>Context:</span>
          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono-num text-sky-400">
            @{props.conn}/{props.bucket || '*'}/{props.prefix}
          </span>
          {props.selectedKeys.length > 0 && (
            <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono-num text-violet-300">
              {props.selectedKeys.length} selected
            </span>
          )}
        </div>
        {tokenUsage && (
          <span className="font-mono-num text-[10px] opacity-55">
            {tokenUsage.inTok + tokenUsage.outTok} tok
          </span>
        )}
      </div>

      {/* Messages Feed */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {!props.configured && (
          <div className="space-y-2 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-[12px]">
            <div className="font-semibold text-sky-300">{t(props.lang, 'connectModel')}</div>
            <p className="text-[11.5px] opacity-85">{t(props.lang, 'noModelBanner')}</p>
            <button
              type="button"
              onClick={props.onOpenModelSetup}
              className="rounded-md bg-sky-500 px-3 py-1 text-[11.5px] font-semibold text-slate-950 hover:bg-sky-400"
            >
              DeepSeek / Qwen / Claude / Ollama →
            </button>
          </div>
        )}

        {messages.length === 0 && (
          <div className="space-y-2 pt-2">
            <div className="text-[11px] font-semibold uppercase tracking-wider opacity-50">
              {props.lang === 'zh' ? '快捷专家指令' : 'Quick Actions'}
            </div>
            {quickPrompts.map((qp) => (
              <button
                key={qp}
                type="button"
                onClick={() => void sendPrompt(qp)}
                className="block w-full rounded-lg border p-2.5 text-left text-[12px] transition hover:border-sky-500/50"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                {qp}
              </button>
            ))}
          </div>
        )}

        {messages.map((m) =>
          m.role === 'user' ? (
            <div key={m.id} className="ml-6 rounded-xl bg-sky-500/15 px-3 py-2 text-[12.5px]">
              {m.text}
            </div>
          ) : m.role === 'tool' ? (
            <div
              key={m.id}
              className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5 font-mono-num text-[11px]"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <Terminal className="h-3.5 w-3.5 shrink-0 text-sky-400" />
              <span className="font-semibold">{m.toolName}</span>
              <span className="truncate opacity-75">{m.text}</span>
              <span className="ml-auto shrink-0">
                {m.ok === true ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : m.ok === false ? (
                  <XCircle className="h-3.5 w-3.5 text-rose-400" />
                ) : (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
                )}
              </span>
            </div>
          ) : m.role === 'error' ? (
            <div
              key={m.id}
              className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-2.5 text-[12px] text-rose-300"
            >
              {m.text}
            </div>
          ) : (
            <div
              key={m.id}
              className="space-y-2 rounded-xl border p-3"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <div className="flex items-center gap-1.5 text-[10.5px] font-semibold text-sky-400">
                <Bot className="h-3.5 w-3.5" /> Storage Agent
              </div>
              {m.thinking && (
                <div
                  className="rounded-lg border p-2 text-[11px]"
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
                    className="flex w-full items-center gap-1.5 font-medium opacity-75 hover:opacity-100"
                  >
                    <Brain className="h-3.5 w-3.5 text-violet-400" />
                    <span>{props.lang === 'zh' ? '推理过程' : 'Reasoning'}</span>
                    {expandedThinking[m.id] ? (
                      <ChevronDown className="ml-auto h-3 w-3" />
                    ) : (
                      <ChevronRight className="ml-auto h-3 w-3" />
                    )}
                  </button>
                  {expandedThinking[m.id] && (
                    <div className="mt-1.5 whitespace-pre-wrap opacity-70">{m.thinking}</div>
                  )}
                </div>
              )}
              {m.text ? (
                <MarkdownView text={m.text} onJumpUri={props.onJumpUri} />
              ) : streaming ? (
                <div className="flex items-center gap-1.5 text-xs opacity-60">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Thinking...
                </div>
              ) : null}
            </div>
          ),
        )}

        {/* Inline Approval Card */}
        {approval && (
          <div className="space-y-2 rounded-xl border border-amber-500/45 bg-amber-500/10 p-3 text-[12px]">
            <div className="flex items-center gap-1.5 font-semibold text-amber-300">
              <ShieldAlert className="h-4 w-4" />
              Approval Required ({approval.risk})
            </div>
            <div className="text-[11.5px]">{approval.reason}</div>
            <pre className="max-h-36 overflow-auto rounded bg-black/30 p-2 font-mono-num text-[10.5px]">
              {approval.preview}
            </pre>
            <div className="flex gap-1.5">
              {(['allow-once', 'allow-session', 'deny'] as const).map((dec) => (
                <button
                  key={dec}
                  type="button"
                  onClick={async () => {
                    await apiJson('/api/approve', {
                      method: 'POST',
                      body: JSON.stringify({ id: approval.id, decision: dec }),
                    })
                    setApproval(null)
                  }}
                  className={`rounded px-2.5 py-1 text-[11px] font-semibold ${
                    dec === 'deny'
                      ? 'bg-rose-500/20 text-rose-300'
                      : 'bg-emerald-500 text-slate-950'
                  }`}
                >
                  {dec}
                </button>
              ))}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Input Composer */}
      <div className="border-t p-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <div
          className="flex items-end gap-2 rounded-lg border p-2 focus-within:border-sky-500"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
        >
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void sendPrompt(input)
              }
            }}
            placeholder={t(props.lang, 'askPlaceholder')}
            className="flex-1 resize-none bg-transparent text-[12.5px] outline-none"
          />
          {streaming ? (
            <button
              type="button"
              onClick={() =>
                sessionId &&
                void apiJson('/api/cancel', {
                  method: 'POST',
                  body: JSON.stringify({ sessionId }),
                })
              }
              className="rounded-md bg-rose-500 p-1.5 text-white"
            >
              <Square className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void sendPrompt(input)}
              className="rounded-md bg-sky-500 p-1.5 text-slate-950 hover:bg-sky-400"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}
