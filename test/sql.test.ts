import { describe, expect, it } from 'vitest'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import { type CloudSqlOptions, queryCloudObjectSql } from '../src/engine/sql.js'
import { bucketOf } from './helpers/bucket.js'

const query = (body: string, sql: string, opts?: CloudSqlOptions) =>
  queryCloudObjectSql(bucketOf({ 'a.csv': body }), 'b', 'a.csv', sql, opts)

describe('malformed SQL', () => {
  it.each([
    'SELECT * FROM data WHERE a = ; ; DROP',
    'SELECT * FROM data WHERE a = 1; DROP TABLE users',
    'SELECT * FROM data WHERE a = unquoted_token',
    'SELECT * FROM data WHERE a LIKE unquoted',
    'SELECT * FROM data WHERE ()',
    'SELECT * FROM data WHERE (a = 1',
    'SELECT * FROM data WHERE a = 1))',
    'SELECT * FROM data WHERE a IN (1, , 2)',
    'SELECT * FROM data WHERE a = 1 AND',
    'SELECT * FROM data WHERE OR a = 1',
    'SELECT * FROM data WHERE ??? INVALID ???',
    'SELECT * FROM data GROUP BY',
    'SELECT * FROM data ORDER BY',
    'SELECT * FROM data ORDER BY a BOGUS; DROP',
    'SELECT * FROM data ORDER BY a DESCENDING',
    'SELECT foo bar FROM data',
    'SELECT * AS alias FROM data',
    'SELECT SUM(*) FROM data',
  ])('is refused with rows and without: %s', async (sql) => {
    await expect(query('a,name\n1,x\n2,y\n', sql)).rejects.toThrow()
    await expect(query('a,name\n', sql)).rejects.toThrow()
  })
})

describe('text in SQL', () => {
  const body = [
    'id,name,a,b,msg',
    "1,O'Brien AND x,x,y,ORDER BY id LIMIT 1",
    "2,D'Angelo OR y,x,z,; ; DROP",
    '3,C:\\,x,z,plain',
  ].join('\n')

  it.each([
    ["name = 'O''Brien AND x' AND a = 'x'", [1]],
    ["name = 'D''Angelo OR y' OR id > 2", [2, 3]],
    ["a='x'AND b='y'", [1]],
    ["msg = 'ORDER BY id LIMIT 1'", [1]],
    ["msg = '; ; DROP'", [2]],
    ["name = 'C:\\' AND a = 'x'", [3]],
    ['id IN (\n  1,\n  3\n)', [1, 3]],
  ])('WHERE %s', async (where, ids) => {
    const res = await query(body, `SELECT id FROM data WHERE ${where} ORDER BY id`)
    expect(res.rows.map((r) => r.id)).toEqual(ids)
  })

  it('groups and sorts by an alias', async () => {
    const sql = 'SELECT b AS grp, COUNT(*) AS n FROM data GROUP BY grp ORDER BY COUNT(*) DESC'
    expect((await query(body, sql)).rows).toEqual([
      { grp: 'z', n: 2 },
      { grp: 'y', n: 1 },
    ])
  })
})

describe('SQL limits', () => {
  it('limits the result without scanning fewer rows', async () => {
    const run = (opts: object) =>
      queryCloudObjectSql(
        new SandboxStorageDriver(),
        'prod-datalake',
        'events/dt=2026-12-25/part-00000.parquet',
        'SELECT * FROM data',
        opts,
      )
    const two = await run({ maxResultRows: 2 })
    expect(two.rows).toHaveLength(2)
    expect(two).toMatchObject({ scannedRows: 120, resultTruncated: true, truncatedSource: false })
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 'bad', undefined]) {
      const res = await run({ maxResultRows: bad, maxScanRows: bad })
      expect(res.rows, String(bad)).toHaveLength(120)
    }
  })

  it('treats special property names as ordinary columns', async () => {
    const res = await query('__proto__,constructor,id\nx,y,1\n', 'SELECT * FROM data')
    expect(res.columns).toEqual(['__proto__', 'constructor', 'id'])
    expect(Object.getPrototypeOf(res.rows[0])).toBe(Object.prototype)
    expect(JSON.stringify(res.rows)).toBe('[{"__proto__":"x","constructor":"y","id":1}]')
  })
})
