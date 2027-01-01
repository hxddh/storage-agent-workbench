/** The desktop app: what it asks before it quits, and what it tells a person who looked away. */
import { afterEach, describe, expect, it } from 'vitest'
import { claimChange, insertChange, runningHere } from '../src/change/store.js'
import type { Change } from '../src/change/types.js'
import { getDb } from '../src/state/db.js'
import { startWebServer } from '../src/web/server.js'
import { endedText, LongWork, progressOf } from '../web/src/desktop.js'
import type { TransferJob } from '../web/src/types.js'
import { freshHome } from './helpers/home.js'

const closers: Array<() => unknown> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

describe('running changes', () => {
  it('counts those of this process, and only for a caller with the token', async () => {
    const env = freshHome()
    closers.push(env.cleanup)
    const srv = await startWebServer({ cwd: env.home, mode: 'default', port: 0, token: 'tok-1234' })
    closers.push(srv.close)
    const ask = async () => {
      const res = await fetch(`${srv.url}/api/running`, {
        headers: { authorization: 'Bearer tok-1234' },
      })
      return (await res.json()) as { changes: number }
    }
    expect(await ask()).toEqual({ changes: 0 })
    expect((await fetch(`${srv.url}/api/running`)).status).toBe(401)
    // Another program, like the command line, goes on when this one quits.
    getDb()
      .prepare('INSERT INTO change (id, created_at, status, owner, body) VALUES (?, ?, ?, ?, ?)')
      .run('chg_other', new Date().toISOString(), 'applying', `1:other:${Date.now()}`, '{}')
    expect(runningHere()).toBe(0)
    insertChange({
      id: 'chg_mine',
      createdAt: new Date().toISOString(),
      status: 'pending',
    } as Change)
    claimChange('chg_mine')
    expect(await ask()).toEqual({ changes: 1 })
  })
})

const job = (over: Partial<TransferJob>) =>
  ({
    status: 'running',
    bytesTotal: 0,
    bytesDone: 0,
    itemsTotal: 0,
    itemsDone: 0,
    ...over,
  }) as TransferJob

describe('the Dock icon', () => {
  it('shows all running transfers as one', () => {
    expect(progressOf([])).toBeNull()
    expect(progressOf([job({ status: 'completed', bytesTotal: 1, bytesDone: 1 })])).toBeNull()
    expect(progressOf([job({})])).toBe(0)
    expect(
      progressOf([job({ bytesTotal: 10, bytesDone: 10 }), job({ itemsTotal: 4, itemsDone: 2 })]),
    ).toBe(0.75)
  })
})

describe('a notification', () => {
  it('comes once, for work that took long', () => {
    const work = new LongWork()
    work.see({ id: 'a', status: 'applying' }, 0)
    expect(work.see({ id: 'a', status: 'applied' }, 12_000)).toBe(true)
    // The next file of the same upload began before the gap was over.
    work.see({ id: 'b', status: 'applying' }, 12_500)
    expect(work.take(12_000)).toEqual([])
    expect(work.see({ id: 'b', status: 'applied' }, 25_000)).toBe(true)
    expect(work.take(25_000).map((c) => c.id)).toEqual(['a', 'b'])

    work.see({ id: 'c', status: 'applying' }, 30_000)
    expect(work.see({ id: 'c', status: 'applied' }, 31_000)).toBe(true)
    expect(work.take(31_000)).toEqual([])
    // Began before the page was there, or belongs to another program.
    expect(work.see({ id: 'x', status: 'applied' }, 99_000)).toBe(false)
    expect(work.see({}, 99_000)).toBe(false)
  })

  it('says when something was not done', () => {
    const ok = { id: 'a', status: 'applied', title: 'Delete 3 objects' } as const
    expect(endedText([ok], 'en')).toEqual(['Finished', 'Delete 3 objects'])
    expect(endedText([ok, { ...ok, status: 'failed' }], 'zh')).toEqual([
      '修改已结束，有未完成的部分',
      '共 2 项修改',
    ])
  })
})
