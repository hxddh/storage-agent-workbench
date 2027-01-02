import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { describe, expect, it } from 'vitest'
import type { StorageDriver } from '../src/drivers/types.js'
import { type CloudSqlOptions, queryCloudObjectSql } from '../src/engine/sql.js'

function fakeDriver(body: string | Uint8Array) {
  const bytes = Buffer.from(body)
  const seen = { bytes: 0, reads: 0, stats: 0, etag: (_n: number) => 'v1' }
  const driver = {
    async statObject(_b: string, key: string) {
      return { key, size: bytes.length, etag: seen.etag(++seen.stats), metadata: {}, tags: {} }
    },
    async getObjectRange(_b: string, _k: string, start: number, end: number) {
      seen.reads++
      seen.bytes += end - start + 1
      return new Uint8Array(bytes.subarray(start, end + 1))
    },
  } as unknown as StorageDriver
  return { driver, seen }
}
const query = (key: string, body: string | Uint8Array, sql: string, opts?: CloudSqlOptions) =>
  queryCloudObjectSql(fakeDriver(body).driver, 'b', key, sql, opts)
const csv = (body: string, sql: string, opts?: CloudSqlOptions) => query('a.csv', body, sql, opts)
const values = async (res: ReturnType<typeof query>) =>
  (await res).rows.map((r) => Object.values(r))

const FOREVER = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c)'

describe('SQL results', () => {
  const people = 'name,size,zip,e\na,1,07001,\nb,3,7001,2\nc,2,10001,5\n'

  it('orders by columns and aggregates that are not selected', async () => {
    expect(await values(csv(people, 'SELECT name FROM data ORDER BY size DESC'))).toEqual([
      ['b'],
      ['c'],
      ['a'],
    ])
    expect(
      await values(csv(people, 'SELECT name FROM data GROUP BY name ORDER BY SUM(size) LIMIT 1')),
    ).toEqual([['a']])
  })

  it('finds MIN and MAX of text and keeps AVG precise', async () => {
    expect(await values(csv(people, 'SELECT MIN(name), MAX(name) FROM data'))).toEqual([['a', 'c']])
    expect(await values(csv('v\n0.001\n0.002\n0.003\n', 'SELECT AVG(v) FROM data'))).toEqual([
      [0.002],
    ])
  })

  it('treats empty cells as NULL and keeps leading zeros', async () => {
    const sql =
      "SELECT COUNT(e), (SELECT COUNT(*) FROM data WHERE e < 3), (SELECT COUNT(*) FROM data WHERE zip = '07001') FROM data"
    expect(await values(csv(people, sql))).toEqual([[2, 1, 1]])
    expect(await values(csv(people, 'SELECT zip FROM data LIMIT 1'))).toEqual([['07001']])
  })

  it('divides decimals as decimals and says when a column is only mostly numeric', async () => {
    const res = await csv('p,q\n1.50,1\n2.00,2\n3.00,N/A\n', 'SELECT p / 2, q FROM data')
    expect(res.rows[1]).toEqual({ 'p / 2': 1, q: 2 })
    expect(res.notes.join()).toContain('count as empty')
    const text = await csv('q\n1\n2\nabc\n', 'SELECT MAX(q) FROM data')
    expect(text.notes.join()).toContain('"q" is text')
  })

  it('keeps 64-bit integers exact in JSONL, nested values included', async () => {
    const body =
      '{"id":9007199254740993,"o":{"n":12345678901234567890}}\n{"id":9007199254740992,"o":null}\n'
    const res = await query(
      'a.jsonl',
      body,
      'SELECT id, o, MAX(id) OVER () AS m FROM data WHERE id = 9007199254740993',
    )
    expect(res.rows).toEqual([
      { id: '9007199254740993', o: '{"n":12345678901234567890}', m: '9007199254740993' },
    ])
  })

  it('keeps digits SQLite cannot hold in an _exact column', async () => {
    const res = await query('a.jsonl', '{"n":123456789012345678901234567890}', 'SELECT * FROM data')
    expect(res.rows[0]).toMatchObject({ n_exact: '123456789012345678901234567890' })
    expect(res.notes.join()).toContain('n_exact')
  })

  it('names duplicate and case-colliding columns apart', async () => {
    const res = await csv('id,ID,id_2\n1,2,3\n', 'SELECT * FROM data')
    expect(res.rows).toEqual([{ id: 1, ID_3: 2, id_2: 3 }])
    const dup = await csv('a\n1\n', 'SELECT a, a FROM data')
    expect(dup.rows).toEqual([{ a: 1, a_2: 1 }])
  })

  it('counts every result row but returns only the requested ones', async () => {
    const body = `n\n${Array.from({ length: 3000 }, (_, i) => i).join('\n')}`
    const res = await csv(body, 'SELECT n FROM data', { maxResultRows: 2 })
    expect(res).toMatchObject({ totalMatched: 3000, resultTruncated: true, engine: 'sqlite' })
    expect(res.rows).toEqual([{ n: 0 }, { n: 1 }])
    const partial = await csv(body, 'SELECT COUNT(*) AS n FROM data', { maxScanRows: 10 })
    expect(partial).toMatchObject({ rows: [{ n: 10 }], scannedRows: 10, truncatedSource: true })
    const endless = await csv('a\n1\n', `${FOREVER} SELECT x FROM c`, { maxResultRows: 3 })
    expect(endless.rows).toHaveLength(3)
    expect(endless.totalMatched).toBeUndefined()
    expect(endless.resultTruncated).toBe(true)
  })

  it('reports skipped lines and damaged gzip data', async () => {
    const bad = await query('a.jsonl', '{"a":1}\nnope\n{"a":2}\n', 'SELECT SUM(a) AS s FROM data')
    expect(bad.rows).toEqual([{ s: 3 }])
    expect(bad.notes.join()).toContain('1 line(s)')
    const gz = gzipSync(
      Array.from({ length: 60_000 }, (_, i) => `{"i":${i},"r":"${Math.sin(i)}"}`).join('\n'),
    )
    const cut = await query(
      'a.jsonl.gz',
      gz.subarray(0, gz.length / 2),
      'SELECT COUNT(*) AS n FROM data',
      { maxScanRows: 50_000 },
    )
    expect(cut.truncatedSource).toBe(true)
    expect(cut.notes.join()).toContain('damaged')
  })
})

