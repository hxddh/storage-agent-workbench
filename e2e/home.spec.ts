/** The first page: goals, all buckets, and fixing what does not meet a goal. */
import type { Page } from '@playwright/test'
import { changeDialog, expect, nav, openGovernance, patchJson, test } from './fixtures.js'

const home = (page: Page) => nav(page, '首页').click()
const goal = (page: Page) => page.getByTestId('goal')
const form = (page: Page) => page.getByTestId('goal-dialog')

/** A goal for the demo buckets. They are only meant when their connection is ticked. */
async function addGoal(page: Page, kind: string, fill?: () => Promise<void>) {
  await page.getByRole('button', { name: '添加目标' }).click()
  await form(page).getByRole('button', { name: kind, exact: true }).click()
  await form(page).getByRole('checkbox').first().check()
  await fill?.()
  await expect(page.getByTestId('goal-preview')).toContainText('涉及')
  await page.getByTestId('goal-save').click()
  await expect(form(page)).toHaveCount(0)
}

test('starts with all buckets, their size and what they are', async ({ page, open }) => {
  await open()
  await home(page)
  await expect(page.getByTestId('bucket-row').first()).toBeVisible()
  const rows = await page.getByTestId('bucket-row').count()
  await expect(page.getByTestId('buckets-total')).toContainText(`${rows} 个桶，合计`)
  await expect(page.getByText('现在是演示数据')).toBeVisible()
  // Looking at the page is one round of reading, not one after the other.
  await expect(page.getByTestId('overview-progress')).toContainText('刚刚读取')
  let requests = 0
  page.on('request', (r) => {
    if (r.url().includes('/api/overview')) requests += 1
  })
  await page.waitForTimeout(3500)
  expect(requests).toBe(0)
  // Sorting by name, then into a bucket.
  await page.getByRole('columnheader', { name: '桶' }).getByRole('button').click()
  await page.getByTestId('bucket-row').filter({ hasText: 'prod-datalake' }).click()
  await expect(page.locator('main [data-row]').first()).toBeVisible()
})

test('a goal is set, met with one plan, and then kept', async ({ page, open, api }) => {
  await open()
  await home(page)
  await addGoal(page, '清理残留', async () => {
    await form(page).getByLabel('未完成的上传').fill('3')
  })
  await expect(goal(page)).toContainText('未完成的上传 3 天后清理')
  await expect(goal(page).getByTestId('goal-unmet')).toBeVisible()

  await page.getByTestId('goal-fix').click()
  const plan = changeDialog(page)
  await expect(plan.getByTestId('plan-step').first()).toContainText('修改生命周期规则')
  await expect(plan).toContainText('未完成的上传 3 天后清理')
  await plan.getByTestId('change-confirm').click()
  await expect(plan.getByTestId('goal-checks')).toContainText('现在符合目标')
  await expect(plan.getByTestId('goal-checks')).not.toContainText('goal_')
  await plan.getByRole('button', { name: '关闭', exact: true }).last().click()
  await expect(goal(page).getByTestId('goal-unmet')).toHaveCount(0)
  await expect(goal(page).getByTestId('goal-met')).toBeVisible()

  // Taking the rule away again is stopped, with the goal named.
  const { versions } = await api.config('prod-datalake')
  const res = await page.request.post('/api/changes', {
    data: {
      conn: 'sandbox',
      bucket: 'prod-datalake',
      intent: {
        type: 'config',
        section: 'lifecycle',
        value: { rules: [] },
        baseVersion: versions.lifecycle,
      },
    },
  })
  expect(res.status()).toBe(409)
  expect((await res.json()).error).toContain('This breaks the goal')

  // Removing the goal is asked first.
  await page.getByRole('button', { name: '移除目标' }).click()
  await expect(plan.getByTestId('risk-goal')).toBeVisible()
  await plan.getByTestId('change-confirm').click()
  await expect(goal(page)).toHaveCount(0)

  // Its rule would go on deleting, so that is the next question.
  await expect(plan).toContainText('移除这个目标留下的旧规则')
  await expect(plan.getByTestId('change-diff')).toContainText('goal-uploads-3d')
  await plan.getByTestId('change-confirm').click()
  await expect
    .poll(async () => JSON.stringify((await api.config('prod-datalake')).lifecycleRules))
    .not.toContain('goal-')
})

