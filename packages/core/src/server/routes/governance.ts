/**
 * Modular Governance, Watch Sentinel & Audit RPC Routes
 * (`/v1/plans/*`, `/v1/jobs/*`, `/v1/watches/*`, `/v1/alerts/*`, `/v1/watch-channels/*`, `/v1/audit*`).
 */
import { buildGitOpsPrBundle } from '../../plans/iac-export.js'
import type { CreateChannelInput, CreateWatchInput } from '../../watch/daemon.js'
import type { RouteContext } from './agent.js'
import { readJson, sendJson } from './helpers.js'

export async function handleGovernanceRoutes(ctx: RouteContext): Promise<boolean> {
  const { core, req, res, url, path, method } = ctx

  // L2 Change Plans
  if (path === '/v1/plans' && method === 'GET') {
    sendJson(res, 200, { plans: core.plans.list() })
    return true
  }
  const planMatch =
    /^\/v1\/plans\/([^/]+)(?:\/(approve|reject|rollback|iac|gitops|verify|simulate))?$/.exec(path)
  if (planMatch) {
    const id = decodeURIComponent(planMatch[1]!)
    const action = planMatch[2]
    if (!action && method === 'GET') {
      const plan = core.plans.get(id)
      sendJson(res, plan ? 200 : 404, plan ? { plan } : { error: 'Not found' })
      return true
    }
    if (action === 'simulate' && method === 'GET') {
      sendJson(res, 200, { simulation: core.plans.simulateImpact(id) })
      return true
    }
    if (action === 'iac' && method === 'GET') {
      const format =
        url.searchParams.get('format') === 'cloudformation' ? 'cloudformation' : 'terraform'
      sendJson(res, 200, await core.plans.exportIac(id, format))
      return true
    }
    if (action === 'gitops' && method === 'GET') {
      const plan = core.plans.get(id)
      if (!plan) {
        sendJson(res, 404, { error: 'Not found' })
        return true
      }
      const format =
        url.searchParams.get('format') === 'cloudformation' ? 'cloudformation' : 'terraform'
      sendJson(res, 200, buildGitOpsPrBundle(plan, format))
      return true
    }
    if (action === 'verify' && method === 'POST') {
      const plan = core.plans.get(id)
      if (!plan) {
        sendJson(res, 404, { error: 'Not found' })
        return true
      }
      const checks: Array<{
        stepIndex: number
        operation: string
        bucket: string
        verified: boolean
        observed: unknown
        note: string
      }> = []
      for (const step of plan.steps) {
        const bucket = String(step.input.Bucket ?? '')
        const opKey = `${step.service}:${step.operation}`
        try {
          if (opKey === 's3:PutPublicAccessBlock' && bucket) {
            const live = (await core.broker.read({
              accountId: plan.accountId,
              service: 's3',
              operation: 'GetPublicAccessBlock',
              input: { Bucket: bucket },
              sessionId: plan.sessionId,
              actor: 'user',
            })) as { PublicAccessBlockConfiguration?: Record<string, boolean> }
            const want = (step.input.PublicAccessBlockConfiguration ?? {}) as Record<
              string,
              boolean
            >
            const got = live.PublicAccessBlockConfiguration ?? {}
            const verified = Object.entries(want).every(([k, v]) => got[k] === v)
            checks.push({
              stepIndex: step.index,
              operation: opKey,
              bucket,
              verified,
              observed: got,
              note: verified
                ? 'Live PublicAccessBlock matches desired state.'
                : 'Live PublicAccessBlock differs.',
            })
          } else if (opKey === 's3:PutBucketVersioning' && bucket) {
            const live = (await core.broker.read({
              accountId: plan.accountId,
              service: 's3',
              operation: 'GetBucketVersioning',
              input: { Bucket: bucket },
              sessionId: plan.sessionId,
              actor: 'user',
            })) as { Status?: string }
            const want = (step.input.VersioningConfiguration as { Status?: string })?.Status
            const verified = !want || live.Status === want
            checks.push({
              stepIndex: step.index,
              operation: opKey,
              bucket,
              verified,
              observed: live,
              note: verified
                ? `Versioning status is ${live.Status}.`
                : `Expected ${want}, got ${live.Status}.`,
            })
          } else {
            checks.push({
              stepIndex: step.index,
              operation: opKey,
              bucket,
              verified: step.status === 'applied',
              observed: step.result ?? null,
              note: `Step status is ${step.status}.`,
            })
          }
        } catch (err) {
          checks.push({
            stepIndex: step.index,
            operation: opKey,
            bucket,
            verified: false,
            observed: null,
            note: err instanceof Error ? err.message : String(err),
          })
        }
      }
      sendJson(res, 200, { planId: plan.id, verified: checks.every((c) => c.verified), checks })
      return true
    }
    if (action === 'approve' && method === 'POST') {
      const body = (await readJson(req)) as { approver?: string }
      const plan = await core.plans.approve(id, body.approver)
      core.events.publish('plan_status', {
        planId: plan.id,
        status: plan.status,
        title: plan.title,
      })
      sendJson(res, 200, { plan })
      return true
    }
    if (action === 'reject' && method === 'POST') {
      const plan = core.plans.reject(id)
      core.events.publish('plan_status', {
        planId: plan.id,
        status: plan.status,
        title: plan.title,
      })
      sendJson(res, 200, { plan })
      return true
    }
    if (action === 'rollback' && method === 'POST') {
      const plan = await core.plans.rollback(id)
      core.events.publish('plan_status', {
        planId: plan.id,
        status: plan.status,
        title: plan.title,
      })
      sendJson(res, 200, { plan })
      return true
    }
  }

  // L3 Batch Jobs
  if (path === '/v1/jobs' && method === 'GET') {
    sendJson(res, 200, { jobs: core.jobs.list() })
    return true
  }
  const jobMatch = /^\/v1\/jobs\/([^/]+)(?:\/(approve|cancel|retry|dead-letters))?$/.exec(path)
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
      core.events.publish('job_progress', {
        jobId: job.id,
        status: job.status,
        kind: job.kind,
        succeeded: job.succeeded,
        failed: job.failed,
        processed: job.processed,
      })
      sendJson(res, 200, { job })
      return true
    }
    if (action === 'retry' && method === 'POST') {
      core.jobs.resetFailedForRetry(id)
      const job = await core.jobs.approveAndRun(id)
      core.events.publish('job_progress', {
        jobId: job.id,
        status: job.status,
        kind: job.kind,
        succeeded: job.succeeded,
        failed: job.failed,
        processed: job.processed,
      })
      sendJson(res, 200, { job })
      return true
    }
    if (action === 'cancel' && method === 'POST') {
      const job = core.jobs.cancel(id)
      core.events.publish('job_progress', { jobId: job.id, status: job.status, kind: job.kind })
      sendJson(res, 200, { job })
      return true
    }
    if (action === 'dead-letters' && method === 'GET') {
      sendJson(res, 200, { items: core.jobs.deadLetters(id) })
      return true
    }
  }

  // Watch Sentinel, Alerts & Signed Webhooks
  if (path === '/v1/watches' && method === 'GET') {
    sendJson(res, 200, { watches: core.watches.list() })
    return true
  }
  if (path === '/v1/watches' && method === 'POST') {
    const body = (await readJson(req)) as CreateWatchInput
    sendJson(res, 201, { watch: core.watches.create(body) })
    return true
  }
  const watchRunMatch = /^\/v1\/watches\/([^/]+)\/run$/.exec(path)
  if (watchRunMatch && method === 'POST') {
    sendJson(res, 200, {
      report: await core.watches.runOnce(decodeURIComponent(watchRunMatch[1]!)),
    })
    return true
  }
  const watchToggleMatch = /^\/v1\/watches\/([^/]+)\/toggle$/.exec(path)
  if (watchToggleMatch && method === 'POST') {
    const body = (await readJson(req)) as { enabled: boolean }
    sendJson(res, 200, {
      watch: core.watches.setEnabled(
        decodeURIComponent(watchToggleMatch[1]!),
        Boolean(body.enabled),
      ),
    })
    return true
  }
  const watchDelMatch = /^\/v1\/watches\/([^/]+)$/.exec(path)
  if (watchDelMatch && method === 'DELETE') {
    core.watches.remove(decodeURIComponent(watchDelMatch[1]!))
    sendJson(res, 200, { deleted: true })
    return true
  }
  if (path === '/v1/alerts' && method === 'GET') {
    const unreadOnly = url.searchParams.get('unread') === '1'
    sendJson(res, 200, { alerts: core.watches.listAlerts(unreadOnly) })
    return true
  }
  if (path === '/v1/alerts/ack-all' && method === 'POST') {
    sendJson(res, 200, { acknowledged: core.watches.acknowledgeAll() })
    return true
  }
  const alertAckMatch = /^\/v1\/alerts\/([^/]+)\/ack$/.exec(path)
  if (alertAckMatch && method === 'POST') {
    core.watches.acknowledgeAlert(decodeURIComponent(alertAckMatch[1]!))
    sendJson(res, 200, { acknowledged: true })
    return true
  }
  if (path === '/v1/watch-channels' && method === 'GET') {
    sendJson(res, 200, { channels: core.watches.listChannels() })
    return true
  }
  if (path === '/v1/watch-channels' && method === 'POST') {
    const body = (await readJson(req)) as CreateChannelInput
    sendJson(res, 201, { channel: core.watches.addChannel(body) })
    return true
  }
  const chTestMatch = /^\/v1\/watch-channels\/([^/]+)\/test$/.exec(path)
  if (chTestMatch && method === 'POST') {
    sendJson(res, 200, {
      delivery: await core.watches.testChannel(decodeURIComponent(chTestMatch[1]!)),
    })
    return true
  }
  const chDelMatch = /^\/v1\/watch-channels\/([^/]+)$/.exec(path)
  if (chDelMatch && method === 'DELETE') {
    core.watches.removeChannel(decodeURIComponent(chDelMatch[1]!))
    sendJson(res, 200, { deleted: true })
    return true
  }

  // Tamper-Evident Audit Log
  if (path === '/v1/audit' && method === 'GET') {
    sendJson(res, 200, { entries: core.audit.list(Number(url.searchParams.get('limit') ?? 100)) })
    return true
  }
  if (path === '/v1/audit/verify' && method === 'GET') {
    sendJson(res, 200, core.audit.verifyChain())
    return true
  }

  return false
}
