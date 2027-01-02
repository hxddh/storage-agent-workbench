/** Ambient AWS credentials: environment variables, ~/.aws files, and SSO/AssumeRole via the aws CLI. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { registerRuntimeSecret } from '../safety/redact.js'
import type { StorageProfile } from './files.js'

const MAX_CRED_CACHE = 64
const exportedAwsCredCache = new Map<
  string,
  { profile: StorageProfile | null; expiresAt: number }
>()

function cacheAwsCred(target: string, profile: StorageProfile | null, ttlMs: number): void {
  if (exportedAwsCredCache.size >= MAX_CRED_CACHE && !exportedAwsCredCache.has(target)) {
    const oldest = exportedAwsCredCache.keys().next().value
    if (oldest !== undefined) exportedAwsCredCache.delete(oldest)
  }
  exportedAwsCredCache.set(target, { profile, expiresAt: Date.now() + ttlMs })
}

function tryExportAwsCliCredentials(
  target: string,
  cfg?: Record<string, string>,
): StorageProfile | null {
  if (!target || target.startsWith('-') || !/^[\w.:@/+=-]+$/.test(target)) return null
  const cached = exportedAwsCredCache.get(target)
  if (cached && cached.expiresAt > Date.now()) return cached.profile

  try {
    const args = ['configure', 'export-credentials', '--format', 'env-no-export']
    if (target && target !== 'default') args.push('--profile', target)
    const out = execFileSync('aws', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
    })
    const vars: Record<string, string> = {}
    for (const line of out.split(/\r?\n/)) {
      const eq = line.indexOf('=')
      if (eq > 0) vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
    }
    if (!vars.AWS_ACCESS_KEY_ID || !vars.AWS_SECRET_ACCESS_KEY) {
      cacheAwsCred(target, null, 30_000)
      return null
    }
    registerRuntimeSecret(vars.AWS_SECRET_ACCESS_KEY)
    registerRuntimeSecret(vars.AWS_SESSION_TOKEN)
    const profile: StorageProfile = {
      name: `aws:${target}`,
      provider: 'aws',
      region:
        cfg?.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
      endpoint:
        cfg?.endpoint_url ||
        process.env.AWS_ENDPOINT_URL_S3 ||
        process.env.AWS_ENDPOINT_URL ||
        undefined,
      accessKeyId: vars.AWS_ACCESS_KEY_ID,
      secretAccessKey: vars.AWS_SECRET_ACCESS_KEY,
      sessionToken: vars.AWS_SESSION_TOKEN || undefined,
    }
    // Asking again starts a program, so it waits as long as these keys are good, but not for hours:
    // the profile can be changed.
    const good = Date.parse(vars.AWS_CREDENTIAL_EXPIRATION ?? '') - Date.now() - 6 * 60_000
    const kept = Math.min(10 * 60_000, Math.max(60_000, good || 0))
    cacheAwsCred(target, profile, kept)
    return profile
  } catch {
    cacheAwsCred(target, null, 30_000)
    return null
  }
}

/** S3 itself. A server of your own at AWS also has a name there, e.g. of its machine or balancer. */
export const AWS_HOST =
  /(^|\.)s3(express)?(-[a-z0-9-]+)?(\.dualstack)?(\.[a-z0-9-]+)?(\.vpce)?\.(amazonaws\.com(\.cn)?|amazonaws\.eu|api\.aws)$/i

/** `~/.aws` and the AWS_* variables are also how people reach other stores, by an endpoint. */
export function awsOrCompatible(endpoint: string | undefined): 'aws' | 's3-compatible' {
  if (!endpoint?.trim()) return 'aws'
  try {
    const { hostname } = new URL(endpoint.includes('://') ? endpoint : `https://${endpoint}`)
    return AWS_HOST.test(hostname) ? 'aws' : 's3-compatible'
  } catch {
    return 'aws'
  }
}

export function readAmbientAwsProfile(profileName?: string): StorageProfile | null {
  const found = readAwsProfile(profileName)
  return found && { ...found, provider: awsOrCompatible(found.endpoint) }
}

