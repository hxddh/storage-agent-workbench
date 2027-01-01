/**
 * Block Public Access of a whole AWS account, which can close a bucket that looks public. It belongs
 * to S3 Control, which the storage SDK does not cover, and needs the account id from STS. Both are
 * small requests, so they are signed here.
 */
import { createHash } from 'node:crypto'
import type { StorageProfile } from '../state/files.js'
import { signAws } from './monitoring.js'
import { proxyFetch } from './proxy.js'
import type { PublicAccessBlockConfig } from './types.js'

const KEPT_MS = 5 * 60_000
const TIMEOUT_MS = 5_000

interface Hosts {
  sts: string
  /** Of S3 Control, for an account. */
  control: (account: string) => string
}

const hostsIn = (region: string): Hosts => {
  const domain = `${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`
  return {
    sts: `https://sts.${domain}`,
    control: (account) => `https://${account}.s3-control.${domain}`,
  }
}

export class AwsAccount {
  private last?: { at: number; told: Promise<PublicAccessBlockConfig | null | undefined> }

  constructor(
    private readonly profile: StorageProfile,
    private readonly region: string,
    private readonly hosts = hostsIn(region),
  ) {}

  /** Null when the account has no such setting, undefined when it cannot be read. Never throws. */
  publicAccessBlock(): Promise<PublicAccessBlockConfig | null | undefined> {
    if (!this.last || Date.now() - this.last.at > KEPT_MS) {
      this.last = { at: Date.now(), told: this.read().catch(() => undefined) }
    }
    return this.last.told
  }

  private async read(): Promise<PublicAccessBlockConfig | null> {
    // https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html
    const who = await this.ask('sts', 'POST', `${this.hosts.sts}/`, {
      body: 'Action=GetCallerIdentity&Version=2011-06-15',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    })
    const account = /<Account>(\d{12})<\/Account>/.exec(who.text)?.[1]
    if (!account) throw new Error('STS did not say which account this is.')
    // https://docs.aws.amazon.com/AmazonS3/latest/API/API_control_GetPublicAccessBlock.html
    const { status, text } = await this.ask(
      's3',
      'GET',
      `${this.hosts.control(account)}/v20180820/configuration/publicAccessBlock`,
      { body: '', headers: { 'x-amz-account-id': account } },
    )
    if (status === 404 && text.includes('NoSuchPublicAccessBlockConfiguration')) return null
    if (status !== 200 || !text.includes('PublicAccessBlockConfiguration')) {
      throw new Error(`S3 Control answered with status ${status}.`)
    }
    const on = (name: string) => new RegExp(`<${name}>\\s*true\\s*</${name}>`, 'i').test(text)
    return {
      blockPublicAcls: on('BlockPublicAcls'),
      ignorePublicAcls: on('IgnorePublicAcls'),
      blockPublicPolicy: on('BlockPublicPolicy'),
      restrictPublicBuckets: on('RestrictPublicBuckets'),
    }
  }

  private async ask(
    service: string,
    method: string,
    address: string,
    request: { body: string; headers: Record<string, string> },
  ): Promise<{ status: number; text: string }> {
    const url = new URL(address)
    const { body } = request
    const headers = {
      ...request.headers,
      'x-amz-content-sha256': createHash('sha256').update(body).digest('hex'),
    }
    const res = await proxyFetch(url, {
      method,
      headers: signAws(
        this.profile,
        { region: this.region, service },
        { method, url, headers, body },
        new Date(),
      ),
      ...(body ? { body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    return { status: res.status, text: await res.text() }
  }
}
