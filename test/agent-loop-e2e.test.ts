import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test'
import { afterEach, describe, expect, it } from 'vitest'
import type { ResolvedModel } from '../src/agent/model.js'
import {
  AgentActionCardSchema,
  AgentUiEffectSchema,
  SessionDetailResponseSchema,
  SseDonePayloadSchema,
} from '../src/contracts/api.js'
import { startWebServer } from '../src/web/server.js'

interface SseMessage {
  event: string
  data: Record<string, any>
}

const USAGE = {
  inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 18, text: 18, reasoning: 0 },
}

async function consumeSse(
  res: Response,
  onEvent?: (ev: SseMessage) => void | Promise<void>,
): Promise<SseMessage[]> {
  expect(res.status).toBe(200)
  expect(res.body).toBeTruthy()
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let curEvent = ''
  const events: SseMessage[] = []

  const processLine = async (rawLine: string) => {
    const line = rawLine.trimEnd()
    if (!line) {
      curEvent = ''
      return
    }
    if (line.startsWith('event:')) {
      curEvent = line.slice(6).trim()
      return
    }
    if (!line.startsWith('data:')) return
    const data = JSON.parse(line.slice(5).trim() || '{}') as Record<string, any>
    const msg: SseMessage = { event: curEvent, data }
    events.push(msg)
    if (onEvent) await onEvent(msg)
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop() || ''
    for (const l of lines) await processLine(l)
  }
  buf += dec.decode()
  if (buf.trim()) {
    for (const l of buf.split('\n')) await processLine(l)
  }
  return events
}

