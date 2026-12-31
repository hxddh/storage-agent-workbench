/** The workbench behaves like an app: views keep their state, and keys, menus and Back work. */
import type { Page } from '@playwright/test'
import { startS3Server } from '../test/helpers/s3-server.js'
import {
  browse,
  bucket,
  changeDialog,
  discardDialog,
  expect,
  inspector,
  openGovernance,
  patchJson,
  row,
  test,
} from './fixtures.js'

const nav = (page: Page, name: string | RegExp) => page.locator('nav').getByRole('button', { name })
const chosen = (page: Page) => page.locator('main input[type="checkbox"]:checked')
const menu = (page: Page) => page.getByRole('menu')
const BUCKET = 'prod-datalake'

/** Many files in one folder, so that the list scrolls. */
const many = (page: Page) =>
  patchJson(page, '**/api/objects?**', (body) => {
    body.objects = Array.from({ length: 180 }, (_, i) => ({
      key: `f-${String(i).padStart(3, '0')}.txt`,
      name: `f-${String(i).padStart(3, '0')}.txt`,
      isFolder: false,
      size: i,
      storageClass: 'STANDARD',
    }))
  })

test('a view comes back as it was left, without reading again', async ({ page, open }) => {
  await many(page)
  await open()
  const filter = page.locator('main header:visible input[placeholder]').first()
  await filter.fill('f-')
  await row(page, 'f-000.txt').evaluate((line) => {
    const el = line.closest('.overflow-y-auto')!
    el.setAttribute('data-e2e-list', '')
    el.scrollTop = 3000
  })
  await expect(row(page, 'f-070.txt')).toBeVisible()

  await openGovernance(page, 'audit')
  await expect(page.getByTestId('audit-at')).toBeVisible()
  await page.locator('main header:visible').getByRole('button', { name: '桶配置' }).click()
  await expect(page.getByLabel('存储桶策略 (Bucket Policy JSON)')).toBeVisible()
  await nav(page, '洞察').click()
  await expect(page.getByTestId('read-at')).toBeVisible()

  const asked: string[] = []
  page.on('request', (r) => {
    if (/\/api\/(objects|audit|analytics|lakehouse)/.test(r.url())) asked.push(r.url())
  })
  await nav(page, '文件').click()
  await expect(filter).toHaveValue('f-')
  await expect(row(page, 'f-070.txt')).toBeVisible()
  expect(await page.locator('[data-e2e-list]').evaluate((el) => el.scrollTop)).toBe(3000)
  await nav(page, '治理').click()
  await expect(page.getByLabel('存储桶策略 (Bucket Policy JSON)')).toBeVisible()
  await nav(page, '洞察').click()
  await expect(page.getByTestId('read-at')).toBeVisible()
  expect(asked).toEqual([])
  await page.locator('main header:visible').getByRole('button', { name: '重新扫描' }).click()
  await expect.poll(() => asked.length).toBeGreaterThan(0)
})

test('a view follows to another bucket once it is opened again', async ({ page, open }) => {
  await open()
  await openGovernance(page, 'audit')
  await expect(page.getByTestId('audit-at')).toBeVisible()
  await nav(page, '文件').click()
  await bucket(page, 'media-cdn-assets').click()
  const audit = page.waitForRequest('**/api/audit')
  await nav(page, '治理').click()
  expect((await audit).postDataJSON()).toMatchObject({ bucket: 'media-cdn-assets' })
})

test('Back and Forward go through the places of the app', async ({ page, open }) => {
  await open()
  await browse(page, 'reports')
  await expect(row(page, 'storage-cost-summary.csv')).toBeVisible()
  await nav(page, '洞察').click()
  await bucket(page, 'media-cdn-assets').click()
  await expect(page.locator('main header:visible')).toContainText('media-cdn-assets')
  await page.goBack()
  await expect(page.locator('main header:visible')).toContainText(BUCKET)
  await page.goBack()
  await expect(row(page, 'storage-cost-summary.csv')).toBeVisible()
  await page.goBack()
  await expect(row(page, 'events')).toBeVisible()
  await page.goForward()
  await expect(row(page, 'storage-cost-summary.csv')).toBeVisible()
  await page.goBack()
  await page.goBack()
  await expect(page.locator('main').getByRole('heading', { name: '目标' })).toBeVisible()
})

