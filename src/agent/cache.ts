/**
 * Anthropic reads what did not change since the last request from its cache, up to a mark. One mark
 * ends the tools and the fixed part of the system prompt, one moves along with the conversation. Other
 * providers find the repeated part themselves.
 */
import type { ModelMessage, SystemModelMessage } from 'ai'
import { workbenchSection } from './prompt.js'

const MARK = { anthropic: { cacheControl: { type: 'ephemeral' } } } as const

/** `fixed` is the same for the whole conversation; `view` changes while the person moves around. */
export function systemMessages(
  provider: string,
  fixed: string,
  view?: string,
  /** The task, which changes as well. */
  task = '',
): string | SystemModelMessage[] {
  const second = [view?.trim() ? workbenchSection(view) : '', task].filter(Boolean).join('\n\n')
  // Some servers that speak the OpenAI protocol take only one system message.
  if (provider !== 'anthropic') return [fixed, second].filter(Boolean).join('\n\n')
  return [
    { role: 'system', content: fixed, providerOptions: MARK },
    ...(second ? [{ role: 'system' as const, content: second }] : []),
  ]
}

/** The mark of the step before is taken away: a request can hold only four. */
export function markLast(provider: string, messages: ModelMessage[]): ModelMessage[] {
  if (provider !== 'anthropic') return messages
  return messages.map((m, i) => {
    const last = i === messages.length - 1
    if (!last && m.providerOptions !== MARK) return m
    return { ...m, providerOptions: last ? MARK : undefined }
  })
}