describe('Parquet SQL', () => {
  const rows = 20_000
  const parquet = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: 'k', data: Array.from({ length: rows }, (_, i) => i), type: 'INT32' },
        {
          name: 'ts',
          data: Array.from({ length: rows }, (_, i) => new Date(1_704_099_600_000 + i * 3_600_000)),
          type: 'TIMESTAMP',
        },
        { name: 'ok', data: Array.from({ length: rows }, (_, i) => i % 2 === 0), type: 'BOOLEAN' },
        { name: 'ratio', data: Array.from({ length: rows }, () => 3), type: 'DOUBLE' },
        {
          name: 'noise',
          data: Array.from({ length: rows }, (_, i) => `${Math.sin(i)}${Math.cos(i)}`.repeat(4)),
          type: 'STRING',
        },
      ],
    }),
  )

  it('reads only the columns the query names', async () => {
    const all = fakeDriver(parquet)
    await queryCloudObjectSql(all.driver, 'b', 'a.parquet', 'SELECT * FROM data LIMIT 1')
    const one = fakeDriver(parquet)
    const res = await queryCloudObjectSql(
      one.driver,
      'b',
      'a.parquet',
      'SELECT MAX(K) m FROM data',
      {
        maxScanRows: 50_000,
      },
    )
    expect(res).toMatchObject({ rows: [{ m: rows - 1 }], truncatedSource: false })
    expect(one.seen.bytes).toBeLessThan(all.seen.bytes / 2)
  })

  it('counts all rows from the footer without scanning', async () => {
    const res = await query('a.parquet', parquet, 'SELECT COUNT(*) AS n FROM data', {
      maxScanRows: 5,
    })
    expect(res).toMatchObject({ rows: [{ n: rows }], truncatedSource: false })
  })

  it('compares timestamps as times, keeps booleans and doubles usable', async () => {
    const range = await query(
      'a.parquet',
      parquet,
      'SELECT MIN(ts), typeof(ratio), ratio / 2 FROM data',
    )
    expect(Object.values(range.rows[0]!)).toEqual(['2024-01-01 09:00:00', 'real', 1.5])
    const sql = "SELECT k FROM data WHERE ts >= '2024-01-01 10:00:00' AND ok LIMIT 1"
    const res = await query('a.parquet', parquet, sql)
    expect(res.rows).toEqual([{ k: 2 }])
    expect(res.notes.join()).toContain('Booleans are 1 and 0: ok')
    await expect(
      query('a.parquet', parquet, "SELECT k FROM data WHERE ts > '2024-01-01T10:00:00Z'"),
    ).rejects.toThrow('2024-01-31 09:00:00')
  })

  it('refuses to mix two versions of an object', async () => {
    const { driver, seen } = fakeDriver(parquet)
    seen.etag = (n) => `v${n}`
    await expect(
      queryCloudObjectSql(driver, 'b', 'a.parquet', 'SELECT k FROM data'),
    ).rejects.toThrow('changed while')
  })
})

