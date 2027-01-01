/** One goal in many buckets: read once, decided once, and taken back one by one. */
import type { Page } from '@playwright/test'
import { type Api, changeDialog, expect, test } from './fixtures.js'

const NEW = Array.from({ length: 12 }, (_, i) => `team-${String(i + 1).padStart(2, '0')}`)
const home = (page: Page) => page.locator('nav').getByRole('button', { name: '首页' }).click()
const steps = (page: Page) => changeDialog(page).getByTestId('plan-step')
const confirm = (page: Page) => changeDialog(page).getByTestId('change-confirm')

/** A dozen buckets with the same settings, and a goal that none of them meets. */
async function prepare(api: Api, goal: object) {
  for (const bucket of NEW) await api.change(bucket, { type: 'create_bucket' })
  const { lifecycleRules } = await api.config(NEW[0]!)
  await api.post('/api/goals', { goal: { connections: ['sandbox'], buckets: NEW, ...goal } })
  return lifecycleRules
}

test('the same change is one entry, and one bucket can be left out or taken back', async ({
  page,
  api,
  open,
}) => {
  const before = await prepare(api, { kind: 'cleanup', uploadsDays: 3 })
  await open()
  await home(page)
  await expect(page.getByTestId('goal-unmet')).toContainText('12 不符合')
  await page.getByTestId('goal-fix').click()
  await expect(steps(page)).toHaveCount(1)
  await expect(steps(page)).toContainText('修改生命周期规则 · 12 个桶')
  await steps(page).locator('summary', { hasText: '12 个桶' }).click()
  await steps(page).getByRole('checkbox', { name: '处理 team-02' }).uncheck()
  await expect(confirm(page)).toHaveText('执行 11 步')
  await confirm(page).click()

  const dialog = changeDialog(page)
  await expect(dialog.getByTestId('change-receipt')).toContainText('11/11 步完成')
  await expect(dialog.getByTestId('goal-checks')).toContainText('已解决 · 11 个桶')
  await expect(steps(page)).toContainText('11/11')
  // The list of buckets is still open.
  await steps(page).getByRole('button', { name: '撤销 team-05' }).click()

  // What was done for a goal goes back together with an exception, for a reason.
  const choice = page.getByTestId('undo-dialog')
  await expect(choice).toContainText('撤销：team-05')
  await expect(choice).toContainText('未完成的上传 3 天后清理')
  const next = choice.getByRole('button', { name: '查看撤销内容' })
  await expect(next).toBeDisabled()
  await choice.getByLabel('例外的理由').fill('迁移中')
  await next.click()
  await expect(changeDialog(page)).toContainText('加上例外')
  await expect(changeDialog(page).getByTestId('risk-goal')).toBeVisible()
  await confirm(page).click()
  await expect(changeDialog(page).getByTestId('change-receipt')).toContainText('已执行')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('goal-exempt')).toContainText('1 例外')
  await expect(page.getByTestId('goal-met')).toContainText('10 符合')
  expect((await api.config('team-05')).lifecycleRules).toEqual(before)
  expect((await api.config('team-06')).lifecycleRules).not.toEqual(before)
})

test('a plan goes back together with its goal', async ({ page, api, open }) => {
  const before = await prepare(api, { kind: 'cleanup', uploadsDays: 3 })
  await open()
  await home(page)
  await page.getByTestId('goal-fix').click()
  await confirm(page).click()
  await expect(changeDialog(page).getByTestId('change-receipt')).toContainText('12/12')
  await changeDialog(page).getByRole('button', { name: '撤销整个计划' }).click()
  const choice = page.getByTestId('undo-dialog')
  await choice.getByRole('radio', { name: '移除这个目标' }).check()
  await choice.getByRole('button', { name: '查看撤销内容' }).click()
  await expect(changeDialog(page)).toContainText('会移除目标')
  // Its steps are one decision.
  await expect(steps(page).getByRole('checkbox')).toHaveCount(0)
  await confirm(page).click()
  await expect(changeDialog(page).getByTestId('change-receipt')).toContainText('12/12')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('goal')).toHaveCount(0)
  expect((await api.config('team-01')).lifecycleRules).toEqual(before)
})

test('says how much goes, and leaves out the buckets without that folder with one tick', async ({
  page,
  api,
  open,
}) => {
  await prepare(api, { kind: 'retention', deleteAfterDays: 1, prefixes: ['logs/'] })
  await api.put('team-03', 'logs/a.txt', 'x')
  await open()
  await home(page)
  await page.getByTestId('goal-fix').click()
  // It was written just now.
  await expect(changeDialog(page).getByTestId('plan-removal')).toContainText('现在还没有到期的对象')
  const missing = changeDialog(page).getByTestId('plan-no-folder')
  await expect(missing).toContainText('11 个桶里没有 logs/')
  await missing.getByRole('checkbox').check()
  await expect(confirm(page)).toHaveText('执行 1 步')
  await missing.getByRole('checkbox').uncheck()
  await expect(confirm(page)).toHaveText('执行 12 步')
})

test('the size of a bucket leads to what it is made of', async ({ page, open }) => {
  await open()
  await home(page)
  const row = page.getByTestId('bucket-row').filter({ hasText: 'prod-datalake' })
  await row.getByTitle('看容量由什么组成').first().click()
  await expect(page.getByTestId('bucket-totals')).toBeVisible()
  await expect(page.locator('aside [aria-current="true"]')).toHaveText('prod-datalake')
  await page.locator('nav').getByRole('button', { name: '治理' }).click()
  await expect(page.getByTestId('governance-bucket')).toHaveText('prod-datalake')
})
