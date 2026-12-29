import type { ModelMessage } from 'ai'
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test'
import type { ResolvedModel } from '../../src/agent/model.js'

type Call = { tool: string; input?: unknown; id?: string }
/** What the scripted model does in one step. */
export type Step = { text?: string; calls?: Call[]; finish?: string; error?: Error }

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
}

/** A model that follows a script. `seen` holds the prompt of every step. */
export function scriptedModel(
  next: Step[] | ((n: number, prompt: ModelMessage[]) => Step | Promise<Step>),
  summary = 'summary',
) {
  const seen: ModelMessage[][] = []
  const summarised: string[] = []
  let ids = 0
  const mock = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      summarised.push(JSON.stringify(prompt))
      return {
        content: [{ type: 'text', text: summary }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage,
        warnings: [],
      }
    },
    doStream: async ({ prompt }) => {
      seen.push(prompt as unknown as ModelMessage[])
      const n = seen.length - 1
      const step = Array.isArray(next)
        ? (next[n] ?? { text: 'done' })
        : await next(n, prompt as unknown as ModelMessage[])
      if (step.error) throw step.error
      const reason = step.finish ?? (step.calls ? 'tool-calls' : 'stop')
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            ...(step.text
              ? [
                  { type: 'text-start', id: 't' },
                  { type: 'text-delta', id: 't', delta: step.text },
                  { type: 'text-end', id: 't' },
                ]
              : []),
            ...(step.calls ?? []).map((c) => ({
              type: 'tool-call',
              toolCallId: c.id ?? `call_${ids++}`,
              toolName: c.tool,
              input: JSON.stringify(c.input ?? {}),
            })),
            { type: 'finish', finishReason: { unified: reason, raw: reason }, usage },
          ] as never[],
        }),
      }
    },
  })
  const model: ResolvedModel = {
    provider: 'openai',
    modelId: 'scripted',
    spec: 'openai/scripted',
    model: mock as unknown as ResolvedModel['model'],
  }
  return { model, seen, summarised }
}