describe('SQL safety', () => {
  const body = 'name,size\na,1\n'

  it.each([
    ["ATTACH DATABASE '/tmp/x.db' AS x", 'Only read-only'],
    ['PRAGMA query_only = OFF', 'Only read-only'],
    ['DELETE FROM data', 'Only read-only'],
    ['WITH q AS (SELECT 1) DELETE FROM data', 'Only read-only'],
    ["SELECT load_extension('x') FROM data", 'Only read-only'],
    ['SELECT 1; SELECT 2', 'one SQL statement'],
    ["SELECT ';' ; /* ; */ DROP TABLE data", 'one SQL statement'],
    ['SELECT name FROM data WHERE size = ?', 'parameters'],
    ["SELECT 'abc", 'Unterminated'],
    ['SELECT * FROM other', 'table "data"'],
    ['SELECT size FROM data WHERE nope < 1', 'Unknown column nope. Columns: name, size'],
    ['SELECT "nope" FROM data', 'Unknown column "nope"'],
    ['SELECT FROM data WHERE', 'SQL error'],
  ])('rejects %s', async (sql, message) => {
    await expect(csv(body, sql)).rejects.toThrow(message)
  })

  it('accepts comments, trailing semicolons and semicolons in text', async () => {
    const sql = "-- top; rows\nSELECT ';''' AS s, \"name\", [size] FROM data /* ; */ ; ; -- end"
    expect((await csv(body, sql)).rows).toEqual([{ s: ";'", name: 'a', size: 1 }])
  })

  it('kills a runaway query, a memory hog and an aborted query', async () => {
    const message = (sql: string, opts?: CloudSqlOptions) =>
      csv(body, `${FOREVER} ${sql}`, opts).then(
        () => 'finished',
        (err: Error) => err.message,
      )
    const slow = message('SELECT COUNT(*) FROM c')
    expect(await message('SELECT group_concat(hex(randomblob(1000000))) FROM c')).toContain(
      'too much memory',
    )
    const abort = new AbortController()
    setTimeout(() => abort.abort(new Error('user stopped it')), 300)
    expect(await message('SELECT COUNT(*) FROM c', { signal: abort.signal })).toBe(
      'user stopped it',
    )
    expect(await slow).toContain('10 seconds')
    // Every slot was given back.
    await Promise.all(Array.from({ length: 6 }, () => csv(body, 'SELECT 1 FROM data')))
  })
})

describe('inside a compiled binary', () => {
  const bunCheck = spawnSync('bun', ['--version'], { encoding: 'utf8' })
  const bunParts = (bunCheck.stdout || '').trim().split('.').map(Number)
  const hasBun =
    bunCheck.status === 0 &&
    bunParts.length >= 3 &&
    (bunParts[0]! > 1 ||
      (bunParts[0] === 1 && (bunParts[1]! > 4 || (bunParts[1] === 4 && bunParts[2]! >= 5))))

  it.skipIf(!hasBun)('runs SQL when the app itself is the only executable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v61-sql-'))
    try {
      const entry = join(dir, 'app.ts')
      const binary = join(dir, 'app')
      writeFileSync(
        entry,
        `import { queryCloudObjectSql } from ${JSON.stringify(resolve(import.meta.dirname, '../src/engine/sql.ts'))}
const body = new TextEncoder().encode('{"id":9007199254740993}\\n')
const driver = {
  statObject: async () => ({ size: body.length, metadata: {}, tags: {} }),
  getObjectRange: async (_b, _k, s, e) => body.slice(s, e + 1),
}
const run = (sql) => queryCloudObjectSql(driver, 'b', 'a.jsonl', sql).catch((e) => ({ rows: e.message }))
console.log(JSON.stringify([
  (await run('SELECT id FROM data')).rows,
  (await run('SELECT "nope" FROM data')).rows,
  (await run('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT group_concat(hex(randomblob(1000000))) FROM c')).rows,
]))
`,
      )
      execFileSync('bun', ['build', entry, '--compile', '--minify', '--outfile', binary], {
        stdio: 'pipe',
      })
      const out = execFileSync(binary, [], { encoding: 'utf8', cwd: dir, env: { SECRET: 'x' } })
      const [exact, unknown, hog] = JSON.parse(out)
      expect(exact).toEqual([{ id: '9007199254740993' }])
      expect(unknown).toContain('Unknown column')
      expect(hog).toContain('too much memory')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
