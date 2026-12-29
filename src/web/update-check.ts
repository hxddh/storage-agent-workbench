/** Opt-in check for a newer release. */
import { APP_VERSION } from '../generated/assets.js'
import { readUserConfig } from '../state/files.js'

const REPO = 'hxddh/storage-agent-workbench'
const TTL_MS = 6 * 3600_000

export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  releaseUrl: string | null
  enabled: boolean
  checked: boolean
}

let cache: { expiresAt: number; data: UpdateCheckResult } | null = null
export function resetUpdateCheckCache(): void {
  cache = null
}

export const updateCheckDisabledByEnv = () => process.env.SAGENT_NO_UPDATE_CHECK === '1'
export const autoUpdateCheckEnabled = () =>
  !updateCheckDisabledByEnv() && readUserConfig().autoUpdateCheck === true

export function isNewerSemver(candidate: string, current: string): boolean {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0)
  const [a, b] = [parse(candidate), parse(current)]
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return false
}

export async function checkLatestRelease(manual: boolean): Promise<UpdateCheckResult> {
  const enabled = autoUpdateCheckEnabled()
  const unknown: UpdateCheckResult = {
    currentVersion: APP_VERSION,
    latestVersion: APP_VERSION,
    updateAvailable: false,
    releaseUrl: null,
    enabled,
    checked: false,
  }
  if (updateCheckDisabledByEnv() || (!manual && !enabled)) return unknown
  if (!manual && cache && cache.expiresAt > Date.now()) return { ...cache.data, enabled }
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `storage-agent/${APP_VERSION}`,
      },
      signal: AbortSignal.timeout(4500),
    })
    if (!res.ok) return unknown
    const latest = String(((await res.json()) as { tag_name?: string }).tag_name ?? '')
      .trim()
      .replace(/^v/i, '')
    if (!/^\d+\.\d+\.\d+$/.test(latest)) return unknown
    const data = {
      ...unknown,
      latestVersion: latest,
      updateAvailable: isNewerSemver(latest, APP_VERSION),
      releaseUrl: `https://github.com/${REPO}/releases/tag/v${latest}`,
      checked: true,
    }
    cache = { expiresAt: Date.now() + TTL_MS, data }
    return data
  } catch {
    return unknown
  }
}
