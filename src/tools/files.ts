/** Read-only access to local files for the agent. */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { expandUserPath, isProtectedCredentialPath, redactSecrets } from '../safety/redact.js'
import { getHomeDir } from '../state/db.js'

const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_ENTRIES = 500

const real = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    // What does not exist is where its folder is.
    const parent = dirname(path)
    return parent === path ? path : join(real(parent), basename(path))
  }
}
const inside = (path: string, folder: string) => {
  const rel = relative(folder, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * The folder a person has to allow first, or undefined when the file belongs to the project. Text in
 * a bucket could ask for any file. A project that is the whole home directory is not a limit.
 */
export function folderToAllow(cwd: string, path: string): string | undefined {
  const file = real(expandUserPath(path, cwd))
  const project = real(cwd)
  if (inside(file, project) && !inside(real(homedir()), project)) return undefined
  const home = real(getHomeDir())
  if (inside(file, join(home, 'skills')) || file === join(home, 'MEMORY.md')) return undefined
  const isFolder = existsSync(file) && statSync(file).isDirectory()
  return isFolder ? file : dirname(file)
}

/** Refuses what is never readable, so that nobody is asked about it. */
export function assertReadable(cwd: string, path: string): string {
  if (isProtectedCredentialPath(path, cwd)) {
    throw new Error(`"${path}" holds credentials or private state and is not readable here.`)
  }
  const abs = expandUserPath(path, cwd)
  if (!existsSync(abs)) throw new Error(`File not found: ${abs}`)
  return abs
}

export function readLocalFile(params: {
  cwd: string
  path: string
  offset?: number
  limit?: number
}): string {
  const abs = assertReadable(params.cwd, params.path)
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
