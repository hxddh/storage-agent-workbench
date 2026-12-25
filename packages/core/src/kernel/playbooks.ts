/**
 * Progressive-disclosure Object Storage Playbooks & Hot-Reloadable User Skills.
 *
 * Loads:
 * 1. Bundled built-in SRE / Data Engineer / Cloud Security playbooks (`playbooks/*.md`)
 * 2. User/team custom skills from `<dataDir>/skills/<name>/SKILL.md` or `<dataDir>/skills/<name>.md`
 *
 * The system prompt lists only names & one-line descriptions; the agent loads full
 * instructions on demand via `workspace(action="skill_read", name="<name>")`.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redactText } from '../security/redact.js'

export interface PlaybookMeta {
  name: string
  description: string
  body: string
  source: 'builtin' | 'user'
  filePath?: string
}

export interface PlaybookSummary {
  name: string
  description: string
  source: 'builtin' | 'user'
}

const DEFAULT_PLAYBOOKS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'playbooks')

export class PlaybookStore {
  private readonly builtinDir: string
  private readonly userSkillsDir?: string

  constructor(dir = DEFAULT_PLAYBOOKS_DIR, userSkillsDir?: string) {
    this.builtinDir = dir
    this.userSkillsDir = userSkillsDir
  }

  /** Hot-load both built-in playbooks and user custom skills (user overrides built-in by name). */
  list(): PlaybookMeta[] {
    const byName = new Map<string, PlaybookMeta>()

    if (existsSync(this.builtinDir)) {
      const files = readdirSync(this.builtinDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
      for (const file of files) {
        const full = join(this.builtinDir, file)
        const raw = readFileSync(full, 'utf8')
        const parsed = parseFrontMatter(raw, file.replace(/\.md$/, ''), 'builtin', full)
        byName.set(parsed.name, parsed)
      }
    }

    if (this.userSkillsDir && existsSync(this.userSkillsDir)) {
      const entries = readdirSync(this.userSkillsDir).sort()
      for (const entry of entries) {
        const full = join(this.userSkillsDir, entry)
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        if (st.isFile() && entry.endsWith('.md')) {
          const raw = readFileSync(full, 'utf8')
          const parsed = parseFrontMatter(raw, entry.replace(/\.md$/, ''), 'user', full)
          byName.set(parsed.name, parsed)
        } else if (st.isDirectory()) {
          const skillMd = join(full, 'SKILL.md')
          if (existsSync(skillMd) && !lstatSync(skillMd).isSymbolicLink()) {
            const raw = readFileSync(skillMd, 'utf8')
            const parsed = parseFrontMatter(raw, entry, 'user', skillMd)
            byName.set(parsed.name, parsed)
          }
        }
      }
    }

    return [...byName.values()]
  }

  /** Progressive-disclosure summary list without full markdown bodies (~20 KB lighter per call). */
  listSummaries(): PlaybookSummary[] {
    return this.list().map((p) => ({
      name: p.name,
      description: p.description,
      source: p.source,
    }))
  }

  get(name: string): PlaybookMeta | null {
    const clean = name.replace(/\.md$/, '')
    return this.list().find((p) => p.name === clean) ?? null
  }

  /** Save or update a custom user skill under `<dataDir>/skills/<slug>/SKILL.md`. */
  saveUserSkill(name: string, description: string, body: string): PlaybookMeta {
    if (!this.userSkillsDir) {
      throw new Error('User skills directory is not configured.')
    }
    const slug = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (!slug) throw new Error('Invalid skill name.')
    const skillDir = join(this.userSkillsDir, slug)
    mkdirSync(skillDir, { recursive: true })
    const safeDesc = redactText(description.trim() || slug).replace(/[\r\n]+/g, ' ')
    const safeBody = redactText(body.trim())
    const skillPath = join(skillDir, 'SKILL.md')
    writeFileSync(
      skillPath,
      `---\nname: ${slug}\ndescription: ${JSON.stringify(safeDesc)}\n---\n\n${safeBody}\n`,
      'utf8',
    )
    return {
      name: slug,
      description: safeDesc,
      body: safeBody,
      source: 'user',
      filePath: skillPath,
    }
  }

  deleteUserSkill(name: string): boolean {
    if (!this.userSkillsDir) return false
    const slug = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (!slug) return false
    const dirPath = join(this.userSkillsDir, slug)
    const filePath = join(this.userSkillsDir, `${slug}.md`)
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true })
      return true
    }
    if (existsSync(filePath)) {
      rmSync(filePath, { force: true })
      return true
    }
    return false
  }
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return String(JSON.parse(s))
    } catch {
      return s.slice(1, -1)
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replaceAll("''", "'")
  }
  return s
}

function parseFrontMatter(
  raw: string,
  fallbackName: string,
  source: 'builtin' | 'user',
  filePath: string,
): PlaybookMeta {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
  if (!match) {
    return { name: fallbackName, description: fallbackName, body: raw.trim(), source, filePath }
  }
  const header = match[1]!
  const body = match[2]!.trim()
  const nameMatch = /^name:\s*(.+)$/m.exec(header)
  const descMatch = /^description:\s*(.+)$/m.exec(header)
  return {
    name: nameMatch?.[1] ? unquoteYamlScalar(nameMatch[1]) || fallbackName : fallbackName,
    description: descMatch?.[1] ? unquoteYamlScalar(descMatch[1]) || fallbackName : fallbackName,
    body,
    source,
    filePath,
  }
}
