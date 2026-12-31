/** Which connection is meant: the default one, and the one the assistant is asked about. */
import type { Page } from '@playwright/test'
import { bucket, expect, inspector, patchJson, row, test } from './fixtures.js'

const line = (page: Page, name: string) => page.locator('aside div.group').filter({ hasText: name })
const start = async (page: Page) => {
  await page.addInitScript(() => localStorage.setItem('sagent.lang', 'zh'))
  await page.goto('/?token=sagent_e2e_token')
}
const menu = (page: Page) => page.getByRole('menu')
const add = (name: string) => ({
  name,
  provider: 's3-compatible',
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:9',
  accessKeyId: 'not-a-real-key',
  secretAccessKey: 'not-a-real-secret',
})

test('the first connection is the default one until the person says otherwise', async ({
  page,
  api,
}) => {
  await api.post('/api/connections', add('first'))
  await api.post('/api/connections', add('second'))
  for (const name of ['first', 'second']) {
    await page.route(`**/api/buckets?conn=${name}`, (route) =>
      route.fulfill({ json: { buckets: [] } }),
    )
  }
  await start(page)
  await expect(line(page, 'first')).toContainText('默认')
  await expect(line(page, 'second')).not.toContainText('默认')

  await line(page, 'second').click({ button: 'right' })
  await menu(page).getByRole('menuitem', { name: '设为默认连接' }).click()
  await expect(line(page, 'second')).toContainText('默认')
  await expect(line(page, 'first')).not.toContainText('默认')
  await expect(page.getByText('second 现在是默认连接')).toBeVisible()
  const { connections } = await api.get<{ connections: Array<{ id: string; isDefault: boolean }> }>(
    '/api/state',
  )
  expect(connections.filter((c) => c.isDefault).map((c) => c.id)).toEqual(['second'])

  // The menu of a connection also removes it, after a second click.
  await line(page, 'first').click({ button: 'right' })
  await menu(page).getByRole('menuitem', { name: '移除连接' }).click()
  await line(page, 'first').getByRole('button', { name: '移除', exact: true }).click()
  await expect(line(page, 'first')).toHaveCount(0)
})

test('with no bucket open, the assistant is asked about the connection that was opened', async ({
  page,
  api,
}) => {
  await api.post('/api/connections', add('first'))
  await api.post('/api/connections', add('second'))
  for (const name of ['first', 'second']) {
    await page.route(`**/api/buckets?conn=${name}`, (route) =>
      route.fulfill({ json: { buckets: [] } }),
    )
  }
  await patchJson(page, '**/api/state', (state) => {
    state.configured = true
    state.model = 'e2e/test-model'
  })
  const sent: Array<{ workbenchContext: { conn: string; bucket: string } }> = []
  await page.route('**/api/chat', (route) => {
    sent.push(route.request().postDataJSON())
    return route.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: {}\n\n' })
  })
  await start(page)
  await expect(line(page, 'first')).toBeVisible()
  const ask = async () => {
    const box = page.locator('textarea').last()
    if (!(await box.isVisible())) await page.keyboard.press('ControlOrMeta+l')
    await box.fill('我的桶有哪些？')
    await box.press('Enter')
  }
  await ask()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]!.workbenchContext).toMatchObject({ conn: 'first', bucket: '' })
  await line(page, 'second').getByRole('button', { name: 'second' }).click()
  await ask()
  await expect.poll(() => sent.length).toBe(2)
  expect(sent[1]!.workbenchContext).toMatchObject({ conn: 'second', bucket: '' })
})

test('an archived object says what to do instead of offering to try again', async ({
  page,
  open,
  expectFailure,
}) => {
  expectFailure(/api\/objects\/preview/)
  await page.route('**/api/objects/preview**', (route) =>
    route.fulfill({
      status: 409,
      json: {
        code: 'archived',
        error:
          'This object is archived, so its content cannot be read. Restore it in the console of your cloud first, which can take hours and cost money.',
      },
    }),
  )
  await open()
  await row(page, 'reports').click()
  await row(page, 'storage-cost-summary.csv').click()
  const box = inspector(page).getByTestId('inspector-error')
  await expect(box).toContainText('对象已归档')
  await expect(box).toContainText('请先在云厂商的控制台恢复')
  await expect(box.getByRole('button')).toHaveCount(0)
})

test('one reason for many buckets is said once', async ({ page, open }) => {
  const reason = 'This storage does not report the size of a bucket.'
  await patchJson(page, /\/api\/overview/, (o) => {
    for (const b of o.buckets) {
      b.bytes = undefined
      b.objects = undefined
      b.sizeError = reason
    }
  })
  await open()
  await page.locator('nav').getByRole('button', { name: '首页' }).click()
  await expect(page.getByTestId('bucket-row').first()).toBeVisible()
  await expect(page.getByText(/这种存储不提供桶的容量/)).toHaveCount(1)
  await expect(page.getByTestId('size-reason')).toContainText('个桶）：这种存储不提供桶的容量')
  await expect(bucket(page, 'prod-datalake')).toBeVisible()
})

test('the first storage of your own takes the place of the demo', async ({ page, open, api }) => {
  await page.route('**/api/buckets?conn=mine', (route) =>
    route.fulfill({ json: { buckets: [{ name: 'my-bucket' }] } }),
  )
  await page.route('**/api/objects?conn=mine**', (route) =>
    route.fulfill({
      json: { bucket: 'my-bucket', prefix: '', folders: [], objects: [], truncated: false },
    }),
  )
  await page.route('**/api/connections', (r) =>
    r.request().method() === 'POST'
      ? r.continue({ postData: JSON.stringify(add('mine')) })
      : r.continue(),
  )
  await open()
  await page.locator('aside').getByRole('button', { name: '连接云存储' }).last().click()
  const dialog = page.getByRole('dialog')
  for (const field of await dialog.locator('input:visible:not([type="checkbox"])').all()) {
    await field.fill('mine')
  }
  await dialog.getByRole('button', { name: '保存连接' }).click()
  await expect(page.locator('main header:visible').getByTitle('my-bucket')).toBeVisible()
  const { connections } = await api.get<{ connections: Array<{ id: string; isDefault: boolean }> }>(
    '/api/state',
  )
  expect(connections.find((c) => c.isDefault)?.id).toBe('mine')
})
