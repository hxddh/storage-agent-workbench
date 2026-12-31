import type { Page } from '@playwright/test'
import {
  browse,
  bucket,
  changeDialog,
  discardDialog,
  expect,
  inspector,
  openGovernance,
  row,
  test,
} from './fixtures'

const BUCKET = 'prod-datalake'
const KEY = 'notes/a.json'
const editor = (page: Page) => inspector(page).locator('textarea')
const save = (page: Page) => inspector(page).getByRole('button', { name: /保存到云端/ })

async function edit(page: Page, content: string) {
  await browse(page, 'notes', 'a.json')
  await inspector(page).getByRole('button', { name: '编辑' }).click()
  await editor(page).fill(content)
}

test.beforeEach(async ({ api, open }) => {
  await api.put(BUCKET, KEY, '{"start":1}')
  await api.put(BUCKET, 'notes/b.json', '{"other":1}')
  await open()
})

test('saves an inline edit', async ({ page, api }) => {
  await edit(page, '{"edited":true}')
  await save(page).click()
  await expect(page.getByText('已保存 a.json')).toBeVisible()
  await expect(editor(page)).toHaveCount(0)
  await expect(inspector(page).getByText('"edited":')).toBeVisible()
  expect(await api.read(BUCKET, KEY)).toBe('{"edited":true}')
})

test('refuses to save broken JSON', async ({ page, api }) => {
  await edit(page, '{"broken":')
  await editor(page).press('ControlOrMeta+s')
  await expect(page.getByText(/JSON 格式错误/)).toBeVisible()
  await expect(editor(page)).toHaveValue('{"broken":')
  expect(await api.changes()).toHaveLength(2)
})

test('without versioning, saving asks, and Cancel keeps the editor', async ({ page, api }) => {
  await bucket(page, 'media-cdn-assets').click()
  await browse(page, 'config', 'cdn-routes.json')
  await inspector(page).getByRole('button', { name: '编辑' }).click()
  await editor(page).fill('{"ttl":1}')
  await save(page).click()
  await expect(changeDialog(page).getByTestId('risk-overwrite')).toBeVisible()
  await changeDialog(page).getByRole('button', { name: '取消' }).click()
  await expect(editor(page)).toHaveValue('{"ttl":1}')
  expect(await api.read('media-cdn-assets', 'config/cdn-routes.json')).toContain('86400')
})

test('an object changed meanwhile is a conflict and keeps both versions of the text', async ({
  page,
  api,
  expectFailure,
}) => {
  expectFailure(/^409 POST .*\/api\/changes$/)
  await edit(page, '{"mine":1}')
  await api.put(BUCKET, KEY, '{"theirs":1}')
  await save(page).click()
  await expect(page.getByText(/在你打开之后被别人改过/)).toBeVisible()
  await expect(editor(page)).toHaveValue('{"mine":1}')
  expect(await api.read(BUCKET, KEY)).toBe('{"theirs":1}')
})

test('an object changed between the check and the write is a conflict too', async ({
  page,
  api,
}) => {
  await edit(page, '{"mine":1}')
  await page.route('**/api/changes/*/content**', async (route) => {
    await api.put(BUCKET, KEY, '{"theirs":1}')
    await route.continue()
  })
  await save(page).click()
  await expect(changeDialog(page).getByTestId('change-receipt')).toContainText('有冲突，未执行')
  await changeDialog(page).getByText('关闭').click()
  await expect(editor(page)).toHaveValue('{"mine":1}')
  expect(await api.read(BUCKET, KEY)).toBe('{"theirs":1}')
})

test.describe('leaving an unsaved edit', () => {
  const leave: Array<[how: string, go: (page: Page) => Promise<void>]> = [
    ['Esc', (page) => editor(page).press('Escape')],
    ['another row', (page) => row(page, 'b.json').click()],
    ['another bucket', (page) => bucket(page, 'media-cdn-assets').click()],
  ]
  for (const [how, go] of leave) {
    test(`${how} asks, and the edit survives until it is discarded`, async ({ page, api }) => {
      await edit(page, '{"draft":1}')
      await go(page)
      await discardDialog(page).getByRole('button', { name: '继续编辑' }).click()
      await expect(discardDialog(page)).toHaveCount(0)
      await expect(editor(page)).toHaveValue('{"draft":1}')
      await go(page)
      await page.getByTestId('discard-confirm').click()
      await expect(editor(page)).toHaveCount(0)
      expect(await api.read(BUCKET, KEY)).toBe('{"start":1}')
    })
  }

  test('an unchanged editor closes without a question', async ({ page }) => {
    await browse(page, 'notes', 'a.json')
    await inspector(page).getByRole('button', { name: '编辑' }).click()
    await editor(page).press('Escape')
    await expect(editor(page)).toHaveCount(0)
    await expect(discardDialog(page)).toHaveCount(0)
  })

  test('another view keeps the edit, so nothing is asked', async ({ page }) => {
    await edit(page, '{"draft":1}')
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('dialog').getByRole('textbox').fill('数据湖')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('button', { name: /扫描整个存储桶/ })).toBeVisible()
    await expect(discardDialog(page)).toHaveCount(0)
    await page.locator('nav').getByRole('button', { name: '文件' }).click()
    await expect(editor(page)).toHaveValue('{"draft":1}')
  })
})

test.describe('unsaved bucket settings', () => {
  const policy = (page: Page) => page.getByLabel('存储桶策略 (Bucket Policy JSON)')
  const DRAFT = '{"Version":"2012-10-17","Statement":[]}'

  test.beforeEach(async ({ page }) => {
    await openGovernance(page, 'config')
    await policy(page).fill(DRAFT)
  })

  test('stay while other pages are looked at, and are gone once discarded', async ({ page }) => {
    const config = page.locator('main header:visible').getByRole('button', { name: '桶配置' })
    await page
      .locator('main header:visible')
      .getByRole('button', { name: '安全与成本体检' })
      .click()
    await page.locator('nav').getByRole('button', { name: '文件' }).click()
    await page.locator('nav').getByRole('button', { name: '治理' }).click()
    await config.click()
    await expect(policy(page)).toHaveValue(DRAFT)
    await bucket(page, 'media-cdn-assets').click()
    await page.getByTestId('discard-confirm').click()
    await bucket(page, 'prod-datalake').click()
    await config.click()
    await expect(policy(page)).toHaveValue(/LegacyPartnerRead/)
  })

  test('are gone after a refresh from the app menu that discards them', async ({ page }) => {
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent('sagent:menu', { detail: 'refresh' })),
    )
    await page.getByTestId('discard-confirm').click()
    await expect(policy(page)).toHaveValue(/LegacyPartnerRead/)
  })

  test('are kept by a palette command for a tool in the same view', async ({ page }) => {
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('dialog').getByRole('textbox').fill('CORS')
    await page.keyboard.press('Enter')
    await expect(discardDialog(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: '执行跨域探测' })).toBeVisible()
  })
})
