/**
 * Progressive-disclosure Object Storage Playbooks.
 *
 * Bundled playbooks encode deep SRE / Data Engineer / Cloud Security object storage
 * expertise. The system prompt lists only their names & one-line descriptions;
 * the agent loads a full playbook via `inspect(ref="playbook:<name>")` when relevant.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface PlaybookMeta {
  name: string
  description: string
  body: string
}

const DEFAULT_PLAYBOOKS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'playbooks')

export class PlaybookStore {
  private readonly dir: string

  constructor(dir = DEFAULT_PLAYBOOKS_DIR) {
    this.dir = dir
  }

  list(): PlaybookMeta[] {
    if (!existsSync(this.dir)) return []
    const files = readdirSync(this.dir)
      .filter((f) => f.endsWith('.md'))
      .sort()
    const out: PlaybookMeta[] = []
    for (const file of files) {
      const raw = readFileSync(join(this.dir, file), 'utf8')
      const parsed = parseFrontMatter(raw, file.replace(/\.md$/, ''))
      out.push(parsed)
    }
    return out
  }

  get(name: string): PlaybookMeta | null {
    const clean = name.replace(/\.md$/, '')
    return this.list().find((p) => p.name === clean) ?? null
  }
}

function parseFrontMatter(raw: string, fallbackName: string): PlaybookMeta {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
  if (!match) {
    return { name: fallbackName, description: fallbackName, body: raw.trim() }
  }
  const header = match[1]!
  const body = match[2]!.trim()
  const nameMatch = /^name:\s*(.+)$/m.exec(header)
  const descMatch = /^description:\s*(.+)$/m.exec(header)
  return {
    name: nameMatch?.[1]?.trim() || fallbackName,
    description: descMatch?.[1]?.trim() || fallbackName,
    body,
  }
}
