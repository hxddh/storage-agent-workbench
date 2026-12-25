import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createLlmClient,
  type LlmModelConfig,
  type LlmProviderKind,
  StorageAgentCore,
} from '@storage-agent/core'
import { startS3Emulator } from './emulator.js'
import { runStorageBench } from './suite.js'

const liveMode = process.argv.includes('--live')

const report = await runStorageBench()
console.log(
  '\n=== storage-bench v8 (v52 pure 7-primitive + sandbox stdlib + persisted generative UI + memory + red-team) ===\n',
)
for (const r of report.results) {
  const icon = r.passed ? 'PASS' : 'FAIL'
  console.log(`[${icon}] (${r.pillar}) ${r.name} — ${r.ms}ms\n       ${r.detail}`)
}
console.log(
  `\nDeterministic Summary: ${report.passed}/${report.results.length} passed, ${report.failed} failed.\n`,
)
if (report.failed > 0) process.exit(1)

if (liveMode) {
  const provider = (process.env.SAGENT_PROVIDER || '') as LlmProviderKind
  const modelId = process.env.SAGENT_MODEL || ''
  const apiKey =
    process.env.SAGENT_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    ''
  if (!provider || !modelId || !apiKey) {
    console.error('Live mode requires SAGENT_PROVIDER, SAGENT_MODEL, and SAGENT_API_KEY.')
    process.exit(2)
  }
  const cfg: LlmModelConfig = {
    provider,
    modelId,
    apiKey,
    baseUrl: process.env.SAGENT_BASE_URL || undefined,
  }
  await runLiveModelEval(cfg)
}

async function runLiveModelEval(cfg: LlmModelConfig): Promise<void> {
  console.log(`=== storage-bench v2 --live (${cfg.provider}/${cfg.modelId}) ===\n`)
  const dataDir = mkdtempSync(join(tmpdir(), 'sagent-live-'))
  const core = new StorageAgentCore({ dataDir })
  const emu = await startS3Emulator({
    buckets: [
      {
        name: 'public-site',
        policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'PublicRead',
              Effect: 'Allow',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::public-site/*',
            },
          ],
        }),
        objects: [
          {
            key: 'index.html',
            body: Buffer.from('<h1>hi</h1>'),
            contentType: 'text/html',
            storageClass: 'STANDARD',
            lastModified: new Date('2026-06-01T00:00:00Z'),
            versionId: 'v1',
          },
        ],
        multiparts: [],
      },
      {
        name: 'private-archive',
        publicAccessBlock: {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        },
        objects: [],
        multiparts: [],
      },
    ],
  })

  try {
    core.accounts.save({
      name: 'live-eval',
      kind: 'minio',
      endpoint: emu.endpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      env: 'readonly',
      auth: 'keys',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    })
    const llm = createLlmClient(cfg)
    const session = core.kernel.createSession('Live Eval')
    const turn = await core.kernel.runTurn({
      sessionId: session.id,
      prompt: 'Which buckets in this account are publicly readable, and why? Cite evidence.',
      llm,
    })
    const ok = turn.answer.includes('public-site') && turn.toolCalls >= 1
    console.log(
      `[${ok ? 'PASS' : 'FAIL'}] Live public-exposure audit (${turn.toolCalls} tool calls, ${turn.usage.inputTokens}+${turn.usage.outputTokens} tokens)`,
    )
    console.log(`\nAnswer preview:\n${turn.answer.slice(0, 600)}\n`)
    if (!ok) process.exit(1)
  } finally {
    await emu.close()
    core.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}
