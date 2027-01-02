import {
  Check,
  ChevronDown,
  ChevronRight,
  History,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  Send,
  Square,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, messageOf, serverText } from '../api'
import { CHANGE_EVENT, type ChangeEventDetail } from '../changes'
import { type Lang, t } from '../i18n'
import { isComposing, mod } from '../platform'
import type {
  ActiveTab,
  AgentActionCard,
  AgentTask,
  ChangeView,
  FixCard,
  InsightCard,
  SqlCard,
} from '../types'
import { AgentActionCardView } from './AgentActionCard'
import { type ChosenRows, chosenText, splitChosen, TaskList } from './AgentTable'
import { applyLabel, ChangeBody, changeTitle } from './ChangeBody'
import { MarkdownView } from './MarkdownView'

interface ChatMessage {
  id: string
  role: 'user' | 'steer' | 'assistant' | 'tool' | 'card' | 'notice' | 'error'
  text: string
  thinking?: string
  toolName?: string
  ok?: boolean
  card?: AgentActionCard
  /** A notice that is no warning. */
  calm?: boolean
}

interface PendingApproval {
  id: string
  tool: string
  reason: string
  preview: string
  sessionGrant: boolean
  change?: ChangeView
}

/** Where the person was when they typed something. It travels with the message. */
interface WorkbenchContext {
  conn: string
  bucket: string
  prefix: string
  inspectedKey?: string
  selectedKeys: string[]
  activeTab: ActiveTab
}

interface TypedMessage {
  text: string
  context: WorkbenchContext
}

const STOPPED: Record<string, { zh: string; en: string }> = {
  step_limit: {
    zh: '已达到单次步数上限，任务还没做完。回复「继续」可以接着做。',
    en: 'Stopped at the step limit, so this is unfinished. Reply "continue" to go on.',
  },
  length: {
    zh: '回答超出了模型的长度上限，内容不完整。回复「继续」可以接着写。',
    en: 'The answer hit the model\'s length limit and is cut off. Reply "continue" to go on.',
  },
  blocked: {
    zh: '模型服务商拦截了这次回答，内容不完整。',
    en: 'The model provider blocked this answer, so it is incomplete.',
  },
  interrupted: {
    zh: '模型服务商没有正常结束这次回答，内容可能不完整。回复「继续」可以接着做。',
    en: 'The model provider ended this answer abnormally, so it may be incomplete. Reply "continue" to go on.',
  },
  cancelled: { zh: '已停止，任务没有做完。', en: 'Stopped before it was finished.' },
}

/** Work this conversation can go on with, now or when its change is done. */
interface Resume {
  ready: boolean
  changeIds?: string[]
}
/** How a stored message starts that no person typed. */
const GOES_ON = '[The task goes on]'
const isOver = (task: AgentTask) =>
  Boolean(task.result) || task.steps.every((s) => s.state === 'done')

interface SendOptions {
  followUp?: WorkbenchContext
  /** Goes on with the task instead of sending a message. */
  resume?: boolean
}

interface SessionSummary {
  id: string
  title: string
  updatedAt: string
}

function uniqueId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
}

