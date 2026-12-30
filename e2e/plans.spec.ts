import type { Page } from '@playwright/test'
import { browse, changeDialog, expect, openGovernance, row, type Step, test } from './fixtures'

const BUCKET = 'prod-datalake'
const CDN = 'media-cdn-assets'
const KEY = 'reports/storage-cost-summary.csv'
const steps = (page: Page) => changeDialog(page).getByTestId('plan-step')
const confirm = (page: Page) => page.getByTestId('change-confirm')

const ACCESS = {
  bucket: BUCKET,
  intent: { type: 'fix', fix: 'enable_bpa' },
  solves: ['BPA_INCOMPLETE'],
}
const BANNER = {
  bucket: CDN,
  intent: { type: 'delete', items: [{ key: 'brand/hero-banner.svg' }] },
}
const REPORT = { bucket: BUCKET, intent: { type: 'delete', items: [{ key: KEY }] } }

async function openPending(page: Page) {
  await page.getByTestId('open-changes').click()
  await page.getByRole('button', { name: '查看并决定' }).click()
}

test('a plan is approved once, without the step that was taken out, and undone as one', async ({
  page,
  api,
  open,
}) => {
  const before = (await api.config(BUCKET)).publicAccessBlock
  await api.plan('Close the bucket', [ACCESS, BANNER, REPORT], 'The audit found it open')
  await open()
  await openPending(page)
  await expect(changeDialog(page)).toContainText('Close the bucket')
  await expect(steps(page)).toHaveCount(3)
  // The risks come first, but the steps keep their order.
  await expect(changeDialog(page).getByTestId('plan-risks')).toContainText('第 2 步')
  await expect(steps(page).nth(0)).toContainText('公共访问阻止')
  await expect(steps(page).nth(1).getByTestId('step-permanent')).toBeVisible()
  await expect(steps(page).nth(2).getByTestId('step-permanent')).toHaveCount(0)
  await expect(confirm(page)).toHaveText('执行 3 步')
  await steps(page).nth(1).getByRole('checkbox').uncheck()
  await expect(changeDialog(page).getByTestId('plan-risks')).not.toContainText('第 2 步')
  await confirm(page).click()

  await expect(steps(page).nth(0)).toContainText('已完成')
  await expect(steps(page).nth(1)).toContainText('已去掉')
  await expect(steps(page).nth(2)).toContainText('已完成')
  await expect(changeDialog(page).getByTestId('goal-checks')).toContainText('已解决 · 公共访问阻止')
  expect(await api.read(CDN, 'brand/hero-banner.svg')).not.toBeNull()
  expect(await api.read(BUCKET, KEY)).toBeNull()

  await changeDialog(page).getByRole('button', { name: '撤销整个计划' }).click()
  await expect(changeDialog(page)).toContainText('撤销：Close the bucket')
  await expect(steps(page)).toHaveCount(2)
  await confirm(page).click()
  await expect(steps(page).nth(1)).toContainText('已完成')
  expect(await api.read(BUCKET, KEY)).not.toBeNull()
  expect((await api.config(BUCKET)).publicAccessBlock).toEqual(before)
})

test('a plan stops at the first step that fails', async ({ page, api, open }) => {
  await api.plan('Tidy up', [BANNER, ACCESS, REPORT])
  // Somebody else changes the target of the second step first.
  await api.change(BUCKET, ACCESS.intent)
  await open()
  await openPending(page)
  await confirm(page).click()
  await expect(steps(page).nth(0)).toContainText('已完成')
  await expect(steps(page).nth(1)).toContainText('有冲突，已停止')
  await expect(steps(page).nth(2)).toContainText('没有执行')
  await expect(changeDialog(page)).toContainText('停在第 2 步')
  expect(await api.read(BUCKET, KEY)).not.toBeNull()
})

test('"fix all" proposes one plan that names the findings, and audits again', async ({
  page,
  api,
  open,
}) => {
  await open()
  await openGovernance(page)
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/changes') && r.method() === 'POST')
  await page.getByTestId('fix-all').click()
  const { steps: asked } = (await sent).postDataJSON() as { steps: Step[] }
  expect(asked.length).toBeGreaterThan(1)
  expect(new Set(asked.map((s) => s.intent.fix)).size).toBe(asked.length)
  expect(asked.every((s) => s.solves?.length)).toBe(true)
  await expect(changeDialog(page)).toContainText('修复体检发现的')
  const audited = page.waitForResponse('**/api/audit')
  await confirm(page).click()
  await expect(changeDialog(page).getByTestId('goal-checks')).toContainText('已解决')
  await audited
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('fix-all')).toHaveCount(0)
  expect(Object.values((await api.config(BUCKET)).publicAccessBlock)).not.toContain(false)
})

test('the result of other work does not answer or replace an open question', async ({
  page,
  api,
  open,
}) => {
  await open()
  await browse(page, 'reports')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/changes/*/content**', async (route) => {
    await gate
    await route.continue()
  })
  const uploading = page.waitForRequest('**/api/changes/*/content**')
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: 'slow.txt', mimeType: 'text/plain', buffer: Buffer.from('mine') })
  await uploading
  await row(page, 'storage-cost-summary.csv').click({ button: 'right' })
  await page.getByRole('menu').getByRole('menuitem', { name: '删除' }).click()
  await expect(confirm(page)).toBeVisible()
  await api.put(BUCKET, 'reports/slow.txt', 'theirs')
  release()
  await expect(page.getByText('没有全部完成: 上传 reports/slow.txt')).toBeVisible()
  await expect(changeDialog(page).getByTestId('change-diff')).toContainText(KEY)
  await confirm(page).click()
  await expect(changeDialog(page)).toHaveCount(0)
  expect(await api.read(BUCKET, KEY)).toBeNull()
  expect(await api.read(BUCKET, 'reports/slow.txt')).toBe('theirs')
})
