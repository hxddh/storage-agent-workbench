import { configure, defineTool } from '@earendil-works/pi-durable'
import { bool, obj, opt, str } from '@earendil-works/pi-schema'
import type { ToolDetails, ToolView } from '@shared/contract'
import { describeError } from '../s3/api'
import { redact, wrapUntrusted } from '../security/redact'
import type { ToolDeps } from './policy'

/**
 * A child agent with the same read-only tools and scope, working in the same
 * task: its folder, attachments, datasets and task memory. The parent decides
 * when a question is independent enough to hand off; the child's steps show in
 * the delegate step while it works, and its answer — or the question it would
 * ask the user — comes back as the step's result.
 */
/**
 * What a child agent does not get. Only deciding for the user stays with the
 * parent: proposing a storage change, and changing account settings or the
 * task itself (`self` also carries the approval proposals). Everything else
 * — reads, workspace, schedule, notify, and delegating further — a child may
 * use on its own; a background child lives by them.
 */
export const CHILD_DENIED = new Set(['change', 'self'])

export function delegateTool(deps: ToolDeps) {
  return defineTool({
    name: 'delegate',
    description:
      "Give a self-contained investigation to a child agent and get its answer back. The child reads with the same tools and account scope, and shares this task's attachments, results, datasets and your workspace; it cannot propose a storage change or change account settings — deciding for the user stays with you. Several delegate calls in one turn run at the same time. If the child needs something only the user can say, its question comes back to you to ask or to answer from what you know. With `background: true` the child keeps working after you reply: you get its task back at once, and where its answer lands is yours to arrange with the child (its own notify, a workspace note, your next turn).",
    parameters: obj({
      task: str({ description: 'A complete, self-contained request for the child.' }),
      title: opt(str({ description: 'A short label for the step.' })),
      background: opt(
        bool({
          description:
            'Keep the child working after you reply and return its task at once, instead of waiting for its answer.',
        }),
      ),
    }),
    execute: async (args, api, context) => {
      const started = Date.now()
      const task = args.task.trim()
      if (!task) throw new Error('delegate task is empty.')
      const own = String(api.conversationId)
      const root = await deps.db.rootConversation(own)
      const evidenceId = api.callId
        ? own === root
          ? String(api.callId)
          : `${own}.${String(api.callId)}`
        : undefined
      const title = args.title ?? 'Child agent'
      const target = redact(args.title ?? task.slice(0, 120))
      const callArgs = JSON.stringify({ task: redact(task) })
      try {
        const child = await api.commit(async (tx) => {
          const created = await tx.createConversation({
            ownership: { kind: 'task', taskId: api.taskId },
          } as never)
          // A child investigates and answers; acting for the user stays with the parent.
          const denied = (deps.registered ?? []).filter((tool) => CHILD_DENIED.has(tool.name))
          if (denied.length) configure(tx, created.id, { tools: { remove: denied } } as never)
          return created.id
        }, context)
        const view = (
          status: Extract<ToolView, { kind: 'delegate' }>['status'],
          answer: string,
          calls: number,
        ): ToolView => ({
          kind: 'delegate',
          title,
          task: redact(task),
          conversationId: String(child),
          answer: redact(answer),
          status,
          calls,
        })
        // The window opens the child's conversation while it works, not only after.
        await Promise.resolve(
          api.details?.(
            {
              target,
              note: null,
              args: callArgs,
              view: view('running', '', 0),
              ms: null,
              status: 'running',
            } as never,
            context,
          ),
        ).catch(() => undefined)
        const conversation = await api.conversation(child, context)
        if (!conversation) throw new Error('The child conversation could not be opened.')
        const submission = await conversation.submit(
          {
            type: 'input',
            content: task,
            requestId: `delegate:${api.taskId}:${api.callId ?? Date.now()}`,
          },
          context,
        )
        if (args.background) {
          // Fire and forget: the child answers in its own conversation, which
          // stays visible (and stoppable) from this delegate step. Its result
          // reaches the user through its own notify or workspace, arranged by
          // the request itself — not back through this call.
          void submission.wait(context).catch(() => undefined)
          await deps.db.audit({
            conversationId: root,
            tool: 'delegate',
            target,
            outcome: 'ok',
          })
          return {
            output: [
              {
                type: 'text' as const,
                text: wrapUntrusted(
                  'delegate',
                  `The child agent is working on it in the background (task ${String(child)}). Its steps show inside this delegate step, live. When it finishes it says so according to your request — through its own notify, a workspace note, or wherever you told it to put the answer.`,
                  evidenceId,
                ),
              },
            ],
            details: {
              target,
              note: 'working in the background',
              args: callArgs,
              view: view('running', '', 0),
              ms: Date.now() - started,
              status: 'done',
              ...(evidenceId ? { evidenceId } : {}),
            } as never,
          }
        }
        // Stop is the user's control: stopping the parent stops the child too.
        const signal = (context as { abortSignal?: AbortSignal }).abortSignal
        const stopChild = () => void conversation.abort(context).catch(() => undefined)
        if (signal?.aborted) stopChild()
        signal?.addEventListener('abort', stopChild, { once: true })
        const settled = await submission
          .wait(context)
          .finally(() => signal?.removeEventListener('abort', stopChild))
        const entries = (await deps.entries?.(String(child))) ?? []
        const last = entries.at(-1)
        const calls = entries.filter((entry) => entry.kind === 'tool').length
        // A child that ended its turn on `ask` asked something only the user can answer.
        const question =
          last?.kind === 'tool' && last.name === 'ask' && last.view?.kind === 'question'
            ? last.view
            : null
        const answer = question
          ? ''
          : (entries.findLast((entry) => entry.kind === 'answer')?.text ?? '')
        const status = question
          ? 'asked'
          : settled.status === 'done'
            ? 'done'
            : settled.status === 'unanswered' && settled.reason === 'aborted'
              ? 'stopped'
              : 'failed'
        const note =
          status === 'asked'
            ? 'the child asked a question'
            : status === 'done'
              ? `${calls} call${calls === 1 ? '' : 's'}`
              : status === 'stopped'
                ? 'stopped'
                : settled.status === 'unanswered'
                  ? settled.reason
                  : 'failed'
        const details: ToolDetails = {
          target,
          note,
          args: callArgs,
          view: view(status, answer, calls),
          ms: Date.now() - started,
          status: status === 'asked' ? 'done' : status,
          ...(evidenceId ? { evidenceId } : {}),
        }
        await deps.db.audit({
          conversationId: root,
          tool: 'delegate',
          target,
          outcome:
            status === 'done' || status === 'asked'
              ? 'ok'
              : status === 'stopped'
                ? 'stopped'
                : 'error',
        })
        const said = question
          ? `The child agent asks: ${question.question}${
              question.options.length ? `\nOptions: ${question.options.join(' | ')}` : ''
            }${question.note ? `\n${question.note}` : ''}\nAsk the user, or delegate again with what you know.`
          : answer || '(no answer)'
        return {
          output: [
            {
              type: 'text' as const,
              text:
                status === 'done' || status === 'asked'
                  ? wrapUntrusted('delegate', said, evidenceId)
                  : `The child agent ${status}: ${note}`,
            },
          ],
          details: details as never,
          isError: status === 'failed' || status === 'stopped',
        }
      } catch (error) {
        const message = describeError(error)
        const status: ToolDetails['status'] = (context as { abortSignal?: AbortSignal }).abortSignal
          ?.aborted
          ? 'stopped'
          : 'failed'
        await deps.db
          .audit({
            conversationId: root,
            tool: 'delegate',
            target,
            outcome: status === 'stopped' ? 'stopped' : 'error',
          })
          .catch(() => undefined)
        const text = `The child agent ${status}: ${message}`
        return {
          output: [
            {
              type: 'text' as const,
              text: wrapUntrusted('delegate', text, evidenceId),
            },
          ],
          isError: true,
          details: {
            target,
            note: redact(message).slice(0, 160),
            args: callArgs,
            view: null,
            ms: Date.now() - started,
            status,
            ...(evidenceId ? { evidenceId } : {}),
          } as never,
        }
      }
    },
  })
}