/** The sections of a file in `~/.aws`, by the name of the profile. */
function readAwsFile(
  variable: 'AWS_SHARED_CREDENTIALS_FILE' | 'AWS_CONFIG_FILE',
): Record<string, Record<string, string>> {
  const name = variable === 'AWS_CONFIG_FILE' ? 'config' : 'credentials'
  const path = process.env[variable] || join(homedir(), '.aws', name)
  if (!existsSync(path)) return {}
  const sections: Record<string, Record<string, string>> = {}
  let cur = ''
  for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    // Other sections, e.g. [sso-session x], are no profiles.
    const sec = /^\[(?:profile\s+)?([^\]]+)\]$/.exec(line)
    if (sec) {
      cur = sec[1]!.trim()
      sections[cur] ||= {}
      continue
    }
    const eq = line.indexOf('=')
    if (eq > 0 && cur) {
      sections[cur]![line.slice(0, eq).trim().toLowerCase()] = line
        .slice(eq + 1)
        .replace(/\s[#;].*$/, '') // a comment at the end of the line
        .trim()
        .replace(/^["']|["']$/g, '')
    }
  }
  return sections
}

const environmentKeys = (): boolean =>
  Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)

function readAwsProfile(profileName?: string): StorageProfile | null {
  if (environmentKeys() && (!profileName || profileName === 'aws-env')) {
    registerRuntimeSecret(process.env.AWS_SECRET_ACCESS_KEY)
    registerRuntimeSecret(process.env.AWS_SESSION_TOKEN)
    return {
      name: 'aws-env',
      provider: 'aws',
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
      endpoint: process.env.AWS_ENDPOINT_URL_S3 || process.env.AWS_ENDPOINT_URL || undefined,
      accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
      sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
    }
  }

  const rawTarget = profileName || process.env.AWS_PROFILE || 'default'
  const target = rawTarget.startsWith('aws:') ? rawTarget.slice(4) || 'default' : rawTarget
  const creds = readAwsFile('AWS_SHARED_CREDENTIALS_FILE')[target]
  const cfg = readAwsFile('AWS_CONFIG_FILE')[target]
  if (creds?.aws_access_key_id && creds?.aws_secret_access_key) {
    registerRuntimeSecret(creds.aws_secret_access_key)
    registerRuntimeSecret(creds.aws_session_token)
    return {
      name: `aws:${target}`,
      provider: 'aws',
      region: cfg?.region || creds.region || process.env.AWS_REGION || 'us-east-1',
      endpoint: cfg?.endpoint_url || process.env.AWS_ENDPOINT_URL || undefined,
      accessKeyId: creds.aws_access_key_id,
      secretAccessKey: creds.aws_secret_access_key,
      sessionToken: creds.aws_session_token || undefined,
    }
  }
  // Transparently support AWS SSO, IAM AssumeRole, credential_process & MFA via aws CLI
  if (cfg || target === 'default' || target === process.env.AWS_PROFILE) {
    return tryExportAwsCliCredentials(target, cfg)
  }
  return null
}

/** AWS credentials on this computer, named and not read: `ref` is for `readReferredKeys`. */
export interface AmbientAws {
  ref: string
  region: string
  endpoint?: string
  detail: string
}

/** Passive: starts no program and signs in nowhere. */
export function listAmbientAws(): AmbientAws[] {
  const out: AmbientAws[] = []
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1'
  if (environmentKeys()) {
    out.push({
      ref: 'aws-env',
      region,
      endpoint: process.env.AWS_ENDPOINT_URL_S3 || process.env.AWS_ENDPOINT_URL || undefined,
      detail: 'Active AWS_ACCESS_KEY_ID environment variables',
    })
  }
  try {
    const creds = readAwsFile('AWS_SHARED_CREDENTIALS_FILE')
    const config = readAwsFile('AWS_CONFIG_FILE')
    for (const name of new Set([...Object.keys(creds), ...Object.keys(config)])) {
      const keys = creds[name]?.aws_access_key_id && creds[name]?.aws_secret_access_key
      const cfg = config[name] ?? {}
      const renewed = cfg.sso_account_id || cfg.role_arn || cfg.credential_process
      if (/^(sso-session|services|plugins)\b/.test(name) || (!keys && !renewed)) continue
      out.push({
        ref: `aws:${name}`,
        region: cfg.region || creds[name]?.region || region,
        endpoint: cfg.endpoint_url || undefined,
        detail: `~/.aws/${keys ? 'credentials' : 'config'} [${name}]`,
      })
    }
  } catch {
    // ignore unreadable file
  }
  return out
}

/** The one that is used when nothing is named, as the AWS tools choose it. */
export function mainAmbientAws(): AmbientAws | undefined {
  const all = listAmbientAws()
  return (
    all.find((a) => a.ref === 'aws-env') ??
    all.find((a) => a.ref === `aws:${process.env.AWS_PROFILE || 'default'}`)
  )
}

/** The keys behind a `credentialsFrom`, as they are at this moment. */
export function readReferredKeys(
  ref: string,
): Pick<StorageProfile, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'> {
  const found = ref === 'aws-env' && !environmentKeys() ? null : readAwsProfile(ref)
  if (found) return found
  const name = ref.replace(/^aws:/, '')
  throw new Error(
    ref === 'aws-env'
      ? 'This connection uses the AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY of the environment, and they are not set now.'
      : `The AWS profile "${name}" on this computer gives no credentials now. If it signs in with SSO, run "aws sso login --profile ${name}".`,
  )
}
