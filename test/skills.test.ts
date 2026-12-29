import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { listSkillSummaries, loadSkill } from '../src/state/skills.js'

const cwd = mkdtempSync(join(homedir(), 'work-'))
function addSkill(root: string, dir: string, text: string) {
  mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, dir, 'SKILL.md'), text)
}
const skill = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: "About ${name}"\n---\n\n${body}\n`

describe('skills', () => {
  it('ships the built-in skills, listed without their text', () => {
    const skills = listSkillSummaries(cwd)
    expect(skills.filter((s) => s.source === 'builtin').map((s) => s.name)).toEqual(
      expect.arrayContaining([
        's3-403-triage',
        'lakehouse-tables',
        'cost-and-lifecycle',
        'security-and-iac',
        'performance-and-logs',
        'multi-cloud-ops',
      ]),
    )
    for (const s of skills) {
      expect(s.description.length).toBeGreaterThan(20)
      expect(s).not.toHaveProperty('body')
      expect(loadSkill(cwd, s.name)!.body.length).toBeGreaterThan(100)
    }
  })

  it('prefers the project over the user over the built-in skill', () => {
    const user = join(process.env.SAGENT_HOME!, 'skills')
    addSkill(user, 'triage', skill('s3-403-triage', 'user text'))
    expect(loadSkill(cwd, 's3-403-triage')).toMatchObject({ source: 'user', body: 'user text' })
    addSkill(join(cwd, '.sagent', 'skills'), 'x', skill('s3-403-triage', 'project text'))
    expect(loadSkill(cwd, 'S3-403-Triage')).toMatchObject({
      source: 'project',
      description: 'About s3-403-triage',
      body: 'project text',
    })
  })

  it('takes the folder name when a skill has no header, and knows no missing skill', () => {
    addSkill(join(cwd, '.sagent', 'skills'), 'plain', 'just text')
    expect(loadSkill(cwd, 'plain')).toMatchObject({ name: 'plain', body: 'just text' })
    expect(loadSkill(cwd, '../plain')).toBeNull()
  })
})