test('Back asks before it drops an edit, and stays when the answer is no', async ({
  page,
  open,
  api,
}) => {
  await api.put(BUCKET, 'notes/a.json', '{"start":1}')
  await open()
  await browse(page, 'notes', 'a.json')
  await inspector(page).getByRole('button', { name: '编辑' }).click()
  const editor = inspector(page).locator('textarea')
  await editor.fill('{"draft":1}')
  await page.goBack()
  await page.getByTestId('discard-dialog').getByRole('button', { name: '继续编辑' }).click()
  await expect(editor).toHaveValue('{"draft":1}')
  await page.goBack()
  await page.getByTestId('discard-confirm').click()
  await expect(row(page, 'events')).toBeVisible()
})

test('files are chosen and deleted as in a file manager', async ({ page, open }) => {
  await many(page)
  await open()
  await row(page, 'f-001.txt').click({ modifiers: ['ControlOrMeta'] })
  await expect(inspector(page)).toHaveCount(0)
  await row(page, 'f-004.txt').click({ modifiers: ['Shift'] })
  await expect(chosen(page)).toHaveCount(4)
  await row(page, 'f-002.txt').click({ modifiers: ['ControlOrMeta'] })
  await expect(chosen(page)).toHaveCount(3)
  // The focus is in a checkbox now, which is not a text field.
  await row(page, 'f-006.txt').getByRole('checkbox').click()
  await page.keyboard.press('ControlOrMeta+a')
  await expect(page.locator('main').getByText('180 ', { exact: false }).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(chosen(page)).toHaveCount(0)
  await row(page, 'f-001.txt').click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await expect(chosen(page)).toHaveCount(3)
  expect(await page.evaluate(() => String(getSelection()))).toBe('')
})

test('Delete asks first, and goes through', async ({ page, open, api }) => {
  await api.put(BUCKET, 'notes/a.txt', 'a')
  await api.put(BUCKET, 'notes/b.txt', 'b')
  await open()
  await browse(page, 'notes')
  await row(page, 'a.txt').click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('Delete')
  await expect(changeDialog(page)).toBeVisible()
  expect(await api.read(BUCKET, 'notes/a.txt')).toBe('a')
  await changeDialog(page).getByTestId('change-confirm').click()
  await expect(row(page, 'a.txt')).toHaveCount(0)
  expect(await api.read(BUCKET, 'notes/b.txt')).toBe('b')
})

test('menus open on folders, files and buckets, and take the arrow keys', async ({
  page,
  open,
}) => {
  await open()
  await row(page, 'events').click({ button: 'right' })
  await expect(menu(page).getByRole('menuitem').first()).toHaveText('打开')
  await page.keyboard.press('ArrowDown')
  await expect(menu(page).getByRole('menuitem').first()).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(menu(page).getByRole('menuitem').last()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)

  await row(page, 'events').click({ button: 'right' })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(row(page, 'events')).toHaveCount(0)
  await page.goBack()

  await bucket(page, 'media-cdn-assets').click({ button: 'right' })
  await menu(page).getByRole('menuitem', { name: '打开治理' }).click()
  await expect(page.getByTestId('audit-at')).toBeVisible()
  await expect(page.locator('main header:visible').getByText('安全与成本体检')).toBeVisible()
})

test.describe('the look', () => {
  const isDark = (page: Page) =>
    page.evaluate(() => document.documentElement.classList.contains('dark'))

  test('follows the system until the person chooses', async ({ page, open }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await open()
    expect(await isDark(page)).toBe(false)
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(() => isDark(page)).toBe(true)
    await page.getByTitle('切换深浅主题').click()
    await expect.poll(() => isDark(page)).toBe(false)
    await page.reload()
    await expect(page.locator('main header:visible')).toBeVisible()
    expect(await isDark(page)).toBe(false)
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('dialog').getByRole('textbox').fill('跟随系统')
    await page.keyboard.press('Enter')
    await expect.poll(() => isDark(page)).toBe(true)
  })

  test('has at most one main button on a page', async ({ page, open }) => {
    await open()
    const main = page.locator('main .btn-primary:visible')
    expect(await main.count()).toBeLessThanOrEqual(1)
    await openGovernance(page, 'audit')
    await expect(page.getByTestId('fix-all')).toBeVisible()
    await expect(main).toHaveCount(1)
    await page.locator('main header:visible').getByRole('button', { name: '桶配置' }).click()
    await expect(page.getByLabel('存储桶策略 (Bucket Policy JSON)')).toBeVisible()
    await expect(main).toHaveCount(0)
    await nav(page, '首页').click()
    await expect(page.locator('main').getByRole('heading', { name: '目标' })).toBeVisible()
    expect(await main.count()).toBeLessThanOrEqual(1)
  })
})

test('shortcuts are written for this system', async ({ page, open, browserName }) => {
  test.skip(browserName !== 'chromium')
  for (const [platform, key] of [
    ['Win32', 'Ctrl+K'],
    ['MacIntel', '⌘K'],
  ] as const) {
    await page.addInitScript(
      (p) => Object.defineProperty(navigator, 'platform', { get: () => p, configurable: true }),
      platform,
    )
    await open()
    await expect(page.locator('aside kbd').first()).toHaveText(key)
  }
})

test('the sidebar can be made wider, and stays so', async ({ page, open }) => {
  await open()
  const width = async () => Math.round((await page.locator('aside').boundingBox())!.width)
  expect(await width()).toBe(248)
  const handle = page.getByRole('separator', { name: '侧边栏宽度' })
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + 3, 300)
  await page.mouse.down()
  await page.mouse.move(360, 300, { steps: 4 })
  await page.mouse.up()
  expect(await width()).toBe(360)
  await page.reload()
  await expect(page.locator('main header:visible')).toBeVisible()
  expect(await width()).toBe(360)
  await handle.dblclick()
  expect(await width()).toBe(248)
})

