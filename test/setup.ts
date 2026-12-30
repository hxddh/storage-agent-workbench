/** Runs before every test file: no test may see, use or change the developer's own accounts. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

const PRIVATE_ENV =
  /^(AWS|OSS|ALIBABA|ALIYUN|COS|TENCENT|TENCENTCLOUD|QCLOUD|AZURE|GOOGLE|GCLOUD|GCP|CLOUDSDK|GEMINI|CLOUDFLARE|CF|R2|MINIO|MC|RCLONE|ANTHROPIC|OPENAI|DEEPSEEK|OPENROUTER|OLLAMA|SAGENT)_|^(no|https?|all)_proxy$/i

for (const name of Object.keys(process.env)) {
  if (PRIVATE_ENV.test(name)) delete process.env[name]
}
// Without credentials the AWS SDK would ask the instance metadata service for some.
process.env.AWS_EC2_METADATA_DISABLED = 'true'

const home = mkdtempSync(join(tmpdir(), 'sagent-test-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.SAGENT_HOME = join(home, '.sagent')
mkdirSync(process.env.SAGENT_HOME, { mode: 0o700 })

afterAll(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows cannot remove a database file that is still open.
  }
})
