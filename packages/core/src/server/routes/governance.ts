/**
 * Pure Out-of-Band Governance RPC Routes
 * (`/v1/plans/*`, `/v1/jobs/*`, `/v1/audit/verify`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { StorageAgentCore } from '../../index.js'
import { exportChangePlanAsIac } from '../../plans/iac-export.js'
import { readJson, sendJson } from './helpers.js'

export async function handleGovernanceRoutes(
  core: StorageAgentCore,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  method: string,
): Promise<boolean> {
  if (path === '/v1/plans' && method === 'GET') {
    sendJson(res, 200, { plans: core.plans.list() })
    return true
  }
  const planMatch =
    /^\/v1\/plans\/([^/]+)(?:\/(approve|reject|rollback|iac|verify|simulate))?$/.exec(path)
  if (planMatch) {
    const id = decodeURIComponent(planMatch[1]!)
    const action = planMatch[2]
    if (!action && method === 'GET') {
      const plan = core.plans.get(id)
      sendJson(res, plan ? 200 : 404, plan ? { plan } : { error: 'Not found' })
      return true
    }
    if (action === 'simulate' && method === 'POST') {
      sendJson(res, 200, { simulation: core.plans.simulateImpact(id) })
      return true
    }
    if (action === 'iac' && method === 'GET') {
      const plan = core.plans.get(id)
      if (!plan) {
        sendJson(res, 404, { error: 'Plan not found' })
        return true
      }
      const format =
        url.searchParams.get('format') === 'cloudformation' ? 'cloudformation' : 'terraform'
      sendJson(res, 200, exportChangePlanAsIac(plan, format))
      return true
    }
    if (action === 'approve' && method === 'POST') {
      const body = (await readJson(req)) as { approver?: string }
      const plan = await core.plans.approve(id, body.approver ?? 'operator')
      core.events.publish('plan_status', { planId: plan.id, status: plan.status })
      sendJson(res, 200, { plan })
      return true
    }
    if (action === 'reject' && method === 'POST') {
      const plan = core.plans.reject(id)
      core.events.publish('plan_status', { planId: plan.id, status: plan.status })
      sendJson(res, 200, { plan })
      return true
    }
    if (action === 'rollback' && method === 'POST') {
      const plan = await core.plans.rollback(id)
      core.events.publish('plan_status', { planId: plan.id, status: plan.status })
      sendJson(res, 200, { plan })
      return true
    }
    if (action === 'verify' && method === 'POST') {
      const plan = core.plans.get(id)
      if (!plan) {
        sendJson(res, 404, { error: 'Plan not found' })
        return true
      }
      sendJson(res, 200, {
        planId: plan.id,
        verified: plan.status === 'applied',
        status: plan.status,
      })
      return true
    }
  }

  if (path === '/v1/jobs' && method === 'GET') {
    sendJson(res, 200, { jobs: core.jobs.list() })
    return true
  }
  const jobMatch = /^\/v1\/jobs\/([^/]+)(?:\/(approve|cancel))?$/.exec(path)
  if (jobMatch) {
    const id = decodeURIComponent(jobMatch[1]!)
    const action = jobMatch[2]
    if (!action && method === 'GET') {
      const job = core.jobs.get(id)
      sendJson(res, job ? 200 : 404, job ? { job } : { error: 'Not found' })
      return true
    }
    if (action === 'approve' && method === 'POST') {
      const job = await core.jobs.approveAndRun(id)
      core.events.publish('job_progress', { jobId: job.id, status: job.status })
      sendJson(res, 200, { job })
      return true
    }
    if (action === 'cancel' && method === 'POST') {
      const job = core.jobs.cancel(id)
      core.events.publish('job_progress', { jobId: job.id, status: job.status })
      sendJson(res, 200, { job })
      return true
    }
  }

  if (path === '/v1/audit/verify' && method === 'GET') {
    sendJson(res, 200, core.audit.verifyChain())
    return true
  }

  return false
}