test('an object that is gone is said once, in the language of the app', async ({
  page,
  open,
  api,
  expectFailure,
}) => {
  await api.put(BUCKET, 'notes/gone.txt', 'x')
  await open()
  await browse(page, 'notes')
  await expect(row(page, 'gone.txt')).toBeVisible()
  expectFailure(/objects\/(stat|preview)/)
  await page.route('**/api/objects/{stat,preview}?**', (route) =>
    route.fulfill({ status: 404, json: { error: `Object not found: ${BUCKET}/notes/gone.txt` } }),
  )
  await row(page, 'gone.txt').click()
  await expect(page.getByText(`找不到这个对象：${BUCKET}/notes/gone.txt`)).toHaveCount(1)
  await expect(page.getByText(/Object not found/)).toHaveCount(0)
})

test('a kept view does not miss what was changed while another bucket was open', async ({
  page,
  open,
  api,
}) => {
  await api.put(BUCKET, 'gone.txt', 'x')
  await open()
  await expect(row(page, 'gone.txt')).toBeVisible()
  await nav(page, '洞察').click()
  await bucket(page, 'media-cdn-assets').click()
  const seen = page.waitForResponse('**/api/state')
  await api.change(BUCKET, { type: 'delete', items: [{ key: 'gone.txt' }] })
  await seen
  await bucket(page, BUCKET).click()
  await nav(page, '文件').click()
  await expect(row(page, 'events')).toBeVisible()
  await expect(row(page, 'gone.txt')).toHaveCount(0)
})

