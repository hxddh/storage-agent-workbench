import { expect, type Page, test } from '@playwright/test'

const TOKEN = process.env.SAGENT_E2E_TOKEN || 'sagent_pw_e2e'

function attachGuards(page: Page) {
  const consoleErrors: string[] = []
  const failedRequests: string[] = []

  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`console.error: ${msg.text()}`)
  })
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('/favicon.ico')) {
      failedRequests.push(`${res.status()} ${res.request().method()} ${res.url()}`)
    }
  })

  return { consoleErrors, failedRequests }
}

async function openWorkbench(page: Page) {
  await page.goto(`/?token=${TOKEN}`)
  await expect(page.getByText('prod-datalake').first()).toBeVisible()
  await expect(page.getByText('events').first()).toBeVisible()
}

test.describe('Storage Agent Workbench Automated E2E Regression Suite', () => {
  test('Full-bucket recursive search, folder creation, batch storage class, and real batch delete work end-to-end', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    // 1. Recursive full-bucket search (#1, #2)
    const searchInput = page.locator('header input[placeholder]').first()
    await searchInput.click()
    await page.getByRole('button', { name: /全桶|All bucket/i }).click()
    await searchInput.fill('.parquet')
    await searchInput.press('Enter')
    await expect(page.getByText(/命中|found/i)).toBeVisible()
    await expect(page.getByText(/part-00000\.parquet/).first()).toBeVisible()

    // Reset search
    await searchInput.fill('')
    await page.getByRole('button', { name: /全桶|All bucket/i }).click()
    await expect(page.getByText('events').first()).toBeVisible()

    // 2. Create folder (#8)
    await page.locator('button[title="新建目录"], button[title="New Folder"]').click()
    const folderInput = page.locator('input[placeholder*="新目录名"], input[placeholder*="folder-name"]')
    await folderInput.fill('pw-e2e-folder')
    await folderInput.press('Enter')
    await expect(page.getByText('pw-e2e-folder').first()).toBeVisible()

    // 3. Batch storage class (#9) & real batch delete (#3)
    await page.getByText('reports').first().click()
    await expect(page.getByText('storage-cost-summary.csv').first()).toBeVisible()
    const firstCheckbox = page.locator('input[type="checkbox"]').first()
    await firstCheckbox.check()
    await page.getByRole('button', { name: /存储类型|Storage Class/i }).last().click()
    await expect(page.getByText(/存储类型变更|storage class update/i)).toBeVisible()

    // Delete a single object in raw-iot-tiny and verify count really decreases
    await page.getByRole('button', { name: 'prod-datalake' }).first().click()
    await page.getByText('raw-iot-tiny').first().click()
    await page.getByText('device-00').first().click()
    await expect(page.getByText('msg-0000.json').first()).toBeVisible()
    await page.locator('input[type="checkbox"]').first().check()
    const delBtn = page.getByRole('button', { name: /删除|Delete/i }).first()
    await delBtn.click()
    await page.getByRole('button', { name: /确认删除|Confirm Delete/i }).click()
    await expect(page.getByText(/已删除 1 个对象|Deleted 1 object/i)).toBeVisible()
    await expect(page.getByText('msg-0000.json')).toHaveCount(0)

    expect(consoleErrors).toEqual([])
    expect(failedRequests).toEqual([])
  })

  test('ObjectInspector SQL Studio runs queries without keystroke reset, isolates Presign TTL, and locks .gz read-only', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    let statCalls = 0
    let presignCalls = 0
    page.on('request', (req) => {
      if (req.url().includes('/api/objects/stat')) statCalls++
      if (req.url().includes('/api/objects/presign')) presignCalls++
    })

    // Navigate to Parquet file
    await page.getByText('events').first().click()
    await page.getByText('dt=2026-12-25').first().click()
    await page.getByText('part-00000.parquet').first().click()
    await expect(page.getByText('PARQUET').first()).toBeVisible()

    // 1. SQL Studio (#4, #5, #6)
    await page.getByRole('button', { name: /SQL 查询|SQL Query/i }).click()
    await expect(page.getByText(/扫描 120 行|scanned 120/i)).toBeVisible()

    const statBeforeTyping = statCalls
    const sqlArea = page.locator('textarea').first()
    await sqlArea.fill('SELECT event_id, http_status FROM data LIMIT 5')
    await page.waitForTimeout(250)
    // Typing must NEVER re-fetch stat or reset textarea
    expect(statCalls).toBe(statBeforeTyping)
    await expect(sqlArea).toHaveValue('SELECT event_id, http_status FROM data LIMIT 5')

    await page.getByRole('button', { name: /运行 SQL|Run SQL/i }).click()
    await expect(page.getByText(/返回 5\/|5\/.*rows/i)).toBeVisible()

    // 2. Presign TTL single-request & no cross-object leak (#10)
    await page.locator('button[title="分享链接"], button[title="Presigned URL"]').first().click()
    await expect(page.locator('select option[value="900"]').locator('..')).toBeVisible()
    expect(presignCalls).toBe(1)

    const ttlSelect = page.locator('select').filter({ has: page.locator('option[value="900"]') })
    await ttlSelect.selectOption('900')
    await page.waitForTimeout(300)
    expect(presignCalls).toBe(2) // exactly +1 request on TTL change, NOT +2!

    // Close inspector and open a second file normally -> presign strip must NOT leak
    await page.getByRole('button', { name: 'Close' }).first().click()
    await page.getByRole('button', { name: 'prod-datalake' }).first().click()
    await page.getByText('logs').first().click()
    await page.getByText('gateway-2026-12-25.jsonl.gz').first().click()
    await expect(page.getByText('JSONL').first()).toBeVisible()
    await page.waitForTimeout(250)
    expect(presignCalls).toBe(2) // zero leaked presign call on second object!
    await expect(page.locator('select option[value="900"]')).toHaveCount(0)
    // .gz object must never expose inline Edit button (#15)
    await expect(page.getByRole('button', { name: /^编辑$|^Edit$/ })).toHaveCount(0)

    expect(consoleErrors).toEqual([])
    expect(failedRequests).toEqual([])
  })

  test('Command Palette keyboard isolation, Insights Lakehouse prefix sync, and 390px narrow screen layout', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    // 1. Command Palette arrow scrolling & modal keyboard isolation (#12, #13)
    await page.keyboard.press('ControlOrMeta+k')
    const cmdInput = page.locator('input[placeholder*="命令"], input[placeholder*="command" i]')
    await expect(cmdInput).toBeVisible()
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press('ArrowDown')
    }
    await page.keyboard.press('Escape')
    await expect(cmdInput).toHaveCount(0)

    // 2. Insights -> Lakehouse sub-prefix alignment (#18)
    await page.getByText('events').first().click()
    await page.getByRole('button', { name: /洞察|Insights/i }).click()
    await page.getByRole('button', { name: /数据湖|Lakehouse/i }).click()
    await expect(page.getByRole('button', { name: /扫描整个存储桶|Scan entire bucket/i })).toBeVisible()
    await page.getByRole('button', { name: /扫描整个存储桶|Scan entire bucket/i }).click()
    await expect(page.getByText('orders_delta').first()).toBeVisible()
    await expect(page.getByText('metrics_iceberg').first()).toBeVisible()

    // 3. Governance audit Ask AI button & Connect Cloud slimmed form
    await page.getByRole('button', { name: /治理|Guard/i }).click()
    await expect(page.getByRole('button', { name: /问 AI|Ask AI/i }).first()).toBeVisible()

    // 4. 390px narrow mobile viewport (#23)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/?token=${TOKEN}`)
    await expect(page.getByText('prod-datalake').first()).toBeVisible()
    await expect(page.getByText('events').first()).toBeVisible()

    // Verify filename cell has generous readable width (not crushed by sidebar or fixed columns)
    const nameBox = await page.getByText('raw-iot-tiny').first().boundingBox()
    expect(nameBox).not.toBeNull()
    expect(nameBox!.width).toBeGreaterThan(60)
    expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(390)

    expect(consoleErrors).toEqual([])
    expect(failedRequests).toEqual([])
  })
})