describe('Layer 4: Full-Loop Agent Runtime, SSE Stream, Mid-Turn Steer, Approval & Replay', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  async function bootWithMockModel(
    doStream: ConstructorParameters<typeof MockLanguageModelV4>[0]['doStream'],
  ) {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-loop-e2e-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome

    const mock = new MockLanguageModelV4({ doStream })
    const testModel: ResolvedModel = {
      provider: 'openai',
      modelId: 'mock-v4',
      spec: 'openai/mock-v4',
      model: mock as unknown as ResolvedModel['model'],
    }
    const srv = await startWebServer({
      cwd: process.cwd(),
      mode: 'default',
      port: 0,
      token: 'agent-e2e-token',
      testModel,
    })

    cleanups.push(async () => {
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    })

    const apiFetch = (path: string, init?: RequestInit) =>
      fetch(`${srv.url}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${srv.token}`,
          'content-type': 'application/json',
          ...(init?.headers ?? {}),
        },
      })

    return { srv, apiFetch, mock }
  }

  it('executes multi-step tools -> emits validated Action Cards -> persists JSONL -> deterministically replays via GET /api/sessions/:id', async () => {
    let step = 0
    const { apiFetch } = await bootWithMockModel(async () => {
      step++
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'call_space_e2e',
                toolName: 'inspect_storage',
                input: JSON.stringify({
                  operation: 'space_analytics',
                  profile: 'sandbox',
                  target: 's3://prod-datalake/',
                  params: { mode: 'quick' },
                }),
              },
              {
                type: 'tool-call',
                toolCallId: 'call_sql_e2e',
                toolName: 'inspect_storage',
                input: JSON.stringify({
                  operation: 'sql_query',
                  profile: 'sandbox',
                  target: 's3://prod-datalake/events/dt=2026-12-25/part-00000.parquet',
                  params: { sql: 'SELECT * FROM data LIMIT 3' },
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage: USAGE,
              },
            ],
          }),
        }
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'txt1' },
            { type: 'text-delta', id: 'txt1', delta: 'Analyzed prod-datalake successfully.' },
            { type: 'text-end', id: 'txt1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: USAGE },
          ],
        }),
      }
    })

    const res = await apiFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'Analyze prod-datalake space and query sample events',
        workbenchContext: {
          conn: 'sandbox',
          bucket: 'prod-datalake',
          prefix: '',
          activeTab: 'files',
        },
      }),
    })
    const events = await consumeSse(res)

    const sessionEv = events.find((e) => e.event === 'session')
    expect(sessionEv?.data.sessionId).toBeTruthy()
    const sessionId = String(sessionEv!.data.sessionId)

    const cardEvents = events.filter((e) => e.event === 'action_card')
    expect(cardEvents.length).toBe(2)
    for (const ce of cardEvents) {
      const parsed = AgentActionCardSchema.parse(ce.data.card)
      if (parsed.kind === 'insight_summary') {
        expect(parsed.connectionId).toBe('sandbox')
        // Regression guard for Codex P2 #3: real scannedObjects > 0, never "0"
        const objMetric = parsed.metrics.find((m) => m.label === 'Objects' || m.label === 'Sampled')
        expect(objMetric?.value).not.toBe('0')
      }
    }

    const doneEv = events.find((e) => e.event === 'done')
    const parsedDone = SseDonePayloadSchema.parse(doneEv?.data)
    expect(parsedDone.answer).toContain('Analyzed prod-datalake successfully.')
    expect(parsedDone.aborted).toBe(false)

    // Deterministic session replay via GET /api/sessions/:id
    const replayRes = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'GET',
    })
    expect(replayRes.status).toBe(200)
    const replay = SessionDetailResponseSchema.parse(await replayRes.json())
    expect(replay.cardsByCallId.call_space_e2e).toHaveLength(1)
    expect(replay.cardsByCallId.call_sql_e2e).toHaveLength(1)
  })

  it('delivers Mid-Turn Steer into step 2, preserves final-step unconsumedSteers on SSE done, and returns HTTP 409 on idle steerOnly', async () => {
    let step = 0
    const seenPrompts: string[] = []
    let releaseStep1!: () => void
    const step1Hold = new Promise<void>((r) => {
      releaseStep1 = r
    })

    const { apiFetch } = await bootWithMockModel(async (options) => {
      step++
      seenPrompts.push(JSON.stringify(options.prompt))
      if (step === 1) {
        return {
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({
                type: 'tool-call',
                toolCallId: 'call_lh_steer',
                toolName: 'inspect_storage',
                input: JSON.stringify({
                  operation: 'lakehouse',
                  profile: 'sandbox',
                  target: 's3://prod-datalake/',
                }),
              })
              await step1Hold
              controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage: USAGE,
              })
              controller.close()
            },
          }),
        }
      }
      // Step 2: hold briefly so a final-step steer arrives after prepareStep already ran
      return {
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: 'text-start', id: 't2' })
            controller.enqueue({ type: 'text-delta', id: 't2', delta: 'Final answer with steer.' })
            await new Promise((r) => setTimeout(r, 120))
            controller.enqueue({ type: 'text-end', id: 't2' })
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: USAGE,
            })
            controller.close()
          },
        }),
      }
    })

    let capturedSid = ''
    let sentFinalSteer = false
    const res = await apiFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Inspect lakehouse tables' }),
    })

    const events = await consumeSse(res, async (ev) => {
      if (ev.event === 'session' && ev.data.sessionId) {
        capturedSid = String(ev.data.sessionId)
        // Inject mid-loop steer BEFORE step 1 finishes so step 2 consumes it!
        const steerRes = await apiFetch('/api/chat', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: capturedSid,
            prompt: 'Focus on Lance blob columns',
            steerOnly: true,
          }),
        })
        expect(steerRes.status).toBe(202)
        expect((await steerRes.json()).steered).toBe(true)
        releaseStep1()
      }
      if (ev.event === 'text' && !sentFinalSteer && capturedSid) {
        sentFinalSteer = true
        // Inject a steer during the FINAL model step (after last prepareStep) -> MUST surface in done.unconsumedSteers!
        const lateSteerRes = await apiFetch('/api/chat', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: capturedSid,
            prompt: 'Also check bucket lifecycle rules',
            steerOnly: true,
          }),
        })
        expect(lateSteerRes.status).toBe(202)
      }
    })

    // 1. Mid-loop steer MUST have been injected into step 2's prompt
    expect(seenPrompts[1]).toContain('Focus on Lance blob columns')

    // 2. Final-step unconsumed steer MUST be returned on SSE done event (Codex P2 #1!)
    const doneEv = events.find((e) => e.event === 'done')
    const parsedDone = SseDonePayloadSchema.parse(doneEv?.data)
    expect(parsedDone.unconsumedSteers).toEqual(['Also check bucket lifecycle rules'])

    // 3. Idle session steerOnly MUST return HTTP 409 (never start a rogue turn)
    const idleSteerRes = await apiFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: capturedSid,
        prompt: 'Too late steer',
        steerOnly: true,
      }),
    })
    expect(idleSteerRes.status).toBe(409)
  })

  it('enforces Mode-2 approval gate on propose_bucket_change, emits ui_effect refresh_views, and emits applied safe_fix Action Card', async () => {
    let step = 0
    const { apiFetch } = await bootWithMockModel(async () => {
      step++
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'call_fix_1',
                toolName: 'propose_bucket_change',
                input: JSON.stringify({
                  profile: 'sandbox',
                  bucket: 'prod-datalake',
                  safe_fix_action: 'enable_encryption_aes256',
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage: USAGE,
              },
            ],
          }),
        }
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't_fix' },
            { type: 'text-delta', id: 't_fix', delta: 'Enabled AES256 encryption.' },
            { type: 'text-end', id: 't_fix' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: USAGE },
          ],
        }),
      }
    })

    const res = await apiFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Enable AES256 on prod-datalake' }),
    })

    let sawApproval = false
    const events = await consumeSse(res, async (ev) => {
      if (ev.event === 'approval_request' && ev.data.id) {
        sawApproval = true
        const approveRes = await apiFetch('/api/approve', {
          method: 'POST',
          body: JSON.stringify({ id: ev.data.id, decision: 'allow-once' }),
        })
        expect(approveRes.status).toBe(200)
      }
    })

    expect(sawApproval).toBe(true)

    const uiEffects = events.filter((e) => e.event === 'ui_effect')
    expect(uiEffects.length).toBeGreaterThanOrEqual(1)
    const parsedEffect = AgentUiEffectSchema.parse(uiEffects[0]!.data.effect)
    expect(parsedEffect.kind).toBe('refresh_views')

    const fixCards = events
      .filter((e) => e.event === 'action_card')
      .map((e) => AgentActionCardSchema.parse(e.data.card))
      .filter((c) => c.kind === 'safe_fix')
    expect(fixCards).toHaveLength(1)
    let appliedSnapId = ''
    if (fixCards[0]?.kind === 'safe_fix') {
      expect(fixCards[0].applied).toBe(true)
      expect(fixCards[0].snapshotId).toBeTruthy()
      appliedSnapId = fixCards[0].snapshotId!
    }

    // Regression for Codex P2: rollback_snapshot_id + export_terraform_only: true MUST preview
    // without triggering approval_request or rolling back the live bucket!
    let previewStep = 0
    const { apiFetch: previewFetch } = await bootWithMockModel(async () => {
      previewStep++
      if (previewStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'call_rb_preview',
                toolName: 'propose_bucket_change',
                input: JSON.stringify({
                  profile: 'sandbox',
                  rollback_snapshot_id: appliedSnapId,
                  export_terraform_only: true,
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage: USAGE,
              },
            ],
          }),
        }
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't_rb' },
            { type: 'text-delta', id: 't_rb', delta: 'Rollback preview ready.' },
            { type: 'text-end', id: 't_rb' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: USAGE },
          ],
        }),
      }
    })
    // Ensure snapshot exists in the same SAGENT_HOME by using the first server's home via apiFetch:
    // Run preview against the first server isn't possible with a new mock, so check tool_end directly on previewFetch
    // Note: previewFetch uses a fresh SAGENT_HOME, so create a snapshot first in that same home via /api/ops/fix/preview
    const snapRes = await previewFetch('/api/ops/fix/preview', {
      method: 'POST',
      body: JSON.stringify({
        conn: 'sandbox',
        bucket: 'prod-datalake',
        actionId: 'enable_bpa',
      }),
    })
    expect(snapRes.status).toBe(200)
    const snapJson = (await snapRes.json()) as { id?: string; snapshot?: { id: string } }
    appliedSnapId = snapJson.id || snapJson.snapshot?.id || ''
    expect(appliedSnapId).toBeTruthy()

    const rbRes = await previewFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Preview rollback HCL only' }),
    })
    const rbEvents = await consumeSse(rbRes)
    expect(rbEvents.some((e) => e.event === 'approval_request')).toBe(false)
    expect(rbEvents.some((e) => e.event === 'ui_effect')).toBe(false)
    const rbToolEnd = rbEvents.find(
      (e) => e.event === 'tool_end' && e.data.callId === 'call_rb_preview',
    )
    expect(rbToolEnd?.data.ok).toBe(true)
    const rbSid = String(rbEvents.find((e) => e.event === 'session')?.data.sessionId || '')
    const rbSessRes = await previewFetch(`/api/sessions/${encodeURIComponent(rbSid)}`, {
      method: 'GET',
    })
    const rbSessText = await rbSessRes.text()
    expect(rbSessText).toContain('rollback-preview')
    expect(rbSessText).toContain('\\"previewOnly\\": true')
    expect(rbSessText).toContain('restoreTargetState')
    expect(rbSessText).toContain('block_public_policy     = false')
    expect(rbSessText).toContain('restrict_public_buckets = false')
    expect(rbSessText).not.toContain('block_public_policy     = true')

    // Regression for Codex P2: abort_stale_multiparts MUST be classified as risk='destructive'
    let mpuStep = 0
    const { apiFetch: mpuFetch } = await bootWithMockModel(async () => {
      mpuStep++
      if (mpuStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'call_mpu_abort',
                toolName: 'propose_bucket_change',
                input: JSON.stringify({
                  profile: 'sandbox',
                  bucket: 'prod-datalake',
                  safe_fix_action: 'abort_stale_multiparts',
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage: USAGE,
              },
            ],
          }),
        }
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't_mpu' },
            { type: 'text-delta', id: 't_mpu', delta: 'Aborted stale uploads.' },
            { type: 'text-end', id: 't_mpu' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: USAGE },
          ],
        }),
      }
    })

    let observedRisk = ''
    const mpuRes = await mpuFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Abort stale multipart uploads on prod-datalake' }),
    })
    await consumeSse(mpuRes, async (ev) => {
      if (ev.event === 'approval_request' && ev.data.id) {
        observedRisk = String(ev.data.risk || '')
        await mpuFetch('/api/approve', {
          method: 'POST',
          body: JSON.stringify({ id: ev.data.id, decision: 'deny' }),
        })
      }
    })
    expect(observedRisk).toBe('destructive')
  })
})
