/**
 * Modular Agent Runtime RPC Routes (`/v1/sessions/*`, `/v1/evidence/*`, `/v1/skills`, `/v1/mcp/*`, `/v1/settings/llm`, `/v1/memory`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { StorageAgentCore } from '../../core.js'
import type { LlmSettingsInput } from '../../kernel/llm-settings.js'
import type { MemoryCategory, UpsertMemoryInput } from '../../kernel/memory.js'
import { createLlmClient, type LlmModelConfig } from '../../kernel/providers.js'
import type { AddMcpServerInput } from '../../mcp/client.js'
import { readJson, sendJson } from './helpers.js'

export interface RouteContext {
  core: StorageAgentCore
  req: IncomingMessage
  res: ServerResponse
  url: URL
  path: string
  method: string
  defaultModel?: () => LlmModelConfig | null
}

/** Returns true if the request was handled. */
export async function handleAgentRoutes(ctx: RouteContext): Promise<boolean> {
  const { core, req, res, url, path, method } = ctx

  // Vault-sealed LLM Config Center (with ordered failover models & real thinking)
  if (path === '/v1/settings/llm' && method === 'GET') {
    sendJson(res, 200, { settings: core.llmSettings.getSummary() })
    return true
  }
  if (path === '/v1/settings/llm' && method === 'POST') {
    const body = (await readJson(req)) as LlmSettingsInput
    sendJson(res, 200, { settings: core.llmSettings.save(body) })
    return true
  }
  if (path === '/v1/settings/llm' && method === 'DELETE') {
    core.llmSettings.clear()
    sendJson(res, 200, { settings: core.llmSettings.getSummary() })
    return true
  }
  if (path === '/v1/settings/llm/test' && method === 'POST') {
    const body = (await readJson(req)) as LlmSettingsInput | Record<string, never>
    const hasOverride = Boolean(
      (body as LlmSettingsInput)?.provider && (body as LlmSettingsInput)?.modelId,
    )
    sendJson(
      res,
      200,
      await core.llmSettings.testConnection(hasOverride ? (body as LlmSettingsInput) : undefined),
    )
    return true
  }

  // Topology Memory & Compliance Exemptions
  if (path === '/v1/memory' && method === 'GET') {
    const bucket = url.searchParams.get('bucket') || undefined
    const category = (url.searchParams.get('category') || undefined) as MemoryCategory | undefined
    sendJson(res, 200, { items: core.memory.list({ bucket, category }) })
    return true
  }
  if (path === '/v1/memory' && method === 'POST') {
    const body = (await readJson(req)) as UpsertMemoryInput
    sendJson(res, 201, { item: core.memory.upsert(body) })
    return true
  }
  const memDelMatch = /^\/v1\/memory\/([^/]+)$/.exec(path)
  if (memDelMatch && method === 'DELETE') {
    sendJson(res, 200, { deleted: core.memory.remove(decodeURIComponent(memDelMatch[1]!)) })
    return true
  }

  // Evidence Drawer (`#ev-<callId>`)
  const evMatch = /^\/v1\/evidence\/([^/]+)\/([^/]+)$/.exec(path)
  if (evMatch && method === 'GET') {
    const sessionId = decodeURIComponent(evMatch[1]!)
    const callId = decodeURIComponent(evMatch[2]!)
    const offset = Number(url.searchParams.get('offset') ?? 0) || 0
    const length = Math.min(Number(url.searchParams.get('length') ?? 32_000) || 32_000, 128_000)
    sendJson(res, 200, {
      sessionId,
      callId,
      ...core.artifacts.readEvidence(sessionId, callId, offset, length),
    })
    return true
  }

  // Playbooks, Living Custom Skills & Workspace
  if (path === '/v1/playbooks' && method === 'GET') {
    sendJson(res, 200, {
      playbooks: core.playbooks
        .list()
        .map((p) => ({ name: p.name, description: p.description, source: p.source })),
    })
    return true
  }
  if (path === '/v1/skills' && method === 'GET') {
    sendJson(res, 200, { skills: core.playbooks.list() })
    return true
  }
  if (path === '/v1/skills' && method === 'POST') {
    const body = (await readJson(req)) as { name?: string; description?: string; body?: string }
    if (!body.name?.trim() || !body.body?.trim()) {
      sendJson(res, 400, { error: 'name and body are required.' })
      return true
    }
    sendJson(res, 201, {
      skill: core.playbooks.saveUserSkill(body.name, body.description ?? body.name, body.body),
    })
    return true
  }
  const skillDelMatch = /^\/v1\/skills\/([^/]+)$/.exec(path)
  if (skillDelMatch && method === 'DELETE') {
    sendJson(res, 200, {
      deleted: core.playbooks.deleteUserSkill(decodeURIComponent(skillDelMatch[1]!)),
    })
    return true
  }
  if (path === '/v1/workspace' && method === 'GET') {
    sendJson(res, 200, { files: core.artifacts.list(url.searchParams.get('path') ?? '') })
    return true
  }

  // Policy-Scoped External MCP Servers
  if (path === '/v1/mcp/servers' && method === 'GET') {
    sendJson(res, 200, {
      servers: core.mcpClient.listServers(),
      activeTools: core.mcpClient.getAgentTools().map((t) => ({
        name: t.name,
        description: t.schema.description,
        readOnly: t.readOnly,
      })),
    })
    return true
  }
  if (path === '/v1/mcp/servers' && method === 'POST') {
    const body = (await readJson(req)) as AddMcpServerInput & { autoSync?: boolean }
    const serverCfg = core.mcpClient.addServer(body)
    if (body.autoSync) {
      const synced = await core.mcpClient.syncServer(serverCfg.id)
      core.kernel.setExternalTools(core.mcpClient.getAgentTools())
      sendJson(res, 201, { server: synced.server, tools: synced.tools })
      return true
    }
    sendJson(res, 201, { server: serverCfg })
    return true
  }
  if (path === '/v1/mcp/sync' && method === 'POST') {
    sendJson(res, 200, await core.syncExternalMcpTools())
    return true
  }
  const mcpSyncMatch = /^\/v1\/mcp\/servers\/([^/]+)\/sync$/.exec(path)
  if (mcpSyncMatch && method === 'POST') {
    const resSync = await core.mcpClient.syncServer(decodeURIComponent(mcpSyncMatch[1]!))
    core.kernel.setExternalTools(core.mcpClient.getAgentTools())
    sendJson(res, 200, resSync)
    return true
  }
  const mcpDelMatch = /^\/v1\/mcp\/servers\/([^/]+)$/.exec(path)
  if (mcpDelMatch && method === 'DELETE') {
    const deleted = core.mcpClient.removeServer(decodeURIComponent(mcpDelMatch[1]!))
    core.kernel.setExternalTools(core.mcpClient.getAgentTools())
    sendJson(res, 200, { deleted })
    return true
  }

  // Sessions, Search, Postmortem, /learn Skill Distillation, Cancel/Steer/Fork/Traces & Turns SSE
  if (path === '/v1/sessions' && method === 'GET') {
    sendJson(res, 200, { sessions: core.kernel.listSessions() })
    return true
  }
  if (path === '/v1/sessions/search' && method === 'GET') {
    const q = url.searchParams.get('q') || ''
    const limit = Number(url.searchParams.get('limit') ?? 20) || 20
    sendJson(res, 200, { results: core.kernel.searchSessions(q, limit) })
    return true
  }
  if (path === '/v1/sessions' && method === 'POST') {
    const body = (await readJson(req)) as { title?: string }
    const session = core.kernel.createSession(body.title)
    core.events.publish('session_update', {
      action: 'created',
      sessionId: session.id,
      title: session.title,
    })
    sendJson(res, 201, { session })
    return true
  }
  const sessionDelMatch = /^\/v1\/sessions\/([^/]+)$/.exec(path)
  if (sessionDelMatch && method === 'DELETE') {
    const id = decodeURIComponent(sessionDelMatch[1]!)
    core.kernel.deleteSession(id)
    core.events.publish('session_update', { action: 'deleted', sessionId: id })
    sendJson(res, 200, { deleted: true })
    return true
  }
  const msgMatch = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(path)
  if (msgMatch && method === 'GET') {
    sendJson(res, 200, { messages: core.kernel.getMessages(decodeURIComponent(msgMatch[1]!)) })
    return true
  }
  const postmortemMatch = /^\/v1\/sessions\/([^/]+)\/postmortem$/.exec(path)
  if (postmortemMatch && method === 'GET') {
    const sessionId = decodeURIComponent(postmortemMatch[1]!)
    const relatedPlans = core.plans
      .list()
      .filter((p) => p.sessionId === sessionId)
      .map((p) => ({ id: p.id, title: p.title, status: p.status, stepsCount: p.steps.length }))
    const relatedJobs = core.jobs
      .list()
      .filter((j) => j.sessionId === sessionId)
      .map((j) => ({
        id: j.id,
        kind: j.kind,
        bucket: String(j.spec.bucket ?? j.spec.sourceBucket ?? ''),
        status: j.status,
      }))
    sendJson(
      res,
      200,
      core.kernel.generatePostmortem(sessionId, { plans: relatedPlans, jobs: relatedJobs }),
    )
    return true
  }
  const learnMatch = /^\/v1\/sessions\/([^/]+)\/learn$/.exec(path)
  if (learnMatch && method === 'POST') {
    const sessionId = decodeURIComponent(learnMatch[1]!)
    const body = (await readJson(req)) as { name?: string; useLlm?: boolean }
    const clients = body.useLlm ? core.llmSettings.resolveClients() : null
    const skill = await core.kernel.distillSkillFromSession(sessionId, {
      name: body.name,
      llm: clients?.fast ?? clients?.primary,
    })
    sendJson(res, 201, { skill })
    return true
  }
  const cancelMatch = /^\/v1\/sessions\/([^/]+)\/cancel$/.exec(path)
  if (cancelMatch && method === 'POST') {
    const body = (await readJson(req)) as { reason?: string }
    sendJson(res, 200, {
      cancelled: core.kernel.cancelTurn(decodeURIComponent(cancelMatch[1]!), body.reason),
    })
    return true
  }
  const steerMatch = /^\/v1\/sessions\/([^/]+)\/steer$/.exec(path)
  if (steerMatch && method === 'POST') {
    const body = (await readJson(req)) as { note?: string }
    if (!body.note?.trim()) {
      sendJson(res, 400, { error: 'note is required.' })
      return true
    }
    sendJson(res, 200, {
      queued: core.kernel.steerTurn(decodeURIComponent(steerMatch[1]!), body.note),
    })
    return true
  }
  const forkMatch = /^\/v1\/sessions\/([^/]+)\/fork$/.exec(path)
  if (forkMatch && method === 'POST') {
    const sessionId = decodeURIComponent(forkMatch[1]!)
    const body = (await readJson(req)) as { upToMessageIndex?: number; title?: string }
    const session = core.kernel.forkSession(sessionId, body)
    core.events.publish('session_update', {
      action: 'forked',
      sessionId: session.id,
      parentSessionId: sessionId,
    })
    sendJson(res, 201, { session })
    return true
  }
  const tracesMatch = /^\/v1\/sessions\/([^/]+)\/traces$/.exec(path)
  if (tracesMatch && method === 'GET') {
    const sessionId = decodeURIComponent(tracesMatch[1]!)
    sendJson(
      res,
      200,
      url.searchParams.get('format') === 'otel'
        ? core.telemetry.exportOtelJson(sessionId)
        : { spans: core.telemetry.listBySession(sessionId) },
    )
    return true
  }
  const turnMatch = /^\/v1\/sessions\/([^/]+)\/turns$/.exec(path)
  if (turnMatch && method === 'POST') {
    const sessionId = decodeURIComponent(turnMatch[1]!)
    const body = (await readJson(req)) as { prompt: string; model?: LlmModelConfig }
    const vaultClients = body.model ? null : core.llmSettings.resolveClients()
    const modelCfg = body.model ?? vaultClients?.config ?? ctx.defaultModel?.()
    if (!modelCfg) {
      sendJson(res, 400, {
        error:
          'No LLM model configured. Configure one in Settings or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY.',
      })
      return true
    }
    const primaryLlm = body.model
      ? createLlmClient(body.model)
      : (vaultClients?.primary ?? createLlmClient(modelCfg))
    const fastLlm = body.model ? undefined : vaultClients?.fast

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const ac = new AbortController()
    req.on('close', () => ac.abort())
    try {
      const result = await core.kernel.runTurn({
        sessionId,
        prompt: body.prompt,
        llm: primaryLlm,
        fastLlm,
        contextWindow: modelCfg.contextWindow,
        signal: ac.signal,
        emit: (event) => {
          res.write(`data: ${JSON.stringify(event)}\n\n`)
        },
      })
      res.write(`event: done\ndata: ${JSON.stringify(result)}\n\n`)
    } catch (err) {
      res.write(
        `event: error\ndata: ${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n\n`,
      )
    } finally {
      res.end()
    }
    return true
  }

  return false
}
