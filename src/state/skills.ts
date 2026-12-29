/**
 * Loads `SKILL.md` files on demand. A project's `./.sagent/skills` wins over the user's
 * `<home>/skills`, which wins over the built-in ones. Skills are text; nothing in them is executed.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EMBEDDED_SKILLS } from '../generated/assets.js'
import { readProjectMarkdown } from '../safety/redact.js'
import { getHomeDir } from './db.js'

export interface SkillSummary {
  name: string
  description: string
  source: 'builtin' | 'user' | 'project'
  dir: string
}

export interface LoadedSkill extends SkillSummary {
  body: string
}

function getBuiltinSkillsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  // Works from both `src/state/` (vitest/tsx) and `dist/state/` (compiled)
  return resolve(here, '..', '..', 'skills')
}

function parseFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
  if (!m) return { body: raw.trim() }
  const fm = m[1]!
  const body = m[2]!.trim()
  const getField = (key: string) => {
    const fmMatch = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(fm)
    if (!fmMatch) return undefined
    const val = fmMatch[1]!.trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      return val.slice(1, -1)
    }
    return val
  }
  return { name: getField('name'), description: getField('description'), body }
}

function loadEmbeddedSkills(out: Map<string, LoadedSkill>): void {
  for (const item of EMBEDDED_SKILLS) {
    const parsed = parseFrontmatter(item.markdown)
    const name = parsed.name || item.dirName
    out.set(name, {
      name,
      description: parsed.description || 'Domain skill',
      source: 'builtin',
      dir: `<builtin>/${item.dirName}`,
      body: parsed.body,
    })
  }
}

function scanSkillDir(
  root: string,
  source: 'builtin' | 'user' | 'project',
  out: Map<string, LoadedSkill>,
  read: (path: string) => string | null = (path) => readFileSync(path, 'utf8'),
): void {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const skillMd = join(dir, 'SKILL.md')
    if (!existsSync(skillMd)) continue
    try {
      const text = read(skillMd)
      if (text === null) continue
      const parsed = parseFrontmatter(text)
      const name = parsed.name || entry.name
      out.set(name, {
        name,
        description: parsed.description || 'Domain skill',
        source,
        dir,
        body: parsed.body,
      })
    } catch {
      // skip unreadable skill
    }
  }
}

export function discoverSkills(cwd: string): Map<string, LoadedSkill> {
  const map = new Map<string, LoadedSkill>()
  loadEmbeddedSkills(map)
  scanSkillDir(getBuiltinSkillsDir(), 'builtin', map)
  scanSkillDir(join(getHomeDir(), 'skills'), 'user', map)
  scanSkillDir(join(cwd, '.sagent', 'skills'), 'project', map, (path) =>
    readProjectMarkdown(cwd, path),
  )
  return map
}

export function listSkillSummaries(cwd: string): SkillSummary[] {
  return [...discoverSkills(cwd).values()].map(({ body: _b, ...summary }) => summary)
}

export function loadSkill(cwd: string, name: string): LoadedSkill | null {
  const all = discoverSkills(cwd)
  return (
    all.get(name) ??
    [...all.values()].find((s) => s.name.toLowerCase() === name.toLowerCase()) ??
    null
  )
}