test('an exception needs a reason and takes the bucket out', async ({ page, open }) => {
  await open()
  await home(page)
  await addGoal(page, '不公开')
  await goal(page)
    .getByRole('button', { name: /不公开/ })
    .click()
  const line = page.getByTestId('goal-bucket').filter({ hasText: '不符合' }).first()
  const name = await line.getByRole('button').first().innerText()
  await line.getByRole('button', { name: '设为例外' }).click()
  await expect(form(page).getByLabel('例外的原因')).toBeFocused()
  await expect(page.getByTestId('goal-save')).toBeDisabled()
  await page.keyboard.type('公开网站')
  await expect(page.getByTestId('goal-preview')).toContainText('1 个例外')
  await page.getByTestId('goal-save').click()
  await changeDialog(page).getByTestId('change-confirm').click()
  await expect(form(page)).toHaveCount(0)
  await expect(
    page.getByTestId('goal-bucket').filter({ hasText: name }).filter({ hasText: '例外' }),
  ).toContainText('公开网站')
})

test('a goal that cannot be is refused in the form', async ({ page, open, expectFailure }) => {
  expectFailure(/^400 POST .*\/api\/goals\/preview$/)
  await open()
  await home(page)
  await page.getByRole('button', { name: '添加目标' }).click()
  await form(page).getByRole('button', { name: '保留多久', exact: true }).click()
  await form(page).getByLabel('多少天后删除').fill('7')
  await form(page).getByLabel('至少保留').fill('30')
  await expect(page.getByTestId('goal-preview')).toContainText('不能比')
  await expect(page.getByTestId('goal-save')).toBeDisabled()
})

test('a connection that cannot be read is named, and unknown is not zero', async ({
  page,
  open,
}) => {
  await patchJson(page, /\/api\/overview/, (o) => {
    o.failures = [{ connection: 'prod', error: 'Access denied (403)' }]
    o.demo = false
    const [first] = o.buckets
    if (!first) return
    delete first.bytes
    delete first.objects
    delete first.growth
    first.sizeError = 'This storage does not report the size of a bucket.'
  })
  await open()
  await home(page)
  await expect(page.getByTestId('overview-failure')).toContainText('prod')
  await expect(page.getByTestId('buckets')).toContainText('未知')
  await expect(page.getByTestId('buckets-total')).toContainText('不含容量未知的 1 个')
})

test('suggestions leave out what a goal judges, and stay away when told', async ({
  page,
  open,
}) => {
  await open()
  await openGovernance(page)
  const count = async () =>
    Number(/\d+/.exec(await page.getByTestId('audit-count').innerText())![0])
  const before = await count()
  await page.getByRole('button', { name: '不再提醒' }).first().click()
  await expect(page.getByTestId('audit-count')).toContainText(`${before - 1} 条建议`)
  await home(page)
  await addGoal(page, '不公开')
  await openGovernance(page)
  await expect(page.getByTestId('audit-dismissed')).toContainText('1 条建议不再提醒')
  await expect(page.getByTestId('audit-covered')).toContainText('由你的目标判断')
  await page.getByTestId('audit-dismissed').locator('summary').click()
  await page.getByRole('button', { name: '恢复提醒' }).click()
  await expect(page.getByTestId('audit-dismissed')).toHaveCount(0)
})

test('the connection check lists each read and what was answered', async ({ page, open }) => {
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    json.connections.push({
      ...json.connections[0],
      id: 'bos',
      name: 'bos',
      provider: 'bos',
      builtIn: false,
      isDefault: false,
    })
    await route.fulfill({ response, json })
  })
  await page.route('**/api/connections/bos/checkup**', (route) =>
    route.fulfill({
      json: {
        version: '64.0.0',
        checkedAt: '2026-01-01T00:00:00Z',
        provider: 'bos',
        region: 'bj',
        endpoint: 'bj.bcebos.com',
        items: [
          { what: 'Bucket list', result: 'ok', detail: '3' },
          { what: 'Size and object count', result: 'failed', detail: 'AccessDenied: no BCM' },
        ],
      },
    }),
  )
  await open()
  await page.getByRole('button', { name: '连接操作: bos' }).click()
  await page.getByRole('menuitem', { name: '连接体检' }).click()
  await expect(page.getByText('1 项读不到')).toBeVisible()
  await expect(page.getByTestId('checkup-items')).toContainText('AccessDenied: no BCM')
})

