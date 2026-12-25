/**
 * Minimal Runtime Configuration & CI Gate RPC Routes
 * (`/v1/accounts`, `/v1/ci/review`, `/v1/sql`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  formatIacReviewMarkdown,
  formatIacReviewSarif,
  reviewIacContent,
} from '../../diagnose/iac-review.js'
import type { StorageAgentCore } from '../../index.js'
import type { AccountInput } from '../../types.js'
import { readJson, sendJson } from './helpers.js'

export async function handleConfigRoutes(
  core: StorageAgentCore,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
): Promise<boolean> {
  if (path === '/v1/accounts' && method === 'GET') {
    sendJson(res, 200, { accounts: core.accounts.list() })
    return true
  }
  if (path === '/v1/accounts' && method === 'POST') {
    const body = (await readJson(req)) as AccountInput
    sendJson(res, 201, { account: core.accounts.save(body) })
    return true
  }
  const acctMatch = /^\/v1\/accounts\/([^/]+)$/.exec(path)
  if (acctMatch && method === 'DELETE') {
    const removed = core.accounts.remove(decodeURIComponent(acctMatch[1]!))
    sendJson(res, 200, { deleted: removed })
    return true
  }

  if (path === '/v1/ci/review' && method === 'POST') {
    const body = (await readJson(req)) as { content?: string; filename?: string }
    if (!body.content || typeof body.content !== 'string') {
      sendJson(res, 400, { error: 'content is required' })
      return true
    }
    const report = reviewIacContent(body.content, body.filename || 'main.tf')
    sendJson(res, 200, {
      report,
      markdown: formatIacReviewMarkdown(report),
      sarif: formatIacReviewSarif(report),
    })
    return true
  }

  if (path === '/v1/sql' && method === 'POST') {
    const body = (await readJson(req)) as {
      sql?: string
      accountId?: string
      bucket?: string
      prefix?: string
      maxRows?: number
    }
    if (!body.sql) {
      sendJson(res, 400, { error: 'sql is required' })
      return true
    }
    if (body.bucket) {
      const listed = await core.broker.listObjectsParallel({
        accountId: body.accountId,
        bucket: body.bucket,
        prefix: body.prefix,
        sessionId: 'rpc-sql',
      })
      sendJson(
        res,
        200,
        await core.duckdb.queryObjectsListing({
          objects: listed.objects,
          sql: body.sql,
          sessionId: 'rpc-sql',
          maxRows: body.maxRows ?? 200,
        }),
      )
      return true
    }
    sendJson(
      res,
      200,
      await core.duckdb.query({
        sql: body.sql,
        accountId: body.accountId,
        sessionId: 'rpc-sql',
        maxRows: body.maxRows ?? 200,
      }),
    )
    return true
  }

  return false
}
