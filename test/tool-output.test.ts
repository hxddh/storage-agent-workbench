import { describe, expect, it } from 'vitest'
import { toolText } from '../src/tools/output.js'

describe('tool output', () => {
  it('says exactly what it left out of a long result', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ key: `logs/${i}.json`, size: i }))
    const text = toolText({ bucket: 'b', rows })
    expect(text.length).toBeLessThan(40_000)
    const out = JSON.parse(text)
    expect(out.outputCut).toEqual([`rows: showing ${out.rows.length} of 5000`])
    expect(out.rows[0]).toEqual({ key: 'logs/0.json', size: 0 })
    expect(out.bucket).toBe('b')
  })

  it('leaves a short result alone and removes credentials', () => {
    expect(JSON.parse(toolText({ rows: [1, 2] }))).toEqual({ rows: [1, 2] })
    const text = toolText({ header: 'Authorization: Bearer supersecrettoken1234567890' })
    expect(text).not.toContain('supersecrettoken1234567890')
  })
})
