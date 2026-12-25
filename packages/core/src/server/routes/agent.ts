/**
 * Pure Agent Runtime RPC Routes
 * (`/v1/sessions/*`, `/v1/evidence/*`, `/v1/skills`, `/v1/mcp/servers`, `/v1/settings/llm`, `/v1/workspace`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { StorageAgentCore } from '../../index.js'
import type { LlmSettingsInput } from '../../kernel/llm-settings.js'
import { createLlmClient, type LlmModelConfig } from '../../kernel/providers.js'
import type { AddMcpServerInput } from '../../mcp/client.js'
import { readJson, sendJson } from './helpers.js'

export async function handleAgentRoutes(
  core: StorageAgentCore,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  method: string,
  defaultModel?: LlmModelConfig,
): Promise<boolean> {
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

  const evMatch = /^\/v1\/evidence\/([^/]+)\/([^/]+)$/.exec(path)
  if (evMatch && method === 'GET') {
    const sessionId = decodeURIComponent(evMatch[1]!)
    const callId = decodeURIComponent(evMatch[2]!)
    const rawOffset = Number(url.searchParams.get('offset') ?? 0)
    const rawLength = Number(url.searchParams.get('length') ?? 64_000)
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const length = Number.isFinite(rawLength)
      ? Math.max(1, Math.min(Math.trunc(rawLength), 256_000))
      : 64_000
    sendJson(res, 200, {
      sessionId,
      callId,
      ...core.artifacts.readEvidence(sessionId, callId, offset, length),
    })
    return true
  }

  if (path === '/v1/skills' && method === 'GET') {
    sendJson(res, 200, { skills: core.playbooks.list() })
    return true
  }
  if (path === '/v1/skills' && method === 'POST') {
    const body = (await readJson(req)) as { name?: string; description?: string; body?: string }
    const saved = core.playbooks.saveUserSkill(
      String(body.name ?? ''),
      String(body.description ?? ''),
      String(body.body ?? ''),
    )
    sendJson(res, 201, { skill: saved })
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
    sendJson(res, 200, { files: core.artifacts.list() })
    return true
  }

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
  const mcpDelMatch = /^\/v1\/mcp\/servers\/([^/]+)$/.exec(path)
  if (mcpDelMatch && method === 'DELETE') {
    const deleted = core.mcpClient.removeServer(decodeURIComponent(mcpDelMatch[1]!))
    core.kernel.setExternalTools(core.mcpClient.getAgentTools())
    sendJson(res, 200, { deleted })
    return true
  }

  if (path === '/v1/sessions' && method === 'GET') {
    sendJson(res, 200, { sessions: core.kernel.listSessions(50) })
    return true
  }
  if (path === '/v1/sessions' && method === 'POST') {
    const body = (await readJson(req)) as { title?: string }
    const session = core.kernel.createSession(body.title ?? 'New Thread')
    sendJson(res, 201, { session })
    return true
  }
  const sessionDelMatch = /^\/v1\/sessions\/([^/]+)$/.exec(path)
  if (sessionDelMatch && method === 'DELETE') {
    const sid = decodeURIComponent(sessionDelMatch[1]!)
    const existed = Boolean(core.kernel.getSession(sid))
    core.kernel.deleteSession(sid)
    sendJson(res, 200, { deleted: existed })
    return true
  }
  const msgMatch = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(path)
  if (msgMatch && method === 'GET') {
    const sessionId = decodeURIComponent(msgMatch[1]!)
    sendJson(res, 200, {
      messages: core.kernel.getMessages(sessionId),
      views: core.kernel.getSessionViews(sessionId),
    })
    return true
  }
  const postmortemMatch = /^\/v1\/sessions\/([^/]+)\/postmortem$/.exec(path)
  if (postmortemMatch && method === 'GET') {
    const sessionId = decodeURIComponent(postmortemMatch[1]!)
    const plans = core.plans
      .list()
      .filter((p) => p.sessionId === sessionId)
      .map((p) => ({ id: p.id, title: p.title, status: p.status, stepsCount: p.steps.length }))
    const jobs = core.jobs
      .list()
      .filter((j) => j.sessionId === sessionId)
      .map((j) => ({
        id: j.id,
        kind: j.kind,
        status: j.status,
        bucket: String(j.spec.bucket ?? j.title),
      }))
    sendJson(res, 200, core.kernel.generatePostmortem(sessionId, { plans, jobs }))
    return true
  }
  const learnMatch = /^\/v1\/sessions\/([^/]+)\/learn$/.exec(path)
  if (learnMatch && method === 'POST') {
    const sessionId = decodeURIComponent(learnMatch[1]!)
    const body = (await readJson(req)) as { name?: string }
    const resolved = core.llmSettings.resolveClients()
    const skill = await core.kernel.distillSkillFromSession(sessionId, {
      name: body.name,
      llm: resolved?.fast ?? resolved?.primary,
    })
    core.events.publish('session_update', {
      sessionId,
      action: 'skill_learned',
      name: skill.name,
      evolved: skill.evolved,
    })
    sendJson(res, 201, { skill })
    return true
  }
  const cancelMatch = /^\/v1\/sessions\/([^/]+)\/cancel$/.exec(path)
  if (cancelMatch && method === 'POST') {
    sendJson(res, 200, { cancelled: core.kernel.cancelTurn(decodeURIComponent(cancelMatch[1]!)) })
    return true
  }
  const steerMatch = /^\/v1\/sessions\/([^/]+)\/steer$/.exec(path)
  if (steerMatch && method === 'POST') {
    const body = (await readJson(req)) as { note?: string }
    sendJson(res, 200, {
      queued: core.kernel.steerTurn(decodeURIComponent(steerMatch[1]!), String(body.note ?? '')),
    })
    return true
  }
  const forkMatch = /^\/v1\/sessions\/([^/]+)\/fork$/.exec(path)
  if (forkMatch && method === 'POST') {
    const body = (await readJson(req)) as { title?: string }
    sendJson(res, 201, {
      session: core.kernel.forkSession(decodeURIComponent(forkMatch[1]!), { title: body.title }),
    })
    return true
  }
  const turnMatch = /^\/v1\/sessions\/([^/]+)\/turns$/.exec(path)
  if (turnMatch && method === 'POST') {
    const sessionId = decodeURIComponent(turnMatch[1]!)
    const body = (await readJson(req)) as { prompt?: string; model?: LlmModelConfig }
    if (!body.prompt) {
      sendJson(res, 400, { error: 'prompt is required' })
      return true
    }
    const storedClients = core.llmSettings.resolveClients()
    const llm = body.model
      ? createLlmClient(body.model)
      : (storedClients?.primary ?? (defaultModel ? createLlmClient(defaultModel) : null))
    const fastLlm = storedClients?.fast
    if (!llm) {
      sendJson(res, 400, {
        error: 'No LLM model configured. Connect one in Settings or run `sagent config llm`.',
      })
      return true
    }
    if (core.kernel.isTurnActive(sessionId)) {
      sendJson(res, 409, {
        error: 'A turn is already active for this session. Wait, steer, or cancel it first.',
      })
      return true
    }
    if (res.destroyed || res.writableEnded) return true
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const disconnectCtrl = new AbortController()
    const onDisconnect = () => disconnectCtrl.abort(new Error('Client disconnected'))
    res.once('close', onDisconnect)
    res.once('error', onDisconnect)
    const writeEvent = (ev: unknown) => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(`data: ${JSON.stringify(ev)}\n\n`)
        } catch {
          onDisconnect()
        }
      }
    }
    try {
      const result = await core.kernel.runTurn({
        sessionId,
        prompt: body.prompt,
        llm,
        fastLlm,
        signal: disconnectCtrl.signal,
        emit: writeEvent,
      })
      writeEvent({ type: 'done', ...result })
    } catch (err) {
      writeEvent({ type: 'error', message: err instanceof Error ? err.message : String(err) })
    } finally {
      res.off('close', onDisconnect)
      res.off('error', onDisconnect)
      if (!res.writableEnded && !res.destroyed) res.end()
    }
    return true
  }

  return false
}
