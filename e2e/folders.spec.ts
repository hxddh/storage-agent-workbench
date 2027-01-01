/** What a file manager does with files and folders, here with objects and their prefixes. */
import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import {
  browse,
  changeDialog,
  chosen,
  expect,
  inspector,
  row,
  search,
  select,
  test,
  tool,
} from './fixtures.js'

const BUCKET = 'prod-datalake'
const CDN = 'media-cdn-assets'
const confirm = (page: Page) => page.getByTestId('change-confirm')
const item = (page: Page, name: string | RegExp) => page.getByRole('menuitem', { name })
const transfer = (page: Page) => page.getByTestId('transfer-dialog')

test.beforeEach(async ({ api, open }) => {
  await api.put(BUCKET, 'work/a.txt', 'aaa')
  await api.put(BUCKET, 'work/b.txt', 'bb')
  await api.put(BUCKET, 'work/deep/c.txt', 'c')
  await open()
})

test('one click chooses, and the preview, the keys and the menu follow', async ({ page }) => {
  await browse(page, 'work')
  await row(page, 'a.txt').click()
  await expect(chosen(page)).toHaveCount(1)
  await expect(inspector(page)).toContainText('aaa')
  await page.keyboard.press('ArrowDown')
  await expect(chosen(page)).toContainText('b.txt')
  await expect(inspector(page)).toContainText('bb')
  // A click on a folder does not open it. A double click and Enter do.
  await row(page, 'deep').click()
  await expect(row(page, 'a.txt')).toBeVisible()
  await expect(chosen(page)).toContainText('deep')
  await page.keyboard.press('Enter')
  await expect(row(page, 'c.txt')).toBeVisible()
  await page.keyboard.press('Backspace')
  await expect(row(page, 'a.txt')).toBeVisible()
  await expect(chosen(page)).toContainText('deep')
})

test('F2 gives a file another name, and Undo the old one', async ({ page, api }) => {
  await browse(page, 'work', 'a.txt')
  await expect(inspector(page)).toContainText('aaa')
  await page.keyboard.press('F2')
  const name = page.getByLabel('新名称')
  await expect(name).toBeFocused()
  // The ending is not part of what is typed over.
  await page.keyboard.type('renamed')
  await expect(name).toHaveValue('renamed.txt')
  await page.keyboard.press('Enter')
  await expect(row(page, 'renamed.txt')).toBeVisible()
  await expect(row(page, 'a.txt')).toHaveCount(0)
  expect(await api.read(BUCKET, 'work/a.txt')).toBeNull()
  expect(await api.read(BUCKET, 'work/renamed.txt')).toBe('aaa')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(row(page, 'a.txt')).toBeVisible()
  expect(await api.read(BUCKET, 'work/a.txt')).toBe('aaa')
})

test('a folder is deleted after its count and size were shown', async ({ page, api }) => {
  await row(page, 'work').click()
  await page.keyboard.press('Delete')
  await expect(changeDialog(page)).toContainText('3 个对象')
  await expect(changeDialog(page)).toContainText('6 B')
  expect(await api.read(BUCKET, 'work/deep/c.txt')).toBe('c')
  await confirm(page).click()
  await expect(row(page, 'work')).toHaveCount(0)
  for (const key of ['work/a.txt', 'work/b.txt', 'work/deep/c.txt']) {
    expect(await api.read(BUCKET, key)).toBeNull()
  }
  await page.keyboard.press('ControlOrMeta+z')
  await expect(row(page, 'work')).toBeVisible()
  expect(await api.read(BUCKET, 'work/deep/c.txt')).toBe('c')
})

test('a folder keeps its contents under a new name', async ({ page, api }) => {
  await row(page, 'work').click()
  await page.keyboard.press('F2')
  await page.getByLabel('新名称').fill('done')
  await page.keyboard.press('Enter')
  await expect(changeDialog(page)).toContainText('3 个对象')
  await confirm(page).click()
  await expect(row(page, 'done')).toBeVisible()
  await expect(row(page, 'work')).toHaveCount(0)
  expect(await api.read(BUCKET, 'done/deep/c.txt')).toBe('c')
  expect(await api.read(BUCKET, 'work/deep/c.txt')).toBeNull()
})

