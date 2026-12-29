import type { Page } from '@playwright/test'
import { browse, expect, fail, test } from './fixtures'

const view = (page: Page, name: '空间成本' | '数据湖') =>
  page.locator('main header').getByRole('button', { name })
const openInsights = (page: Page) =>
  page.locator('nav').getByRole('button', { name: '洞察' }).click()

/** Never answers, until the page gives up. */
const hang = (page: Page, url: string) => page.route(url, () => {})

test.beforeEach(({ open }) => open())

test('a full scan is called exact, and the inventory needs no LIST', async ({ page }) => {
  await openInsights(page)
  await expect(page.getByText('精确全量')).toBeVisible()
  await page.getByRole('button', { name: '离线清单分析 (0 LIST)' }).click()
  await expect(page.getByText('离线清单 · 0 LIST')).toBeVisible()
  await expect(page.getByText('archive-cold').first()).toBeVisible()
  await page.getByRole('button', { name: '返回实时扫描' }).click()
  await expect(page.getByText('精确全量')).toBeVisible()
})

test('a stopped space scan says so', async ({ page }) => {
  await hang(page, '**/api/analytics/space**')
  await openInsights(page)
  await page.getByRole('button', { name: '停止' }).click()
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
  await view(page, '数据湖').click()
  for (const table of ['orders_delta', 'metrics_iceberg', 'embeddings.lance']) {
    await expect(page.getByText(table).first()).toBeVisible()
  }
  await expect(page.getByText('1 个分片未建索引').first()).toBeVisible()
  expect(calls).toBe(1)
})

test('the lakehouse starts in the open folder and can scan the whole bucket', async ({ page }) => {
  await browse(page, 'events')
  await openInsights(page)
  await view(page, '数据湖').click()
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
  await view(page, '数据湖').click()
  await expect(page.locator('main').getByText('Simulated lakehouse failure')).toBeVisible()
  await page.unroute('**/api/lakehouse/inspect**')
  await page.getByRole('button', { name: '重试扫描' }).click()
  await expect(page.getByText('orders_delta').first()).toBeVisible()
})

test('a stopped lakehouse scan does not claim there are no tables', async ({ page }) => {
  await hang(page, '**/api/lakehouse/inspect**')
  await openInsights(page)
  await view(page, '数据湖').click()
  await page.getByRole('button', { name: '停止扫描' }).click()
  await expect(page.getByText('数据湖扫描已停止')).toBeVisible()
})