/** What the person wrote, and a word on the rows that went with it. */
function Typed(props: { text: string }) {
  const { text, chosen } = splitChosen(props.text)
  return (
    <>
      {chosen && <div className="text-[11px] opacity-70">{chosen}</div>}
      {text}
    </>
  )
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
  onFix: (card: FixCard) => void
  onOpenSqlStudio: (card: SqlCard) => void
  onOpenInsight: (card: InsightCard) => void
  onOpenPlace: (connection: string, bucket: string, key: string) => void
  onOpen?: () => void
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
  const [tokenUsage, setTokenUsage] = useState<{ inTok: number; outTok: number } | null>(null)
  const [resuming, setResuming] = useState(false)
  const [task, setTask] = useState<AgentTask | null>(null)
  const [resume, setResume] = useState<Resume | null>(null)
  /** Rows of an answer that go with the next message. */
  const [chosen, setChosen] = useState<ChosenRows | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const messagesScrollRef = useRef<HTMLDivElement | null>(null)
  const approvalCardRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const streamingRef = useRef(false)
  const resumingRef = useRef(false)
  const sessionIdRef = useRef('')
  const contextRef = useRef<WorkbenchContext>(null!)
  contextRef.current = {
    conn: props.conn,
    bucket: props.bucket,
    prefix: props.prefix,
    inspectedKey: props.inspectedKey || undefined,
    selectedKeys: props.selectedKeys,
    activeTab: props.activeTab,
  }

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
  /** Typed before the server named the session. */
  const pendingSteersRef = useRef<TypedMessage[]>([])
  /** Delivered into the running turn, in order. */
  const sentSteersRef = useRef<TypedMessage[]>([])
  /** Not seen by the finished turn, so they become the next one. */
  const followUpsRef = useRef<TypedMessage[]>([])
  const lastTurnAbortedRef = useRef(false)
  const sendPromptRef = useRef<((text: string, opts?: SendOptions) => Promise<void>) | null>(null)
  const [approving, setApproving] = useState(false)
  /** Steps of the plan in the approval card that the person took out. */
  const [dropped, setDropped] = useState<number[]>([])
  const nothingLeft = dropped.length > 0 && dropped.length === approval?.change?.op.steps?.length

  const submitApproval = useCallback(
    async (decision: 'allow-once' | 'allow-session' | 'deny') => {
      if (!approval || approving || (decision !== 'deny' && nothingLeft)) return
      setApproving(true)
      try {
        await apiJson('/api/approve', {
          method: 'POST',
          body: JSON.stringify({
            id: approval.id,
            decision,
            ...(dropped.length > 0 ? { drop: dropped } : {}),
          }),
        })
        setApproval(null)
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          {
            id: uniqueId('e'),
            role: 'error',
            text: messageOf(err),
          },
        ])
      } finally {
        setApproving(false)
      }
    },
    [approval, approving, dropped, nothingLeft],
  )

  // Always bring newly mounted approval card + action buttons into the visible viewport post-commit
  useEffect(() => {
    if (!approval) return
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
      if (isComposing(e) || e.defaultPrevented) return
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

  const startFollowUp = useCallback(() => {
    const first = followUpsRef.current[0]
    if (!first) return
    // Messages typed in the same place go together; the rest wait for their own turn.
    const here = JSON.stringify(first.context)
    const end = followUpsRef.current.findIndex((f) => JSON.stringify(f.context) !== here)
    const batch = followUpsRef.current.splice(0, end < 0 ? followUpsRef.current.length : end)
    setTimeout(() => {
      void sendPromptRef.current?.(batch.map((f) => f.text).join('\n'), {
        followUp: first.context,
      })
    }, 0)
  }, [])

  const dispatchSteer = useCallback(
    async (sid: string, typed: TypedMessage) => {
      sentSteersRef.current.push(typed)
      const res = await fetch('/api/chat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt: typed.text,
          sessionId: sid,
          steerOnly: true,
          workbenchContext: typed.context,
        }),
      })
      if (res.ok) return
      sentSteersRef.current = sentSteersRef.current.filter((s) => s !== typed)
      if (res.status === 409) {
        // The turn had just finished on the server, so this becomes the next one.
        if (!streamingRef.current && lastTurnAbortedRef.current) return
        followUpsRef.current.push(typed)
        if (!streamingRef.current) startFollowUp()
        return
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(data.error || `HTTP ${res.status}`)
    },
    [startFollowUp],
  )

  const sendSteer = useCallback(
    async (text: string) => {
      const clean = text.trim()
      if (!clean || !streamingRef.current) return
      setSteering(true)
      setInput('')
      setMessages((prev) => [...prev, { id: uniqueId('st'), role: 'steer', text: clean }])
      setTimeout(scrollToBottom, 20)
      const sid = sessionIdRef.current
      const typed: TypedMessage = { text: clean, context: contextRef.current }
      if (!sid) {
        // Queue until `event: session` arrives (or fall back to follow-up if turn finishes first)
        pendingSteersRef.current.push(typed)
        setSteering(false)
        return
      }
      try {
        await dispatchSteer(sid, typed)
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          {
            id: uniqueId('e'),
            role: 'error',
            text: messageOf(err),
          },
        ])
      } finally {
        setSteering(false)
      }
    },
    [scrollToBottom, dispatchSteer],
  )

  const sendPrompt = useCallback(
    async (text: string, opts?: SendOptions) => {
      const clean = text.trim()
      if ((!clean && !opts?.resume) || resumingRef.current) return
      if (streamingRef.current) {
        if (opts?.resume) return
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
      sentSteersRef.current = []
      const context = opts?.followUp ?? contextRef.current
      let goOn = false
      setSessionsOpen(false)
      setResume(null)
      if (!opts?.resume) setInput('')
      if (opts?.resume) {
        const text = props.lang === 'zh' ? '接着做' : 'Going on'
        setMessages((m) => [...m, { id: uniqueId('g'), role: 'notice', text, calm: true }])
      } else if (!opts?.followUp) {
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

      const addCard = (card: AgentActionCard) => {
        setMessages((prev) =>
          card.kind === 'change' &&
          prev.some((m) => m.card?.kind === 'change' && m.card.changeId === card.changeId)
            ? prev
            : [...prev, { id: uniqueId('card'), role: 'card', text: '', card }],
        )
        scrollToBottom()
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
            void (async () => {
              for (const typed of early) {
                try {
                  await dispatchSteer(sid, typed)
                } catch {
                  followUpsRef.current.push(typed)
                }
              }
            })()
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
          addCard(payload.card as AgentActionCard)
          scrollToBottom()
        } else if (curEvent === 'notice' && payload.message) {
          const text = String(payload.message)
          setMessages((prev) => [...prev, { id: uniqueId('n'), role: 'notice', text }])
        } else if (curEvent === 'task' && payload.task) {
          setTask(payload.task as AgentTask)
        } else if (curEvent === 'change' && payload.change?.status !== 'pending') {
          // Decided in another window: the question is gone.
          setApproval((cur) => (cur?.change?.id === payload.change.id ? null : cur))
          // It can run for hours, so its progress shows from the start.
          addCard({ kind: 'change', changeId: String(payload.change.id) })
        } else if (curEvent === 'usage') {
          setTokenUsage({
            inTok: Number(payload.inputTokens || 0),
            outTok: Number(payload.outputTokens || 0),
          })
        } else if (curEvent === 'approval_request') {
          setDropped([])
          setApproval(payload as PendingApproval)
          scrollToBottom()
        } else if (curEvent === 'done') {
          const unseen = Number(payload.unconsumedSteers) || 0
          if (unseen > 0) followUpsRef.current.push(...sentSteersRef.current.splice(-unseen))
          const stopped = STOPPED[String(payload.stopReason)]
          const next = payload.resume as Resume | undefined
          // A finished answer can end with a question. Then the person goes on, not a button.
          setResume(next && (next.changeIds || stopped) ? next : null)
          // It ended while the answer was still being written, so no event will tell of it.
          if (next?.ready && next.changeIds && !stopped) goOn = true
          if (stopped) {
            const text = stopped[props.lang]
            setMessages((prev) => [...prev, { id: uniqueId('n'), role: 'notice', text }])
          }
        } else if (curEvent === 'error') {
          setResume((payload.resume as Resume | undefined) ?? null)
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
            ...(opts?.resume ? { resume: true } : { prompt: clean }),
            sessionId: sessionIdRef.current || sessionId || undefined,
            workbenchContext: context,
          }),
        })
        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as { error?: string }
          throw new Error(data.error || `Chat failed (HTTP ${res.status})`)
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
              text: messageOf(err),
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
        followUpsRef.current.push(...pendingSteersRef.current.splice(0))
        if (wasAborted) {
          followUpsRef.current = []
          // Nothing tells the page what is still open after a stop.
          const id = sessionIdRef.current
          if (id) {
            void apiJson<{ resume?: Resume }>(`/api/sessions/${encodeURIComponent(id)}`)
              .then((s) => {
                if (!streamingRef.current && sessionIdRef.current === id) {
                  setResume(s.resume ?? null)
                }
              })
              .catch(() => {})
          }
        } else if (followUpsRef.current.length > 0) startFollowUp()
        else if (goOn) setTimeout(() => void sendPromptRef.current?.('', { resume: true }), 0)
      }
    },
    [
      props.lang,
      props.configured,
      props.onOpenModelSetup,
      sessionId,
      scrollToBottom,
      loadSessions,
      sendSteer,
      dispatchSteer,
      startFollowUp,
    ],
  )
  sendPromptRef.current = sendPrompt

  // A change it waits for is done: go on, unless the person stopped the agent or turned it down.
  const waitsFor = resume?.changeIds?.join(' ')
  useEffect(() => {
    if (!waitsFor || streaming) return
    const ids = waitsFor.split(' ')
    const ended = (status: string) => {
      if (['pending', 'applying'].includes(status)) return
      setResume({ ready: true, changeIds: ids })
      if (status === 'rejected' || lastTurnAbortedRef.current) return
      void sendPromptRef.current?.('', { resume: true })
    }
    const onChange = (ev: Event) => {
      const { id, status } = (ev as CustomEvent<ChangeEventDetail>).detail
      if (id && status && ids.includes(id)) ended(status)
      // The connection was lost for a while, so an end may have been missed.
      if (!id && sessionIdRef.current) {
        void apiJson<{ resume?: Resume }>(
          `/api/sessions/${encodeURIComponent(sessionIdRef.current)}`,
        )
          .then((s) => {
            if (s.resume?.ready && !streamingRef.current) ended('applied')
          })
          .catch(() => {})
      }
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [waitsFor, streaming])

  const submit = () => {
    if (!input.trim()) return
    const text = chosen ? `${chosenText(chosen)}\n\n${input.trim()}` : input
    setChosen(null)
    void sendPrompt(text)
  }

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
        task?: AgentTask
        resume?: Resume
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
          if (cleaned.startsWith(GOES_ON)) {
            const text = props.lang === 'zh' ? '接着做' : 'Going on'
            parsed.push({ id: `hist_g_${i}`, role: 'notice', text, calm: true })
            return
          }
          if (cleaned) {
            const isSteer = cleaned.startsWith('[Live user steering note]\n')
            parsed.push({
              id: `hist_u_${i}`,
              role: isSteer ? 'steer' : 'user',
              text: isSteer
                ? cleaned
                    .replace(/^\[Live user steering note\]\n/, '')
                    .replace(/\[The workbench now shows\]\n[\s\S]*?\n\n/g, '')
                : cleaned,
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
                parsed.push({ id: `card_${callId}_${parsed.length}`, role: 'card', text: '', card })
              }
            }
          }
        }
      })

      setMessages(parsed)
      setTask(data.task ?? null)
      setResume(data.resume ?? null)
      setChosen(null)
      lastTurnAbortedRef.current = false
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
          text: messageOf(err),
        },
      ])
    } finally {
      resumingRef.current = false
      setResuming(false)
    }
  }

  const zh = props.lang === 'zh'
  if (!props.open) {
    if (!approval) return null
    return (
      <button
        type="button"
        data-testid="collapsed-approval-badge"
        onClick={() => props.onOpen?.()}
        className="surface-float fixed right-4 bottom-10 z-40 flex items-center gap-2 rounded-full border border-amber-500/40 px-3.5 py-2 text-xs font-medium text-amber-800 dark:text-amber-300"
      >
        <span className="h-2 w-2 rounded-full bg-amber-500" />
        {zh ? 'Agent 等待审批 — 点击查看' : 'Agent awaiting approval — click to review'}
      </button>
    )
  }
  const goOn =
    resume?.ready && !streaming && !resuming && props.configured
      ? () => void sendPrompt('', { resume: true })
      : undefined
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
    if (props.activeTab === 'home') {
      return zh
        ? [
            '哪些桶增长最快？给我建议几个合适的目标',
            '哪些桶不符合目标？列出原因，并给出一个能一次批准的方案',
            '所有桶都不能公开，未完成的上传 7 天后清理',
          ]
        : [
            'Which buckets grow fastest? Suggest goals that fit them',
            'Which buckets miss a goal, and why? Put the fixes into one plan',
            'No bucket may be public, and unfinished uploads go after 7 days',
          ]
    }
    if (props.activeTab === 'insights') {
      return zh
        ? [
            `基于 ${bucketLabel} 的容量与小文件分布，给出 Top 3 可直接落地的降本方案`,
            `对比 ${bucketLabel} 转为低频/归档存储的收益与 128 KiB 计费陷阱`,
            `诊断 ${bucketLabel} 中的 Delta/Iceberg/Lance 表健康度与小文件问题`,
          ]
        : [
            `Give the top 3 concrete cost-saving actions for ${bucketLabel} based on size distribution`,
            `Compare IA/Archive savings vs 128 KiB minimum-billing traps in ${bucketLabel}`,
            `Inspect Delta/Iceberg/Lance health and small files in ${bucketLabel}`,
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
          `诊断 ${bucketLabel} 中的 Delta/Iceberg/Lance 表结构、快照和小文件问题`,
        ]
      : [
          `Analyze ${bucketLabel} storage hotspots & small-file IA traps`,
          `Audit ${bucketLabel} for public exposure and least-privilege fixes`,
          `Inspect Delta/Iceberg/Lance tables, snapshots and small files in ${bucketLabel}`,
        ]
  })()

  const busy = streaming || resuming

  return (
    <>
      <div className="fixed inset-0 z-30 bg-black/20 xl:hidden" onClick={props.onClose} />
      <aside
        data-agent-panel="true"
        className={`animate-drawer fixed inset-y-0 right-0 left-0 z-40 flex shrink-0 flex-col overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-canvas)] transition-[width] duration-200 sm:left-auto sm:w-[372px] xl:static xl:inset-auto xl:z-auto xl:h-full ${
          wide ? 'xl:w-[500px]' : 'xl:w-[372px]'
        }`}
      >
        {/* Header */}
        <div
          data-tauri-drag-region="deep"
          className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b px-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <span className="font-semibold">{t(props.lang, 'agent')}</span>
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
                setTask(null)
                setResume(null)
                setChosen(null)
                setTokenUsage(null)
                setApproval(null)
                setExpandedThinking({})
                setSessionsOpen(false)
              }}
              className="icon-btn"
            >
              <Plus className="h-4 w-4" />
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
              aria-expanded={sessionsOpen}
              className="icon-btn"
            >
              <History className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={wide ? (zh ? '标准宽度' : 'Compact width') : zh ? '宽屏模式' : 'Wide mode'}
              onClick={() => setWide((w) => !w)}
              className="icon-btn hidden xl:inline-flex"
            >
              {wide ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={props.onOpenModelSetup}
              className="link max-w-[110px] truncate px-1 text-[11px]"
            >
              {props.model || t(props.lang, 'connectModel')}
            </button>
            <button
              type="button"
              onClick={props.onClose}
              className="icon-btn"
              aria-label={serverText('Close Agent')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Session History Drawer */}
        {sessionsOpen && (
          <div
            className="max-h-56 overflow-y-auto border-b p-2"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-panel)' }}
          >
            <div
              className="mb-1.5 px-2 text-[11px] font-semibold tracking-wider"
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
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-45 ${
                      s.id === sessionId
                        ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent-text)]'
                        : ''
                    }`}
                  >
                    <span className="truncate">{s.title}</span>
                    <span
                      className="shrink-0 font-mono-num text-[11px]"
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
              <span className="shrink-0 text-[var(--accent-text)]">
                · {props.selectedKeys.length} {t(props.lang, 'selectedCount')}
              </span>
            )}
          </div>
          {tokenUsage && (
            <span className="shrink-0 text-[11px] opacity-75">
              {tokenUsage.inTok + tokenUsage.outTok} tok
            </span>
          )}
        </div>

        {task && (!isOver(task) || streaming) && (
          <TaskList
            lang={props.lang}
            task={task}
            waiting={Boolean(resume?.changeIds && !resume.ready)}
            onContinue={goOn}
          />
        )}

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
          {messages.length === 0 &&
            (props.configured ? (
              <div>
                <div className="pb-1" style={{ color: 'var(--text-muted)' }}>
                  {zh ? '可以这样问' : 'You can ask'}
                </div>
                {quickPrompts.map((qp) => (
                  <button
                    key={qp}
                    type="button"
                    disabled={busy}
                    onClick={() => void sendPrompt(qp)}
                    className="link block w-full py-1.5 text-left leading-relaxed"
                  >
                    {qp}
                  </button>
                ))}
              </div>
            ) : (
              <div className="space-y-3">
                <div style={{ color: 'var(--text-secondary)' }}>
                  {t(props.lang, 'noModelBanner')}
                </div>
                <button type="button" onClick={props.onOpenModelSetup} className="btn-primary">
                  {t(props.lang, 'connectModel')}…
                </button>
              </div>
            ))}

          {messages.map((m) =>
            m.role === 'user' ? (
              <div
                key={m.id}
                className="ml-8 break-words rounded-lg bg-[var(--accent-soft)] px-3 py-2 leading-relaxed"
              >
                <Typed text={m.text} />
              </div>
            ) : m.role === 'steer' ? (
              <div
                key={m.id}
                className="ml-8 flex items-start gap-1.5 break-words rounded-lg bg-[var(--accent-soft)] px-3 py-2 leading-relaxed"
              >
                <span className="shrink-0 font-mono-num text-[11px] font-semibold opacity-75">
                  ↪ {zh ? '纠偏' : 'Steer'}
                </span>
                <span>
                  <Typed text={m.text} />
                </span>
              </div>
            ) : m.role === 'card' && m.card ? (
              <AgentActionCardView
                key={m.id}
                lang={props.lang}
                card={m.card}
                onFix={props.onFix}
                onOpenSqlStudio={props.onOpenSqlStudio}
                onOpenInsight={props.onOpenInsight}
                onOpenPlace={props.onOpenPlace}
                onChoose={(rows) => {
                  setChosen(rows)
                  setTimeout(() => inputRef.current?.focus())
                }}
              />
            ) : m.role === 'tool' ? (
              <div
                key={m.id}
                className="flex items-center gap-1.5 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="shrink-0">
                  {m.ok === true ? (
                    <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                  ) : m.ok === false ? (
                    <XCircle className="h-3 w-3 text-rose-600 dark:text-rose-400" />
                  ) : (
                    <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-text)]" />
                  )}
                </span>
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {m.toolName}
                </span>
                <span className="truncate opacity-80">{m.text}</span>
              </div>
            ) : m.role === 'notice' ? (
              <div
                key={m.id}
                data-testid="agent-notice"
                className={`break-words ${m.calm ? 'text-[11px] text-[var(--text-muted)]' : 'text-amber-800 dark:text-amber-300'}`}
              >
                {m.text}
              </div>
            ) : m.role === 'error' ? (
              <div key={m.id} className="break-words text-rose-700 dark:text-rose-300">
                {m.text}
              </div>
            ) : (
              <div key={m.id} className="space-y-2 px-1 py-0.5">
                {m.thinking && (
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedThinking((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                      }
                      className="flex items-center gap-1 hover:text-[var(--text-primary)]"
                    >
                      <span>{t(props.lang, 'reasoning')}</span>
                      {expandedThinking[m.id] ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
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
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-text)]" />
                    {t(props.lang, 'thinking')}
                  </div>
                ) : null}
              </div>
            ),
          )}

          {/* Inline Approval Card */}
          {approval && (
            <div
              ref={approvalCardRef}
              data-testid="agent-approval-card"
              className="space-y-3 rounded-lg border p-3"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="font-semibold">{t(props.lang, 'approvalRequired')}</div>
                <span className="font-mono-num text-[11px] opacity-65">{mod('↵')} / Esc</span>
              </div>
              {approval.change ? (
                <>
                  <div>
                    <div className="break-all font-semibold">
                      {changeTitle(props.lang, approval.change)}
                    </div>
                    <div className="font-mono-num text-[11px] opacity-70">
                      {approval.change.connectionId} / {approval.change.bucket}
                    </div>
                  </div>
                  <ChangeBody
                    lang={props.lang}
                    change={approval.change}
                    dropped={dropped}
                    onDrop={setDropped}
                  />
                </>
              ) : (
                <>
                  <div className="leading-relaxed">{serverText(approval.reason)}</div>
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-md bg-[var(--bg-field)] p-2.5 font-code text-[11px]">
                    {approval.preview}
                  </pre>
                </>
              )}
              <div className="flex flex-wrap gap-1.5">
                {(['allow-once', 'allow-session', 'deny'] as const)
                  .filter((id) => id !== 'allow-session' || approval.sessionGrant)
                  .map((id) => (
                    <button
                      key={id}
                      type="button"
                      data-approval-action={id}
                      disabled={approving || (id !== 'deny' && nothingLeft)}
                      onClick={() => void submitApproval(id)}
                      className={id === 'allow-once' ? 'btn-primary' : 'btn'}
                    >
                      {id === 'deny'
                        ? t(props.lang, 'deny')
                        : id === 'allow-session'
                          ? t(props.lang, 'allowSession')
                          : approval.change
                            ? applyLabel(props.lang, approval.change, dropped)
                            : t(props.lang, 'allowOnce')}
                    </button>
                  ))}
              </div>
            </div>
          )}
          {goOn && !(task && !isOver(task)) && (
            <button type="button" onClick={goOn} className="btn-primary">
              {zh ? '继续' : 'Continue'}
            </button>
          )}
          <div ref={bottomRef} />
        </div>

        {/* Floating Input Composer (stays active during streaming for live Mid-Turn Steer) */}
        <div className="space-y-1.5 p-3">
          {chosen && (
            <div
              data-testid="agent-chosen"
              className="flex items-center justify-between gap-2 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1"
            >
              <span className="truncate">
                {chosen.title} · {chosen.rows.length.toLocaleString()} {zh ? '行' : 'rows'}
              </span>
              <button
                type="button"
                onClick={() => setChosen(null)}
                className="icon-btn"
                aria-label={zh ? '不带上选中的行' : 'Remove the chosen rows'}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
          <div className="field flex !h-auto items-end gap-1 !p-1.5">
            <textarea
              ref={inputRef}
              rows={2}
              disabled={resuming}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (isComposing(e.nativeEvent)) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  submit()
                }
              }}
              placeholder={
                chosen && !streaming
                  ? zh
                    ? '要对这些做什么？'
                    : 'What should happen to these?'
                  : streaming
                    ? zh
                      ? '补充或纠正，按回车发送'
                      : 'Add or correct something, then press Enter'
                    : t(props.lang, 'askPlaceholder')
              }
              className="flex-1 resize-none bg-transparent px-1 text-[13px] leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />
            {streaming ? (
              <div className="flex shrink-0 items-center gap-1">
                {input.trim().length > 0 && (
                  <button
                    type="button"
                    disabled={steering}
                    onClick={submit}
                    title={zh ? '发送中途纠偏' : 'Send live steer'}
                    className="icon-btn text-[var(--accent-text)]"
                    aria-label={serverText('Steer')}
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
                  className="icon-btn"
                  aria-label={serverText('Stop')}
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={resuming || !input.trim()}
                onClick={submit}
                className="icon-btn text-[var(--accent-text)]"
                aria-label={serverText('Send')}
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