test('only the sentence on the screen can be confirmed', async ({ page, open }) => {
  await open()
  await home(page)
  await page.getByRole('button', { name: '添加目标' }).click()
  // The demo is ticked while nothing else is connected.
  await expect(page.getByTestId('goal-preview')).toContainText('sandbox')
  await form(page).getByRole('button', { name: '清理残留' }).click()
  await form(page).getByLabel('未完成的上传').fill('3')
  await expect(page.getByTestId('goal-save')).toBeEnabled()
  await page.route('**/api/goals/preview', async (route) => {
    await new Promise((r) => setTimeout(r, 1500))
    await route.continue()
  })
  await form(page).getByLabel('未完成的上传').fill('90')
  await expect(page.getByTestId('goal-save')).toBeDisabled()
  await expect(page.getByTestId('goal-preview')).toContainText('正在检查')
  await expect(page.getByTestId('goal-preview')).toContainText('90 天后清理')
  await expect(page.getByTestId('goal-save')).toBeEnabled()
  await form(page).getByLabel('未完成的上传').fill('1.5')
  await expect(page.getByTestId('goal-preview')).toContainText('1 到 36500 的整数')
})

test('one failed poll does not stop the page', async ({ page, open, expectFailure }) => {
  expectFailure(/overview/)
  let state = 0
  await page.route('**/api/overview/refresh', async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    if (state === 0) body.progress = { ...body.progress, running: true, finishedAt: undefined }
    await route.fulfill({ response: res, json: body })
  })
  await page.route('**/api/overview', async (route) => {
    if (state++ === 0) await route.abort()
    else await route.continue()
  })
  await open()
  await home(page)
  await expect(page.getByTestId('overview-progress')).toContainText('刚刚读取', { timeout: 15_000 })
})

test('data without a rule is found, gets a goal, and then a rule', async ({ page, open }) => {
  await open()
  await home(page)
  const section = page.getByTestId('unmanaged')
  const row = page.getByTestId('unmanaged-folder')
  await expect(section).toContainText('没有生命周期规则的目录')
  await page.getByTestId('unmanaged-find').click()
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('logs/ 从 2023-12-27 积累')
  await expect(row).toContainText('prod-datalake')
  await expect(section).toContainText('名称里没有日期，看不出')

  await row.getByRole('button', { name: '设定保留多久' }).click()
  await expect(form(page).getByLabel('桶', { exact: true })).toHaveValue('prod-datalake')
  await expect(form(page).getByLabel('目录', { exact: true })).toHaveValue('logs/')
  await form(page).getByLabel('多少天后删除').fill('90')
  await expect(page.getByTestId('goal-preview')).toContainText('涉及 1 个桶')
  await page.getByTestId('goal-save').click()
  await expect(form(page)).toHaveCount(0)
  await expect(row).toHaveCount(0)

  await page.getByTestId('goal-fix').click()
  await expect(changeDialog(page)).toContainText('goal-delete-90d-logs')
  await changeDialog(page).getByTestId('change-confirm').click()
  await expect(goal(page).getByTestId('goal-met')).toBeVisible()
  await expect(section).toContainText('没有找到按日期积累')
})

test('a goal for the size leads to data without a rule, which can be hidden', async ({
  page,
  open,
}) => {
  await open()
  await home(page)
  await addGoal(page, '容量上限', async () => {
    await form(page).getByLabel('桶', { exact: true }).fill('prod-datalake')
    await form(page).getByLabel('每个桶最多').fill('0.0000001')
  })
  await page.getByTestId('goal-unmanaged').click()
  const row = page.getByTestId('unmanaged-folder')
  await expect(row).toHaveCount(1)
  await row.getByRole('button', { name: '不再提示' }).click()
  await expect(row).toHaveCount(0)
  await page.reload()
  await home(page)
  await expect(page.getByTestId('unmanaged')).toContainText('没有找到按日期积累')
})