test('files go to the bucket and folder that were picked', async ({ page, api }) => {
  await browse(page, 'work')
  await select(page, 'a.txt', 'deep')
  await chosen(page).first().click({ button: 'right' })
  await item(page, '移动到…').click()
  await transfer(page).getByLabel('桶').fill(CDN)
  await transfer(page).getByLabel(/^目录/).fill('from-work')
  await transfer(page).getByRole('button', { name: /^移动/ }).last().click()
  await confirm(page).click()
  await expect(row(page, 'a.txt')).toHaveCount(0)
  await expect.poll(() => api.read(CDN, 'from-work/deep/c.txt')).toBe('c')
  expect(await api.read(CDN, 'from-work/a.txt')).toBe('aaa')
  expect(await api.read(BUCKET, 'work/a.txt')).toBeNull()
  expect(await api.read(BUCKET, 'work/b.txt')).toBe('bb')
})

test('a folder is downloaded as one file', async ({ page }) => {
  await row(page, 'work').click()
  const downloading = page.waitForEvent('download')
  await tool(page, '下载').click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe('work.zip')
  const zip = readFileSync((await download.path())!)
  expect(zip.subarray(0, 2).toString()).toBe('PK')
  for (const name of ['work/a.txt', 'work/b.txt', 'work/deep/c.txt']) {
    expect(zip.includes(name)).toBe(true)
  }
})

test('the upload button takes files or a whole folder', async ({ page }) => {
  await tool(page, '上传').click()
  await expect(item(page, /文件/).first()).toBeVisible()
  await expect(item(page, /目录|文件夹/).first()).toBeVisible()
})

test('a folder that is not read to its end says so and reads on by itself', async ({
  page,
  expectFailure,
}) => {
  // These files are only in the list.
  expectFailure(/objects\/(stat|preview)/)
  const line = (i: number) => ({
    key: `n-${String(i).padStart(4, '0')}`,
    name: `n-${String(i).padStart(4, '0')}`,
    isFolder: false,
    size: 1,
    storageClass: 'STANDARD',
  })
  await page.route('**/api/objects?**', async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor')
    const from = cursor ? Number(cursor.slice(5)) : 0
    const more = from + 300 < 1200
    await route.fulfill({
      json: {
        bucket: BUCKET,
        prefix: 'work/',
        folders: [],
        objects: Array.from({ length: 300 }, (_, i) => line(from + i)),
        truncated: more,
        nextCursor: more ? `more-${from + 300}` : undefined,
      },
    })
  })
  await row(page, 'work').dblclick()
  await expect(row(page, 'n-0000')).toBeVisible()
  await expect(page.getByTestId('list-count')).toContainText('+ 项')
  await page.keyboard.press('End')
  await expect(async () => {
    await page.keyboard.press('End')
    await expect(page.getByTestId('list-count')).toContainText('1,200 项', { timeout: 300 })
  }).toPass()
  await expect(page.getByTestId('list-count')).not.toContainText('+')
})

test('a folder that was seen is there at once, and where it was', async ({ page }) => {
  await browse(page, 'work')
  await expect(row(page, 'a.txt')).toBeVisible()
  await page.keyboard.press('Backspace')
  await expect(row(page, 'events')).toBeVisible()
  // The server takes its time now.
  await page.route('**/api/objects?**', async (route) => {
    await new Promise((r) => setTimeout(r, 3000))
    await route.continue()
  })
  await row(page, 'work').dblclick()
  await expect(row(page, 'a.txt')).toBeVisible({ timeout: 1000 })
  await expect(page.getByTestId('list-checking')).toBeVisible()
})

test('Enter searches below the open folder', async ({ page }) => {
  await browse(page, 'work')
  await search(page).fill('c.txt')
  await expect(page.getByText('已载入的对象里没有匹配的。')).toBeVisible()
  await search(page).press('Enter')
  await expect(page.getByTestId('list-count')).toContainText('找到 1 个')
  await expect(page.getByText('work/deep/c.txt').or(page.getByText('deep/c.txt'))).toBeVisible()
})

const discard = (page: Page) => page.getByRole('dialog').filter({ hasText: '继续编辑' })
const startEdit = async (page: Page) => {
  await browse(page, 'work', 'a.txt')
  await expect(inspector(page)).toContainText('aaa')
  await inspector(page).getByRole('button', { name: '编辑' }).first().click()
  await inspector(page).getByRole('textbox').first().fill('my draft')
}
/** The list answers this much later from now on. */
const slowLists = (page: Page, ms: number) =>
  page.route(/\/api\/objects\?/, async (route) => {
    await new Promise((done) => setTimeout(done, ms))
    await route.continue()
  })

