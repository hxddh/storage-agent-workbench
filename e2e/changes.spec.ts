import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { Page } from '@playwright/test'
import {
  browse,
  bucket,
  changeDialog,
  ENTRY,
  expect,
  focusInside,
  inspector,
  openGovernance,
  row,
  type Server,
  test,
} from './fixtures'

const BUCKET = 'prod-datalake'
const KEY = 'reports/storage-cost-summary.csv'
const list = (page: Page) => page.getByTestId('changes-modal')
const rows = (page: Page) => list(page).getByTestId('change-row')

/** Proposes from a separate process, as an MCP client does. */
async function proposeElsewhere(server: Server, args: Record<string, unknown>) {
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY, 'mcp'],
      env: server.env,
      cwd: server.home,
      stderr: 'ignore',
    }),
  )
  try {
    const res = await client.callTool({ name: 'propose_change', arguments: args })
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy()
  } finally {
    await client.close()
  }
}

test.describe('a change proposed by another process', () => {
  test.beforeEach(async ({ page, server, open }) => {
    await open()
    await expect(page.getByTestId('open-changes')).toHaveText('')
    await proposeElsewhere(server, {
      goal: 'Remove the old report',
      reason: 'It is out of date',
      steps: [{ type: 'delete', connection: 'sandbox', bucket: BUCKET, keys: [KEY] }],
    })
    // Without a reload.
    await expect(page.getByTestId('open-changes')).toHaveText('1')
    await page.getByTestId('open-changes').click()
    await expect(list(page).getByText('待确认 (1)')).toBeVisible()
    await expect(rows(page)).toContainText('由 MCP 客户端提议')
    await rows(page).getByRole('button', { name: '查看并决定' }).click()
    await expect(changeDialog(page).getByTestId('risk-data_loss')).toContainText(
      '删除 1 个对象。这个桶保留历史版本，所以可以撤销。',
    )
    await expect(changeDialog(page).getByTestId('change-diff')).toContainText(`- ${KEY}`)
    const purpose = changeDialog(page).getByTestId('change-purpose')
    await expect(purpose).toContainText('It is out of date')
    await expect(purpose).toContainText('未经核实')
  })

  test('is not applied to the demo data of this window', async ({ page, api }) => {
    await page.getByTestId('change-confirm').click()
    await expect(changeDialog(page).getByTestId('change-receipt')).toContainText(
      '演示数据只存在于提议它的那个程序里',
    )
    expect(await api.read(BUCKET, KEY)).not.toBeNull()
  })

  test('can be rejected from the list', async ({ page, api }) => {
    await changeDialog(page).getByRole('button', { name: '拒绝' }).click()
    await expect(changeDialog(page)).toHaveCount(0)
    await expect(rows(page)).toContainText('已拒绝')
    await expect(page.getByTestId('open-changes')).toHaveText('')
    expect(await api.read(BUCKET, KEY)).not.toBeNull()
  })

  test('stays pending when it is only looked at', async ({ page, api }) => {
    await changeDialog(page).getByRole('button', { name: '取消' }).click()
    await expect(changeDialog(page)).toHaveCount(0)
    await expect(rows(page)).toContainText('待确认')
    expect((await api.changes())[0]!.status).toBe('pending')
  })
})

test('a waiting change can be applied from the list', async ({ page, api, open }) => {
  await api.propose(BUCKET, { type: 'delete', items: [{ key: KEY }] })
  await open()
  await page.getByTestId('open-changes').click()
  await rows(page).getByRole('button', { name: '查看并决定' }).click()
  await page.getByTestId('change-confirm').click()
  await expect(changeDialog(page).getByTestId('change-receipt')).toContainText('已执行')
  await expect(page.getByTestId('open-changes')).toHaveText('')
  expect(await api.read(BUCKET, KEY)).toBeNull()
})

test('a config fix can be undone, which asks because it widens access', async ({
  page,
  api,
  open,
}) => {
  await open()
  const before = (await api.config(BUCKET)).publicAccessBlock
  expect(Object.values(before)).toContain(false)
  await openGovernance(page)
  await page.getByRole('button', { name: '打开全部 4 项保护' }).click()
  await expect(changeDialog(page).getByTestId('change-diff')).toContainText('+')
  await page.getByTestId('change-confirm').click()
  const undo = page.getByRole('button', { name: '撤销', exact: true })
  await expect(undo).toBeVisible()
  expect(Object.values((await api.config(BUCKET)).publicAccessBlock)).not.toContain(false)
  await undo.click()
  await expect(changeDialog(page).getByTestId('risk-public_access')).toBeVisible()
  await page.getByTestId('change-confirm').click()
  await expect(changeDialog(page)).toHaveCount(0)
  await expect.poll(async () => (await api.config(BUCKET)).publicAccessBlock).toEqual(before)
})

