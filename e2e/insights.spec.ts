import type { Page } from '@playwright/test'
import { browse, command, expect, fail, nav, patchJson, test, tool } from './fixtures'

const openInsights = (page: Page) => nav(page, '洞察').click()
/** Without a table in the folder there is no tab for it. */
const openLakehouse = (page: Page) => command(page, '数据湖')

/** Never answers, until the page gives up. */
const hang = (page: Page, url: string) => page.route(url, () => {})

test.beforeEach(({ open }) => open())

test('a small folder is read at once and shown in all four views', async ({ page }) => {
  const read = page.waitForRequest('**/api/analytics/space**')
  await openInsights(page)
  expect(new URL((await read).url()).searchParams.get('budget')).toBe('20')
  await expect(page.getByTestId('bucket-totals')).toContainText('来自 Sandbox demo data')
  for (const title of ['各目录占多少', '对象大小分布', '存储类型与最大对象']) {
    await expect(page.getByRole('heading', { name: title })).toBeVisible()
  }
  await expect(page.getByTestId('folder-tile').first()).toContainText(/\d%/)
  await expect(page.getByTestId('folder-stopped')).toHaveCount(0)
  // The trend names its days when pointed at.
  await page.getByTestId('trend').getByRole('img').hover()
  await expect(page.getByTestId('trend-tooltip')).toContainText(/\d{4}-\d{2}-\d{2}/)
  await page.getByTestId('folder-tile').filter({ hasText: 'reports' }).click()
  await expect(page.locator('main').getByText('prod-datalake/reports/')).toBeVisible()
})

test('a folder too big for a first look asks before it reads more', async ({ page }) => {
  const budgets: Array<string | null> = []
  await patchJson(page, '**/api/analytics/space**', (space) => {
    space.folder.state = 'stopped'
    space.folder.reason = 'Stopped after 20 requests. Open a subfolder to read it in full.'
    for (const f of space.folder.folders) f.state = 'stopped'
  })
  page.on('request', (r) => {
    if (r.url().includes('/analytics/space'))
      budgets.push(new URL(r.url()).searchParams.get('budget'))
  })
  await openInsights(page)
  await expect(page.getByTestId('folder-stopped')).toContainText('这个目录太大')
  // What the provider measured is still complete.
  await expect(page.getByTestId('bucket-totals')).toContainText('整个桶')
  await expect(page.getByTestId('folder-tile').first()).toContainText('至少')
  await expect(page.locator('main').getByText(/\d%/)).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '对象大小分布' })).toHaveCount(0)
  expect(budgets).toEqual(['20'])
  await page.getByRole('button', { name: '完整读取（最多 1000 次 LIST 请求）' }).click()
  await expect(page.getByTestId('folder-stopped')).toContainText('仍没有读完')
  await expect(page.getByRole('heading', { name: '对象大小分布' })).toBeVisible()
  await expect(page.locator('main').getByText(/\d%/)).toHaveCount(0)
  expect(budgets).toEqual(['20', null])
})

test('unknown totals say why, and the folder is shown all the same', async ({ page }) => {
  await patchJson(page, '**/api/analytics/space**', (space) => {
    space.totals = {
      state: 'unknown',
      reason:
        'Amazon CloudWatch refused the request. Allow cloudwatch:GetMetricData for this key to see bucket totals.',
    }
  })
  await openInsights(page)
  await expect(page.getByTestId('bucket-totals')).toContainText('整个桶的总量：未知')
  await expect(page.getByTestId('bucket-totals')).toContainText(
    '给这个密钥加上 cloudwatch:GetMetricData 权限',
  )
  await expect(page.getByText('精确全量')).toBeVisible()
})

test('a full scan is called exact, and the inventory needs no LIST', async ({ page }) => {
  await openInsights(page)
  await expect(page.getByText('精确全量')).toBeVisible()
  await page.getByRole('button', { name: '离线清单分析 (0 LIST)' }).click()
  await expect(page.getByText('离线清单 · 0 LIST')).toBeVisible()
  await expect(page.getByText('archive-cold').first()).toBeVisible()
  await page.getByRole('button', { name: '返回实时读取' }).click()
  await expect(page.getByText('精确全量')).toBeVisible()
})

test('a stopped space scan says so', async ({ page }) => {
  await hang(page, '**/api/analytics/space**')
  await openInsights(page)
  await tool(page, '停止').click()
  await expect(page.getByText('空间扫描已停止')).toBeVisible()
  await page.unroute('**/api/analytics/space**')
  await page.locator('main').getByRole('button', { name: '重新扫描' }).last().click()
  await expect(page.getByText('精确全量')).toBeVisible()
})

test('the lakehouse finds all three formats with one request', async ({ page }) => {
  let calls = 0
  page.on('request', (r) => {
    if (r.url().includes('/api/lakehouse/inspect')) calls += 1
  })
  await openInsights(page)
  await openLakehouse(page)
  for (const table of ['orders_delta', 'metrics_iceberg', 'embeddings.lance']) {
    await expect(page.getByText(table).first()).toBeVisible()
  }
  await expect(page.getByText('1 个分片未建索引').first()).toBeVisible()
  expect(calls).toBe(1)
})

test('the lakehouse starts in the open folder and can scan the whole bucket', async ({ page }) => {
  await browse(page, 'events')
  await openInsights(page)
  await openLakehouse(page)
  await page.getByRole('button', { name: /扫描整个存储桶/ }).click()
  await expect(page.getByText('orders_delta').first()).toBeVisible()
})

test('a failed lakehouse scan shows the error, not "no tables"', async ({
  page,
  expectFailure,
}) => {
  expectFailure(/lakehouse\/inspect/)
  await fail(page, '**/api/lakehouse/inspect**', 'Simulated lakehouse failure')
  await openInsights(page)
  await openLakehouse(page)
  await expect(page.locator('main').getByText('Simulated lakehouse failure')).toBeVisible()
  await page.unroute('**/api/lakehouse/inspect**')
  await page.getByRole('button', { name: '重试扫描' }).click()
  await expect(page.getByText('orders_delta').first()).toBeVisible()
})

test('a stopped lakehouse scan does not claim there are no tables', async ({ page }) => {
  await hang(page, '**/api/lakehouse/inspect**')
  await openInsights(page)
  await openLakehouse(page)
  await page.getByRole('button', { name: '停止扫描' }).click()
  await expect(page.getByText('数据湖扫描已停止')).toBeVisible()
})

test('a scan goes on while another page is open', async ({ page }) => {
  let asked = 0
  let dropped = 0
  let answer = () => {}
  const held = new Promise<void>((resolve) => {
    answer = resolve
  })
  await page.route('**/api/analytics/space**', async (route) => {
    asked += 1
    await held
    await route.continue()
  })
  page.on('requestfailed', (r) => {
    if (r.url().includes('/analytics/space')) dropped += 1
  })
  await openInsights(page)
  await expect.poll(() => asked).toBe(1)
  await nav(page, '文件').click()
  await nav(page, '治理').click()
  await openInsights(page)
  answer()
  await expect(page.getByTestId('folder-tile').first()).toBeVisible()
  // And what was read stays.
  await nav(page, '文件').click()
  await openInsights(page)
  await expect(page.getByTestId('folder-tile').first()).toBeVisible()
  expect([asked, dropped]).toEqual([1, 0])
})