test('unsaved edits stay until the person lets them go', async ({ page }) => {
  await startEdit(page)
  const draft = inspector(page).getByRole('textbox').first()
  await row(page, 'b.txt').click({ button: 'right' })
  await expect(discard(page)).toBeVisible()
  await expect(page.getByRole('menu')).toHaveCount(0)
  await page.keyboard.press('Enter')
  await expect(draft).toHaveValue('my draft')
  // The second click of a double click does not answer the question of the first.
  await row(page, 'b.txt').dblclick({ force: true })
  await expect(discard(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(draft).toHaveValue('my draft')
  await expect(chosen(page)).toContainText('a.txt')
})

test('a choice of the person wins over what the page was about to choose', async ({ page }) => {
  await browse(page, 'work', 'b.txt')
  await slowLists(page, 700)
  await page.keyboard.press('F2')
  await page.keyboard.type('b2')
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('新名称')).toHaveCount(0)
  await row(page, 'a.txt').click()
  await expect(row(page, 'b2.txt')).toBeVisible()
  await expect(chosen(page)).toContainText('a.txt')
  // Down and up again at once: the preview ends at the file that is chosen.
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowUp')
  await page.waitForTimeout(400)
  await expect(chosen(page)).toContainText('a.txt')
  await expect(inspector(page)).toContainText('aaa')
})

test('a renamed file is shown, and the key for Undo never skips the last change', async ({
  page,
  api,
}) => {
  await browse(page, 'work', 'b.txt')
  await page.keyboard.press('F2')
  await page.keyboard.type('b2')
  await page.keyboard.press('Enter')
  await expect(chosen(page)).toContainText('b2.txt')
  await expect(inspector(page)).toContainText('bb')
  await page
    .locator('input[type=file]:not([webkitdirectory])')
    .first()
    .setInputFiles([
      { name: 'u1.txt', mimeType: 'text/plain', buffer: Buffer.from('1') },
      { name: 'u2.txt', mimeType: 'text/plain', buffer: Buffer.from('2') },
    ])
  await expect(row(page, 'u2.txt')).toBeVisible()
  await row(page, 'a.txt').click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByText('上一步修改不能用快捷键撤销')).toBeVisible()
  expect(await api.read(BUCKET, 'work/b2.txt')).toBe('bb')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(row(page, 'b.txt')).toBeVisible()
})

test('Enter for a Chinese word in the Mac app starts nothing', async ({ page, api }) => {
  await browse(page, 'work', 'b.txt')
  await page.keyboard.press('F2')
  const name = page.getByLabel('新名称')
  await name.fill('你hao')
  await name.evaluate((el) =>
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true } as never),
    ),
  )
  await page.waitForTimeout(300)
  await expect(name).toHaveValue('你hao')
  expect(await api.read(BUCKET, 'work/b.txt')).toBe('bb')
})

test('a folder list that breaks off asks again only when told to', async ({
  page,
  expectFailure,
}) => {
  expectFailure(/^500 GET .*cursor=x/)
  let asked = 0
  await page.route(/\/api\/objects\?/, async (route) => {
    if (route.request().url().includes('cursor=')) {
      asked += 1
      return route.fulfill({ status: 500, json: { error: 'down' } })
    }
    const answer = await route.fetch()
    await route.fulfill({
      response: answer,
      json: { ...(await answer.json()), truncated: true, nextCursor: 'x' },
    })
  })
  await browse(page, 'work')
  const retry = page.getByRole('button', { name: /没有载入完/ })
  await expect(retry).toBeVisible()
  await page.waitForTimeout(600)
  const before = asked
  expect(before).toBeLessThan(4)
  await retry.click()
  await expect.poll(() => asked).toBe(before + 1)
})

test('what a search hides is not acted on', async ({ page }) => {
  await browse(page, 'work')
  await row(page, 'deep').click()
  await search(page).fill('a.t')
  await expect(row(page, 'deep')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.keyboard.press('F2')
  await expect(page.getByLabel('新名称')).toHaveCount(0)
})
