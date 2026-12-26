/**
 * Progressive-Disclosure Skill Loader (`SKILL.md` + bundled executable scripts)
 * and `/learn` self-evolving skill persistence.
 *
 * Discovery priority (highest wins):
 *   1. Project `./.sagent/skills/<name>/SKILL.md`
 *   2. User    `~/.sagent/skills/<name>/SKILL.md`
 *   3. Built-in `<pkg>/skills/<name>/SKILL.md`
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EMBEDDED_SKILLS } from '../generated/assets.js'
import { getHomeDir } from './files.js'

export interface SkillSummary {
  name: string
  description: string
  source: 'builtin' | 'user' | 'project'
  dir: string
  scripts: string[]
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
      scripts:
        name === 's3-403-triage'
          ? ['sagent eval-access']
          : name === 'lakehouse-tables'
            ? ['sagent inspect-table']
            : [],
      body: parsed.body,
    })
  }
}

function scanSkillDir(
  root: string,
  source: 'builtin' | 'user' | 'project',
  out: Map<string, LoadedSkill>,
): void {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const skillMd = join(dir, 'SKILL.md')
    if (!existsSync(skillMd)) continue
    try {
      const parsed = parseFrontmatter(readFileSync(skillMd, 'utf8'))
      const name = parsed.name || entry.name
      const scriptsDir = join(dir, 'scripts')
      const scripts = existsSync(scriptsDir)
        ? readdirSync(scriptsDir)
            .filter((f) => !f.startsWith('.'))
            .map((f) => join(scriptsDir, f))
        : []
      out.set(name, {
        name,
        description: parsed.description || 'Domain skill',
        source,
        dir,
        scripts,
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
  scanSkillDir(join(cwd, '.sagent', 'skills'), 'project', map)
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

export function saveUserSkill(
  name: string,
  description: string,
  body: string,
): { path: string; evolved: boolean } {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (!slug) throw new Error('Skill name must contain letters or numbers.')
  const dir = join(getHomeDir(), 'skills', slug)
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'SKILL.md')
  const evolved = existsSync(filePath)
  const content = `---\nname: ${slug}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${body.trim()}\n`
  writeFileSync(filePath, content, 'utf8')
  return { path: filePath, evolved }
}