test('nothing of the old account stays when a connection is replaced', async ({
  page,
  open,
  api,
  expectFailure,
}) => {
  expectFailure(/.*/)
  const servers = [await startS3Server(), await startS3Server()] as const
  servers[0].buckets.set('data', new Map([['of-old.txt', Buffer.from('a')]]))
  servers[1].buckets.set('data', new Map([['of-new.txt', Buffer.from('b')]]))
  const connection = (i: 0 | 1) => ({
    name: 'mine',
    provider: 'minio',
    region: 'us-east-1',
    endpoint: servers[i].endpoint,
    accessKeyId: 'AK',
    secretAccessKey: 'SKSKSKSK',
  })
  await open()
  await api.post('/api/connections', connection(0))
  await page.reload()
  await page.locator('aside').getByText('mine', { exact: true }).click()
  await bucket(page, 'data').click()
  await expect(row(page, 'of-old.txt')).toBeVisible()
  await nav(page, '洞察').click()
  await bucket(page, BUCKET).click()

  await page.route('**/api/connections', (r) =>
    r.request().method() === 'POST'
      ? r.continue({ postData: JSON.stringify({ ...connection(1), replace: true }) })
      : r.continue(),
  )
  await page.locator('aside').getByRole('button', { name: '连接云存储' }).last().click()
  const dialog = page.getByRole('dialog')
  for (const field of await dialog.locator('input:visible:not([type="checkbox"])').all()) {
    await field.fill('mine')
  }
  await dialog.getByRole('button', { name: '保存连接' }).click()
  await expect(dialog).toHaveCount(0)
  await bucket(page, 'data').click()
  await nav(page, '文件').click()
  await expect(row(page, 'of-new.txt')).toBeVisible()
  await expect(row(page, 'of-old.txt')).toHaveCount(0)
  for (const s of servers) s.close()
})

test('checking all buckets keeps the settings that are being edited', async ({ page, open }) => {
  await open()
  await openGovernance(page, 'config')
  const policy = page.getByLabel('存储桶策略 (Bucket Policy JSON)')
  await policy.fill('{"my":"draft"}')
  const tab = (name: string) =>
    page.locator('main header:visible').getByRole('button', { name }).click()
  await tab('安全与成本体检')
  await page.getByRole('checkbox', { name: '所有桶' }).check()
  await expect(page.getByTestId('audit-at')).toBeVisible()
  await tab('桶配置')
  await expect(policy).toHaveValue('{"my":"draft"}')
})

test('Delete is about the files only when the list has the keys', async ({ page, open, api }) => {
  await api.put(BUCKET, 'z.txt', 'x')
  await patchJson(page, '**/api/state', (b) => {
    for (const c of b.connections) c.builtIn = false
  })
  await open()
  await row(page, 'z.txt').getByRole('checkbox').check()
  await nav(page, '文件').focus()
  await page.keyboard.press('Delete')
  await expect(changeDialog(page)).toHaveCount(0)
  await page.locator('aside button[title="连接体检"]').first().dispatchEvent('click')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await page.keyboard.press('Delete')
  await expect(changeDialog(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // Choosing everything gives the keys to the list.
  await nav(page, '文件').focus()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await expect(changeDialog(page)).toBeVisible()
})

test('Back pressed twice at an edit still works afterwards', async ({ page, open, api }) => {
  await api.put(BUCKET, 'notes/a.json', '{"start":1}')
  await open()
  await browse(page, 'notes', 'a.json')
  await inspector(page).getByRole('button', { name: '编辑' }).click()
  await inspector(page).locator('textarea').fill('{"draft":1}')
  const back = () => page.evaluate(() => history.back())
  const step = () => page.evaluate(() => (history.state as { step: number }).step)
  const start = await step()
  await back()
  await expect(discardDialog(page)).toBeVisible()
  await back()
  await expect.poll(step).toBe(start - 1)
  await discardDialog(page).getByRole('button', { name: '继续编辑' }).click()
  await expect.poll(step).toBe(start)
  await back()
  await expect(discardDialog(page)).toBeVisible()
  await page.getByTestId('discard-confirm').click()
  await expect(row(page, 'events')).toBeVisible()
})