test('undoing a config change is shown first, even without a risk', async ({ page, api, open }) => {
  await open()
  const rules = async () => (await api.config(BUCKET)).lifecycleRules
  const before = await rules()
  await api.change(BUCKET, { type: 'fix', fix: 'add_abort_multipart_rule' })
  const written = await rules()
  expect(written).toHaveLength(before.length + 1)
  await page.getByTestId('open-changes').click()
  await rows(page).getByRole('button', { name: '撤销' }).click()
  await expect(changeDialog(page).getByTestId('change-diff')).toContainText('-')
  expect(await rules()).toEqual(written)
  await page.getByTestId('change-confirm').click()
  await expect.poll(rules).toEqual(before)
})

test('a delete in a versioned bucket can be undone from the list', async ({ page, api, open }) => {
  const before = await api.read(BUCKET, KEY)
  await api.change(BUCKET, { type: 'delete', items: [{ key: KEY }] })
  await open()
  await page.getByTestId('open-changes').click()
  await rows(page).getByRole('button', { name: '撤销' }).click()
  await expect(rows(page)).toHaveCount(2)
  await expect(rows(page).first()).toContainText('撤销：恢复 1 个已删除对象')
  await expect(rows(page).last()).toContainText('已撤销')
  expect(await api.read(BUCKET, KEY)).toBe(before)
})

test('a delete without versioning offers no undo', async ({ page, api, open }) => {
  await api.change('media-cdn-assets', {
    type: 'delete',
    items: [{ key: 'brand/hero-banner.svg' }],
  })
  await open()
  await page.getByTestId('open-changes').click()
  await expect(rows(page)).toContainText('已执行')
  await expect(rows(page).getByRole('button', { name: '撤销' })).toHaveCount(0)
})

test('a share link is shown once and never stored in the list of changes', async ({
  page,
  api,
  open,
}) => {
  await open()
  await browse(page, 'reports', 'storage-cost-summary.csv')
  await inspector(page).getByTitle('分享链接').click()
  const link = inspector(page).locator('input[readonly]')
  await expect(link).toHaveValue(/^https?:\/\/.*storage-cost-summary\.csv\?/)
  await expect(changeDialog(page)).toHaveCount(0)
  const url = await link.inputValue()
  const changes = await api.changes()
  expect(changes[0]).toMatchObject({ status: 'applied', op: { kind: 'share' } })
  expect(changes[0]!.receipt?.shareUrl).toBeUndefined()
  const signature = new URL(url).search.slice(1)
  expect(signature).not.toBe('')
  expect(JSON.stringify(changes)).not.toContain(signature)
  // The next object does not show the link of the last one.
  await page.locator('main header:visible').getByRole('button', { name: BUCKET }).click()
  await browse(page, 'events', 'dt=2026-12-25', 'part-00000.parquet')
  await expect(inspector(page)).toContainText('part-00000.parquet')
  await expect(link).toHaveCount(0)
})

test('Esc closes only the dialog on top', async ({ page, api, open }) => {
  await api.propose(BUCKET, { type: 'delete', items: [{ key: KEY }] })
  await open()
  await page.getByTestId('open-changes').click()
  await rows(page).getByRole('button', { name: '查看并决定' }).click()
  await expect(changeDialog(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(changeDialog(page)).toHaveCount(0)
  await expect(list(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(list(page)).toHaveCount(0)
  expect((await api.changes())[0]!.status).toBe('pending')
})

test('focus stays inside the open dialog and then returns', async ({ page, open }) => {
  await open()
  await browse(page, 'reports')
  await row(page, 'storage-cost-summary.csv').getByRole('checkbox').check()
  const button = page.getByRole('button', { name: '删除', exact: true })
  await button.click()
  // The safe answer has the focus.
  await expect(changeDialog(page).getByRole('button', { name: '取消' })).toBeFocused()
  for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key)
    expect(await focusInside(page, '[data-testid="change-dialog"]'), key).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(button).toBeFocused()
})

test('a new bucket appears and opens', async ({ page, open }) => {
  await open()
  await page.locator('aside').getByText('Sandbox (Demo)').hover()
  await page.locator('aside').getByTitle('新建存储桶').click()
  await page.getByPlaceholder('输入新桶名称').fill('e2e-new-bucket')
  await page.getByPlaceholder('输入新桶名称').press('Enter')
  await expect(bucket(page, 'e2e-new-bucket')).toBeVisible()
  await expect(page.locator('main header:visible').getByTitle('e2e-new-bucket')).toBeVisible()
})
