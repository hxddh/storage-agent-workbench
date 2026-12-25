/**
 * Real S3 / MinIO / R2 / Ceph Live End-to-End Integration Harness.
 *
 * Runs against a REAL S3-compatible server (e.g. Docker MinIO, LocalStack, AWS S3,
 * Cloudflare R2, Ceph RGW) — zero mocks, zero emulators.
 *
 * Env vars:
 *   SAGENT_LIVE_S3_ENDPOINT    default http://127.0.0.1:9000
 *   SAGENT_LIVE_S3_ACCESS_KEY  default minioadmin
 *   SAGENT_LIVE_S3_SECRET_KEY  default minioadmin
 *   SAGENT_LIVE_S3_REGION      default us-east-1
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutBucketPolicyCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { runFleetPostureAudit, StorageAgentCore } from '@storage-agent/core'

async function main() {
  const endpoint = process.env.SAGENT_LIVE_S3_ENDPOINT || 'http://127.0.0.1:9000'
  const accessKeyId = process.env.SAGENT_LIVE_S3_ACCESS_KEY || 'minioadmin'
  const secretAccessKey = process.env.SAGENT_LIVE_S3_SECRET_KEY || 'minioadmin'
  const region = process.env.SAGENT_LIVE_S3_REGION || 'us-east-1'

  const suffix = randomBytes(4).toString('hex')
  const srcBucket = `sagent-live-src-${suffix}`
  const dstBucket = `sagent-live-dst-${suffix}`
  const dataDir = mkdtempSync(join(tmpdir(), 'sagent-live-s3-'))

  const rawClient = new S3Client({
    region,
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  })

  const core = new StorageAgentCore({ dataDir })
  const pass = (name: string, detail: string) => console.log(`[PASS] ${name} — ${detail}`)

  try {
    console.log(`\n=== Storage Agent v2 — Live S3/MinIO E2E (${endpoint}) ===\n`)

    // Seed real buckets & objects
    await rawClient.send(new CreateBucketCommand({ Bucket: srcBucket }))
    await rawClient.send(new CreateBucketCommand({ Bucket: dstBucket }))
    await rawClient.send(
      new PutObjectCommand({
        Bucket: srcBucket,
        Key: 'app/index.js',
        Body: Buffer.from('export const ok = true;\n'),
        ContentType: 'application/javascript',
      }),
    )
    await rawClient.send(
      new PutObjectCommand({
        Bucket: srcBucket,
        Key: 'app/style.css',
        Body: Buffer.from('body { margin: 0; }\n'),
        ContentType: 'text/css',
      }),
    )
    const publicPolicy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'PublicRead',
          Effect: 'Allow',
          Principal: '*',
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${srcBucket}/*`],
        },
      ],
    })
    await rawClient.send(new PutBucketPolicyCommand({ Bucket: srcBucket, Policy: publicPolicy }))

    // Register two accounts against real MinIO
    const srcAcct = core.accounts.save({
      name: 'live-src',
      kind: 'minio',
      endpoint,
      region,
      env: 'prod',
      auth: 'keys',
      accessKeyId,
      secretAccessKey,
      scope: { buckets: [srcBucket] },
      allowControlPlaneChanges: true,
      allowDataPlaneJobs: true,
    })
    const dstAcct = core.accounts.save({
      name: 'live-dst',
      kind: 'minio',
      endpoint,
      region,
      env: 'prod',
      auth: 'keys',
      accessKeyId,
      secretAccessKey,
      scope: { buckets: [dstBucket] },
      allowControlPlaneChanges: true,
      allowDataPlaneJobs: true,
    })

    // 1. Capability Probe + Parallel Prefix-Split Listing
    const caps = await core.broker.probeCapabilities(srcAcct.id, srcBucket)
    const listed = await core.broker.listObjectsParallel({
      accountId: srcAcct.id,
      bucket: srcBucket,
      sessionId: 'live-s3',
    })
    if (listed.objects.length !== 2) {
      throw new Error(`Expected 2 objects in ${srcBucket}, got ${listed.objects.length}`)
    }
    pass(
      '1. Live Capability Probe & Parallel Listing',
      `bucketPolicy=${caps.bucketPolicy}, listed ${listed.objects.length} objects`,
    )

    // 2. Embedded DuckDB SQL over Live Bucket Listing
    const sqlRes = await core.duckdb.queryObjectsListing({
      objects: listed.objects,
      sql: 'SELECT prefix1, COUNT(*) AS files, SUM(size) AS total_bytes FROM objects GROUP BY 1',
      sessionId: 'live-s3',
    })
    if (Number(sqlRes.rows[0]?.files) !== 2) {
      throw new Error(`DuckDB SQL mismatch: ${JSON.stringify(sqlRes.rows)}`)
    }
    pass(
      '2. Embedded DuckDB Live Bucket SQL',
      `${JSON.stringify(sqlRes.rows[0])} in ${sqlRes.elapsedMs}ms`,
    )

    // 3. Watch Daemon Zero-LLM Public Exposure Drift Alert + Fleet Posture Audit
    const watch = core.watches.create({
      name: 'live-public-watch',
      accountId: srcAcct.id,
      kind: 'public_exposure',
      buckets: [srcBucket],
    })
    const watchRep = await core.watches.runOnce(watch.id)
    if (watchRep.status !== 'alert' || watchRep.alertsCreated.length < 1) {
      throw new Error(`Watch missed real MinIO public policy: ${JSON.stringify(watchRep)}`)
    }
    const fleet = await runFleetPostureAudit({
      broker: core.broker,
      nativeAdmin: core.nativeAdmin,
      accountIds: [srcAcct.id, dstAcct.id],
      sessionId: 'live-s3',
    })
    if (!fleet.findings.some((f) => f.category === 'public_exposure' && f.bucket === srcBucket)) {
      throw new Error(`Fleet Posture missed public policy on ${srcBucket}`)
    }
    pass(
      '3. Live Watch Daemon & Fleet Posture',
      `raised ${watchRep.alertsCreated.length} drift alert, Fleet score ${fleet.postureScore}/100 (${fleet.grade})`,
    )

    // 4. L2 Change Plan: DeleteBucketPolicy -> Apply -> Terraform Export -> Rollback
    const plan = await core.plans.propose({
      sessionId: 'live-s3',
      accountId: srcAcct.id,
      title: `Remove public policy on ${srcBucket}`,
      summary: 'Lock down accidentally public MinIO bucket',
      steps: [
        {
          service: 's3',
          operation: 'DeleteBucketPolicy',
          input: { Bucket: srcBucket },
          reason: 'Remove wildcard GetObject policy',
        },
      ],
    })
    const tf = await core.plans.exportIac(plan.id, 'terraform')
    if (!tf.content.includes(srcBucket)) throw new Error('Terraform export missing bucket name')
    const applied = await core.plans.approve(plan.id)
    if (applied.status !== 'applied') throw new Error(`L2 apply failed: ${JSON.stringify(applied)}`)
    const rolled = await core.plans.rollback(plan.id)
    if (rolled.status !== 'rolled_back')
      throw new Error(`L2 rollback failed: ${JSON.stringify(rolled)}`)
    pass('4. Live L2 Change Plan + IaC + Rollback', `applied & rolled back cleanly on real S3`)

    // 5. L3 Cross-Account Streaming Sync with SHA-256 Read-Back Verification
    const job = await core.jobs.proposeDryRun({
      sessionId: 'live-s3',
      accountId: srcAcct.id,
      targetAccountId: dstAcct.id,
      kind: 'sync',
      title: `Mirror ${srcBucket}/app/ -> ${dstBucket}/backup/`,
      bucket: srcBucket,
      prefix: 'app/',
      targetBucket: dstBucket,
      targetPrefix: 'backup/',
      verifyChecksum: true,
    })
    const done = await core.jobs.approveAndRun(job.id)
    if (done.status !== 'completed' || done.succeeded !== 2) {
      throw new Error(`Live L3 sync failed: ${JSON.stringify(done)}`)
    }
    const got = await rawClient.send(
      new GetObjectCommand({ Bucket: dstBucket, Key: 'backup/index.js' }),
    )
    const text = await got.Body?.transformToString()
    if (text !== 'export const ok = true;\n') {
      throw new Error(`Live synced object body mismatch: ${JSON.stringify(text)}`)
    }
    pass('5. Live L3 Cross-Account SHA-256 Sync', `synced & verified 2 objects into ${dstBucket}`)

    // 6. Audit Chain Integrity
    const chain = core.audit.verifyChain()
    if (!chain.valid || chain.count < 5) {
      throw new Error(`Audit chain failed: ${JSON.stringify(chain)}`)
    }
    pass('6. Tamper-Evident SHA-256 Audit Chain', `${chain.count} entries verified intact`)
    console.log('\nLive S3/MinIO E2E Summary: 6/6 passed, 0 failed.\n')
  } finally {
    // Clean up temporary buckets
    for (const b of [srcBucket, dstBucket]) {
      try {
        const listed = await rawClient.send(new ListObjectsV2Command({ Bucket: b }))
        for (const o of listed.Contents ?? []) {
          if (o.Key) await rawClient.send(new DeleteObjectCommand({ Bucket: b, Key: o.Key }))
        }
        await rawClient.send(new DeleteBucketCommand({ Bucket: b }))
      } catch {
        // ignore cleanup errors
      }
    }
    rawClient.destroy()
    core.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[LIVE-S3 FAIL]', err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
