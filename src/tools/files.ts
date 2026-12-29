/** Read-only access to local files for the agent. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { isProtectedCredentialPath, redactSecrets } from '../safety/redact.js'

const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_ENTRIES = 500

export function readLocalFile(params: {
  cwd: string
  path: string
  offset?: number
  limit?: number
}): string {
  const { path, cwd } = params
  if (isProtectedCredentialPath(path, cwd)) {
    throw new Error(`"${path}" holds credentials or private state and is not readable here.`)
  }
  const abs = resolve(cwd, path.replace(/^~(?=$|[\\/])/, homedir()))
  if (!existsSync(abs)) throw new Error(`File not found: ${abs}`)
  const st = statSync(abs)
  if (st.isDirectory()) {
    const names = readdirSync(abs, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort()
    const more = names.length > MAX_ENTRIES ? `\n… and ${names.length - MAX_ENTRIES} more` : ''
    return `Directory: ${abs}\n${names.slice(0, MAX_ENTRIES).join('\n')}${more}`
  }
  if (st.size > MAX_FILE_BYTES) {
    throw new Error(`${abs} is larger than the 10 MiB read limit.`)
  }
  const lines = readFileSync(abs, 'utf8').split(/\r?\n/)
  const start = params.offset ?? 1
  const slice = lines.slice(start - 1, start - 1 + (params.limit ?? 250))
  const text = slice.map((line, i) => `${start + i}: ${line}`).join('\n')
  return redactSecrets(
    `File: ${abs} (lines ${start}-${start + slice.length - 1} of ${lines.length})\n${text}`,
  )
}
