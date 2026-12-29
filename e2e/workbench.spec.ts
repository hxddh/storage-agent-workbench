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
    await expect(page.locator('header').getByText(/命中|found/i)).toBeVisible()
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
    await expect(page.locator('span', { hasText: /^STANDARD_IA$/ }).first()).toBeVisible()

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

    // 3. Governance audit Ask Agent button & sub-tab switch does NOT duplicate audit (#4)
    let auditCalls = 0
    page.on('request', (req) => {
      if (req.url().includes('/api/audit')) auditCalls++
    })
    await page.getByRole('button', { name: /治理|Guard/i }).click()
    await expect(page.getByRole('button', { name: /问 Agent|Ask Agent/i }).first()).toBeVisible()
    const auditsAfterOpen = auditCalls
    await page.getByRole('button', { name: /桶配置|Bucket Config/i }).click()
    await page.waitForTimeout(200)
    await page.getByRole('button', { name: /安全与成本体检|Audit/i }).click()
    await page.waitForTimeout(200)
    expect(auditCalls).toBe(auditsAfterOpen)

    // 4. 390px narrow mobile viewport: readable bucket name, overflow actions, and row actions (#1, #2, #3)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/?token=${TOKEN}`)
    const bucketBtn = page.locator('header button[title="prod-datalake"]').first()
    await expect(bucketBtn).toBeVisible()
    const bucketBox = await bucketBtn.boundingBox()
    expect(bucketBox).not.toBeNull()
    expect(bucketBox!.width).toBeGreaterThan(80)

    // Mobile search toggle expands search bar cleanly (#1)
    await page.getByRole('button', { name: /搜索对象|Search objects/i }).click()
    await expect(
      page.locator('input[placeholder*="过滤"], input[placeholder*="Filter"]').last(),
    ).toBeVisible()

    // Mobile overflow menu exposes New Folder, Copy/Sync, Refresh (#2)
    await page.getByRole('button', { name: /更多操作|More actions/i }).click()
    await expect(page.getByRole('button', { name: /新建目录|New Folder/i })).toBeVisible()
    await expect(page.getByRole('button', { name: /跨云同步|Copy \/ Sync/i })).toBeVisible()
    await expect(page.getByRole('button', { name: /刷新|Refresh/i })).toBeVisible()
    await page.getByRole('button', { name: /刷新|Refresh/i }).click()

    // Verify filename cell has generous readable width and row actions trigger works on 390px (#3)
    const nameBox = await page.getByText('raw-iot-tiny').first().boundingBox()
    expect(nameBox).not.toBeNull()
    expect(nameBox!.width).toBeGreaterThan(60)
    expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(390)

    await page.getByText('reports').first().click()
    await expect(page.getByText('storage-cost-summary.csv').first()).toBeVisible()
    await page.getByRole('button', { name: /对象操作|Object actions/i }).first().click()
    await expect(page.getByRole('button', { name: /下载|Download/i })).toBeVisible()
    await expect(page.getByRole('button', { name: /分享链接|Presign/i })).toBeVisible()

    expect(consoleErrors).toEqual([])
    expect(failedRequests).toEqual([])
  })

  test('Single upload filename, drop fallback, Lakehouse single-scan & error UI, Model hint, Copilot lock & token reset, SQL stale clear, and active conn delete reset', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    // 1. Single-file upload displays exact filename (#11)
    const fileInput = page.locator('input[type="file"]').first()
    await fileInput.setInputFiles({
      name: 'hello-v58.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello storage agent'),
    })
    await expect(page.getByText(/已上传 hello-v58\.txt|Uploaded hello-v58\.txt/)).toBeVisible()

    // 2. Drop event where webkitGetAsEntry returns null falls back to dataTransfer.files (#12)
    await page.evaluate(() => {
      const target = document.querySelector('main > div') as HTMLElement
      const dt = new DataTransfer()
      dt.items.add(new File(['drop-fallback-content'], 'dropped-fallback.txt', { type: 'text/plain' }))
      // Simulate WebView / Chromium where webkitGetAsEntry exists on item but returns null
      const item = dt.items[0] as DataTransferItem & { webkitGetAsEntry?: () => null }
      Object.defineProperty(item, 'webkitGetAsEntry', { value: () => null, configurable: true })
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await expect(page.getByText(/已上传 dropped-fallback\.txt|Uploaded dropped-fallback\.txt/)).toBeVisible()

    // 3. Model connectivity test failure displays backend hint (#9)
    await page.route('**/api/test-model', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: 'HTTP 401 Unauthorized',
          hint: 'Verify your API key in provider console',
        }),
      })
    })
    await page.keyboard.press('ControlOrMeta+l')
    await page.getByRole('button', { name: /DeepSeek|配置模型|Set Model/i }).first().click()
    await page.getByRole('button', { name: /验证连通性|Verify Key/i }).click()
    await expect(page.getByText(/HTTP 401 Unauthorized — Verify your API key in provider console/)).toBeVisible()
    await page.keyboard.press('Escape')
    await page.unroute('**/api/test-model')

    // 4. Copilot disables New Chat / History / composer during streaming & clears tokenUsage on session restore (#7, #8)
    await page.route('**/api/state', async (route) => {
      const res = await route.fetch()
      const json = (await res.json()) as Record<string, unknown>
      json.configured = true
      json.model = 'deepseek-chat'
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) })
    })
    await page.route('**/api/sessions', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sessions: [{ id: 'sess-prev-1', title: 'Previous Audit Session', updatedAt: '2026-12-27T08:00:00Z' }],
        }),
      })
    })
    await page.route('**/api/sessions/sess-prev-1', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          meta: { id: 'sess-prev-1' },
          messages: [{ role: 'user', content: 'Old question' }, { role: 'assistant', content: 'Old answer' }],
        }),
      })
    })
    let releaseStream!: () => void
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve
    })
    await page.route('**/api/chat', async (route) => {
      await streamGate
      const sse = [
        'event: session\ndata: {"sessionId":"sess-live-1"}\n\n',
        'event: text\ndata: {"delta":"All clear."}\n\n',
        'event: usage\ndata: {"inputTokens":100,"outputTokens":50}\n\n',
      ].join('')
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse })
    })

    await page.goto(`/?token=${TOKEN}`)
    await expect(page.getByText('prod-datalake').first()).toBeVisible()
    await page.keyboard.press('ControlOrMeta+l')
    const composer = page.locator('aside textarea').first()
    await composer.fill('Check bucket health')
    await composer.press('Enter')

    // While streaming, New Chat and History buttons must remain disabled (#7), while composer stays enabled for live Mid-Turn Steer (v59.0.0)
    await expect(composer).toBeEnabled()
    await expect(composer).toHaveAttribute('placeholder', /中途纠偏|Steer mid-turn/i)
    await expect(page.locator('button[title="新建对话"], button[title="New Chat"]')).toBeDisabled()
    await expect(page.locator('button[title="历史会话"], button[title="Session History"]')).toBeDisabled()

    // Release stream -> verify token usage appears, then resume historical session -> token usage clears (#8)
    releaseStream()
    await expect(page.getByText('150 tok')).toBeVisible()
    await page.locator('button[title="历史会话"], button[title="Session History"]').click()
    await page.getByRole('button', { name: /Previous Audit Session/i }).click()
    await expect(page.getByText('Old answer')).toBeVisible()
    await expect(page.getByText('150 tok')).toHaveCount(0)
    await page.keyboard.press('ControlOrMeta+l')
    await page.unroute('**/api/state')
    await page.unroute('**/api/sessions')
    await page.unroute('**/api/sessions/sess-prev-1')
    await page.unroute('**/api/chat')

    // 5. Lakehouse inspects only ONCE per open (no count-update re-scan, #6) & shows error UI on failure (#5)
    let lakehouseCalls = 0
    page.on('request', (req) => {
      if (req.url().includes('/api/lakehouse/inspect')) lakehouseCalls++
    })
    await page.getByRole('button', { name: /洞察|Insights/i }).click()
    await page.getByRole('button', { name: /数据湖|Lakehouse/i }).click()
    await expect(page.getByText('orders_delta').first()).toBeVisible()
    await page.waitForTimeout(300)
    expect(lakehouseCalls).toBe(1)

    await page.route('**/api/lakehouse/inspect**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Simulated Lakehouse backend error' }),
      })
    })
    await page.getByRole('button', { name: /文件|Files/i }).click()
    await page.getByRole('button', { name: /洞察|Insights/i }).click()
    await page.getByRole('button', { name: /数据湖|Lakehouse/i }).click()
    await expect(
      page.getByRole('main').getByText(/Simulated Lakehouse backend error/),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: /重试扫描|Retry scan/i })).toBeVisible()
    await page.unroute('**/api/lakehouse/inspect**')

    // 6. SQL re-run clears previous results while query is in flight (#13)
    await page.getByRole('button', { name: /文件|Files/i }).click()
    await page.getByText('events').first().click()
    await page.getByText('dt=2026-12-25').first().click()
    await page.getByText('part-00000.parquet').first().click()
    await page.getByRole('button', { name: /SQL 查询|SQL Query/i }).click()
    await expect(page.getByText(/扫描 120 行|scanned 120/i)).toBeVisible()

    let releaseSql!: () => void
    const sqlGate = new Promise<void>((resolve) => {
      releaseSql = resolve
    })
    await page.route('**/api/objects/query', async (route) => {
      await sqlGate
      await route.continue()
    })
    await page.getByRole('button', { name: /运行 SQL|Run SQL/i }).click()
    // Old scan badge must disappear immediately while new query is running
    await expect(page.getByText(/扫描 120 行|scanned 120/i)).toHaveCount(0)
    releaseSql()
    await expect(page.getByText(/扫描 120 行|scanned 120/i)).toBeVisible()
    await page.unroute('**/api/objects/query')

    // 7. Deleting active connection resets bucket/prefix/inspector and falls back cleanly (#10)
    await page.evaluate(async () => {
      await fetch('/api/connections', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'temp-e2e-conn',
          provider: 's3-compatible',
          region: 'us-east-1',
          endpoint: 'http://127.0.0.1:9',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          defaultBucket: 'temp-bucket',
        }),
      })
    })
    await page.route('**/api/buckets?conn=temp-e2e-conn', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, bucketDetails: [{ name: 'temp-bucket' }] }),
      })
    })
    await page.route('**/api/objects?conn=temp-e2e-conn**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          bucket: 'temp-bucket',
          prefix: '',
          folders: [],
          objects: [{ key: 'only.txt', name: 'only.txt', isFolder: false, size: 12 }],
          truncated: false,
        }),
      })
    })
    await page.goto(`/?token=${TOKEN}`)
    await expect(page.getByText('temp-e2e-conn').first()).toBeVisible()
    await page.getByText('temp-e2e-conn').first().click()
    await expect(page.getByRole('button', { name: 'temp-bucket' })).toBeVisible()
    await page.getByRole('button', { name: 'temp-bucket' }).click()
    await expect(page.locator('header button[title="temp-bucket"]')).toBeVisible()

    const connRow = page
      .getByText('temp-e2e-conn')
      .first()
      .locator('xpath=ancestor::div[contains(@class,"group")]')
    await connRow.hover()
    await connRow.locator('button[title="移除连接"], button[title="Remove connection"]').click()
    await connRow.getByRole('button', { name: /^移除$|^Remove$/i }).click()
    await expect(
      page.getByText(/已移除连接 temp-e2e-conn|Removed connection temp-e2e-conn/),
    ).toBeVisible()
    await expect(page.locator('header button[title="temp-bucket"]')).toHaveCount(0)
    await expect(page.locator('header button[title="prod-datalake"]')).toBeVisible()
    await page.unroute('**/api/buckets?conn=temp-e2e-conn')
    await page.unroute('**/api/objects?conn=temp-e2e-conn**')

    // 8. Privacy-first zero-outbound update check on startup + manual check & native download toast (#7)
    let updateCheckHits = 0
    await page.route('**/api/update-check**', async (route) => {
      updateCheckHits++
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          currentVersion: '58.3.0',
          latestVersion: '99.0.0',
          updateAvailable: true,
          releaseUrl: 'https://github.com/hxddh/storage-agent-workbench/releases/tag/v99.0.0',
          enabled: false,
          checked: true,
        }),
      })
    })
    await page.goto(`/?token=${TOKEN}`)
    await expect(page.getByText('prod-datalake').first()).toBeVisible()
    await page.waitForTimeout(250)
    expect(updateCheckHits).toBe(0)

    // Manual update check from Settings modal surfaces the release link
    await page.keyboard.press('ControlOrMeta+,')
    const settingsDialog = page.locator('[role="dialog"]')
    await expect(settingsDialog).toBeVisible()
    await settingsDialog.getByRole('button', { name: /立即检查更新|Check for updates/i }).click()
    await expect(settingsDialog.getByRole('link', { name: /v99\.0\.0/ })).toBeVisible()
    expect(updateCheckHits).toBe(1)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('link', { name: 'v99.0.0' })).toBeVisible()

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('sagent:download-done', { detail: { ok: true, fileName: 'report.csv' } }),
      )
    })
    await expect(
      page.getByText(/已保存到下载：report\.csv|Saved to Downloads: report\.csv/),
    ).toBeVisible()
    await page.unroute('**/api/update-check**')

    // Only the 1 intentional 500 mock on /api/lakehouse/inspect is allowed
    const lakehouse500s = failedRequests.filter((f) => f.includes('/api/lakehouse/inspect'))
    const unexpectedFailures = failedRequests.filter((f) => !f.includes('/api/lakehouse/inspect'))
    const unexpectedConsoleErrors = consoleErrors.filter(
      (e) => !e.includes('Failed to load resource: the server responded with a status of 500'),
    )
    expect(lakehouse500s.length).toBe(1)
    expect(unexpectedFailures).toEqual([])
    expect(unexpectedConsoleErrors).toEqual([])
  })

  test('v58.2.0 craft & bug regressions: 2-step context delete, Inspector retry, Command Palette kbd chips, 768px tablet Copilot overlay, and 390px zero-overflow Governance/Insights', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    // 1. Command Palette displays Raycast-style shortcut chips
    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.locator('[role="dialog"] kbd', { hasText: '⌘1' })).toBeVisible()
    await expect(page.locator('[role="dialog"] kbd', { hasText: '⌘,' })).toBeVisible()
    await page.keyboard.press('Escape')

    // 2. Context menu Delete requires 2-step confirmation (never deletes on first click)
    await page.getByText('reports').first().click()
    await expect(page.getByText('storage-cost-summary.csv').first()).toBeVisible()
    await page.getByRole('button', { name: /对象操作|Object actions/i }).first().click()
    const menu = page.locator('[role="menu"]')
    await expect(menu).toBeVisible()
    await menu.getByRole('button', { name: /^删除$|^Delete$/ }).click()
    // Menu stays open and asks for confirmation; object is still present
    await expect(menu.getByRole('button', { name: /确认删除|Confirm Delete/i })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(page.getByText('storage-cost-summary.csv').first()).toBeVisible()

    // 3. ObjectInspector load failure shows Retry card instead of stale previous content
    await page.getByText('storage-cost-summary.csv').first().click()
    await expect(page.locator('[data-inspector-panel="true"]')).toBeVisible()
    await expect(page.getByText('CSV').first()).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).first().click()

    await page.route('**/api/objects/preview**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Simulated preview load failure' }),
      })
    })
    await page.getByText('storage-cost-summary.csv').first().click()
    await expect(
      page.locator('[data-inspector-panel="true"]').getByText('Simulated preview load failure'),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: /重试加载|Retry/i })).toBeVisible()
    await page.unroute('**/api/objects/preview**')
    await page.getByRole('button', { name: /重试加载|Retry/i }).click()
    await expect(page.getByText('CSV').first()).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).first().click()

    // 4. 768px Tablet: opening Agent panel overlays cleanly without crushing <main>
    await page.setViewportSize({ width: 768, height: 900 })
    await page.keyboard.press('ControlOrMeta+l')
    await expect(page.locator('[data-agent-panel="true"]')).toBeVisible()
    const mainBox = await page.locator('main').boundingBox()
    expect(mainBox).not.toBeNull()
    expect(mainBox!.width).toBeGreaterThanOrEqual(480)
    await page.keyboard.press('Escape')

    // 5. 390px Mobile: Governance & Insights headers fit without horizontal page overflow
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/?token=${TOKEN}`)
    await expect(page.getByText('prod-datalake').first()).toBeVisible()

    // Open mobile sidebar drawer -> switch to Governance
    await page.locator('header button').first().click()
    await page.getByRole('button', { name: /治理|Guard/i }).click()
    await expect(page.getByText(/健康评分|Health Score/i)).toBeVisible()
    const govOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(govOverflow).toBeLessThanOrEqual(1)

    // Switch to Insights
    await page.locator('header button').first().click()
    await page.getByRole('button', { name: /洞察|Insights/i }).click()
    await expect(page.getByText(/实际|Actual/i).first()).toBeVisible()
    const insOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(insOverflow).toBeLessThanOrEqual(1)

    // Only the 1 intentional 500 mock on /api/objects/preview is allowed
    const preview500s = failedRequests.filter((f) => f.includes('/api/objects/preview'))
    const unexpectedFailures = failedRequests.filter((f) => !f.includes('/api/objects/preview'))
    const unexpectedConsoleErrors = consoleErrors.filter(
      (e) => !e.includes('Failed to load resource: the server responded with a status of 500'),
    )
    expect(preview500s.length).toBe(1)
    expect(unexpectedFailures).toEqual([])
    expect(unexpectedConsoleErrors).toEqual([])
  })

  test('v58.3.0 regressions: Governance bucket switch clears stale gov (#1), saveGov syncs drafts (#3), undelete & single restore errors (#2/#4), and Cmd+1/2/3 blocked behind modal & TransfersDrawer (#5)', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    // 1. Bug #5: Cmd+1/2/3 must NOT switch background tabs when a modal or TransfersDrawer is open (even if focus is not in an input)
    await page.keyboard.press('ControlOrMeta+,')
    const modal = page.locator('[role="dialog"]')
    await expect(modal).toBeVisible()
    // Blur focus away from any input by clicking dialog header
    await modal.locator('> div').first().click({ position: { x: 24, y: 20 } })
    await page.keyboard.press('ControlOrMeta+2')
    await page.keyboard.press('ControlOrMeta+3')
    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    // Still on Objects tab (events folder visible, Governance Health Score NOT visible)
    await expect(page.getByText('events').first()).toBeVisible()
    await expect(page.getByText(/健康评分|Health Score/i)).toHaveCount(0)

    // TransfersDrawer also blocks Cmd+2/3
    await page.locator('button[title*="传输"], button[title*="Transfer"]').first().click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+3')
    await page.keyboard.press('Escape')
    await expect(page.getByText('events').first()).toBeVisible()

    // 2. Bug #1 & #3: Governance bucket switch clears stale gov immediately, and saveGov syncs policyDraft & corsDraft
    await page.keyboard.press('ControlOrMeta+3')
    await expect(page.getByText(/健康评分|Health Score/i)).toBeVisible()
    await page.getByRole('button', { name: /桶配置|Bucket Config/i }).click()
    const policyArea = page.locator('textarea').first()
    await expect(policyArea).toBeVisible()
    const initialPolicy = await policyArea.inputValue()
    expect(initialPolicy).toContain('prod-datalake')

    // Mock saveGov returning canonical normalized policy & CORS -> editor drafts must sync to server response (#3)
    await page.route('**/api/governance/save', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            governance: {
              bucket: 'prod-datalake',
              versioning: 'Enabled',
              encryption: 'AES256',
              publicAccessBlock: {
                blockPublicAcls: true,
                ignorePublicAcls: true,
                blockPublicPolicy: true,
                restrictPublicBuckets: true,
              },
              policy: {
                Version: '2012-10-17',
                Statement: [{ Sid: 'NormalizedByServer' }],
              },
              corsRules: [
                {
                  allowedOrigins: ['https://app.example.com'],
                  allowedMethods: ['GET'],
                  allowedHeaders: ['*'],
                  maxAgeSeconds: 600,
                },
              ],
            },
          }),
        })
        return
      }
      await route.continue()
    })
    await page.getByRole('button', { name: /保存策略|Save Policy/i }).click()
    await expect(policyArea).toHaveValue(/NormalizedByServer/)
    const corsArea = page.locator('textarea').nth(1)
    await expect(corsArea).toHaveValue(/https:\/\/app\.example\.com/)
    await page.unroute('**/api/governance/save')

    // Switch to another bucket with a gated GET /api/governance -> old policy must clear immediately (#1)
    let releaseGov!: () => void
    const govGate = new Promise<void>((resolve) => {
      releaseGov = resolve
    })
    await page.route('**/api/governance?conn=sandbox&bucket=media-cdn-assets', async (route) => {
      await govGate
      await route.continue()
    })
    await page.getByRole('button', { name: 'media-cdn-assets' }).click()
    // While media-cdn-assets governance is still loading, stale prod-datalake policy must NOT be shown
    await expect(page.locator('textarea')).toHaveCount(0)
    releaseGov()
    await expect(page.locator('textarea').first()).toBeVisible()
    await page.unroute('**/api/governance?conn=sandbox&bucket=media-cdn-assets')

    // 3. Bug #2: Deleted objects scan failure surfaces error state + Retry button
    await page.route('**/api/ops/deleted**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Simulated deleted objects scan failure' }),
      })
    })
    await page.getByRole('button', { name: /诊断工具|Diagnostics/i }).click()
    await expect(
      page.getByRole('main').getByText('Simulated deleted objects scan failure'),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: /重试|Retry/i })).toBeVisible()
    await page.unroute('**/api/ops/deleted**')

    // 4. Bug #4: Single delete-marker restore failure catches error and shows toast without unhandled promise rejection
    await page.route('**/api/ops/deleted**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          deleted: [
            {
              key: 'accidental/report.csv',
              deleteMarkerVersionId: 'dm-err-1',
              deletedAt: '2026-12-27T00:00:00Z',
              previousSize: 512,
            },
          ],
        }),
      })
    })
    await page.route('**/api/ops/undelete', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Simulated single undelete failure' }),
      })
    })
    await page.getByRole('button', { name: /重试|Retry/i }).click()
    await expect(page.getByText('accidental/report.csv')).toBeVisible()
    await page.getByRole('button', { name: /立即恢复|Restore Now/i }).click()
    await expect(page.getByText('Simulated single undelete failure')).toBeVisible()
    await page.unroute('**/api/ops/deleted**')
    await page.unroute('**/api/ops/undelete')

    // 5. Presigned URL X-Ray renders expired status + actionable issues/fix directly (not hidden in raw JSON)
    await page.getByRole('button', { name: /URL 诊断|URL X-Ray/i }).click()
    const expiredUrl =
      'https://prod-datalake.s3.us-east-1.amazonaws.com/reports/demo.csv?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=ASIA1234567890EXAMPLE%2F20200101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef'
    await page.locator('main textarea').first().fill(expiredUrl)
    await page.getByRole('button', { name: /解析并诊断|Decode & Diagnose/i }).click()
    await expect(
      page.locator('main span', { hasText: /^链接已过期$|^Presigned URL expired$/ }),
    ).toBeVisible()
    await expect(
      page.locator('main div.font-medium', { hasText: /\[URL_EXPIRED\]/ }),
    ).toBeVisible()
    await expect(
      page.locator('main div.font-medium', { hasText: /\[MISSING_STS_SECURITY_TOKEN\]/ }),
    ).toBeVisible()

    // Verify only the 2 intentional 500 mocks occurred, zero pageerrors
    const expected500s = failedRequests.filter(
      (f) => f.includes('/api/ops/deleted') || f.includes('/api/ops/undelete'),
    )
    const unexpectedFailures = failedRequests.filter(
      (f) => !f.includes('/api/ops/deleted') && !f.includes('/api/ops/undelete'),
    )
    const unexpectedConsoleErrors = consoleErrors.filter(
      (e) => !e.includes('Failed to load resource: the server responded with a status of 500'),
    )
    expect(expected500s.length).toBe(2)
    expect(unexpectedFailures).toEqual([])
    expect(unexpectedConsoleErrors).toEqual([])
  })

  test('v58.5.0: Agent rename (zero Copilot branding), Lance AI Lakehouse insights, tiered Space Lens telemetry, and 0-LIST Offline Inventory analysis', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    // 1. Agent rename: top-right button says Agent (⌘L), opens [data-agent-panel="true"], zero visible "Copilot" text
    const agentBtn = page.locator('button[title="Agent (⌘L)"]').first()
    await expect(agentBtn).toBeVisible()
    await agentBtn.click()
    const agentPanel = page.locator('[data-agent-panel="true"]')
    await expect(agentPanel).toBeVisible()
    await expect(agentPanel).not.toContainText(/Copilot/i)
    await page.locator('button[aria-label="Close Agent"]').click()
    await expect(agentPanel).toHaveCount(0)

    // 2. Insights -> Space & Cost: confidence badge + API cost telemetry + 1-click 0-LIST Offline Inventory analysis
    await page.keyboard.press('ControlOrMeta+2')
    await expect(page.getByText(/精确全量|Exact/i).first()).toBeVisible()
    await expect(page.getByText(/LIST ·/).first()).toBeVisible()

    // Click discovered 0-LIST Offline Inventory button -> renders inventory Treemap & 0 LIST badge
    const invBtn = page.getByRole('button', { name: /离线清单分析|Analyze Inventory/i })
    await expect(invBtn).toBeVisible()
    await invBtn.click()
    await expect(page.getByText(/离线清单 · 0 LIST|Offline Inventory · 0 LIST/i)).toBeVisible()
    await expect(page.getByText('archive-cold').first()).toBeVisible()
    await expect(page.getByText(/0 LIST ·/).first()).toBeVisible()

    // Return to live scan cleanly
    await page.getByRole('button', { name: /返回实时扫描|Back to Live Scan/i }).click()
    await expect(page.getByText(/精确全量|Exact/i).first()).toBeVisible()

    // 3. Insights -> Lakehouse: renders Delta, Iceberg, AND Lance v2.1 (embeddings.lance) with vector & index metrics
    await page.getByRole('button', { name: /数据湖|Lakehouse/i }).click()
    await expect(page.getByText('embeddings.lance').first()).toBeVisible()
    await expect(page.getByText('Lance v2.1').first()).toBeVisible()
    await expect(page.getByText('vector<float>[1536]').first()).toBeVisible()
    await expect(page.getByText('embedding_ivf_pq_idx').first()).toBeVisible()
    await expect(page.getByText(/1 个分片未建索引|1 unindexed frag/i).first()).toBeVisible()

    expect(failedRequests).toEqual([])
    expect(consoleErrors).toEqual([])
  })

  test('v59.0.0: Design D logo, Command Palette Lance label, inline SQL NL-to-SQL bar, in-place Agent actions, and stopped-scan states', async ({
    page,
  }) => {
    const { consoleErrors, failedRequests } = attachGuards(page)
    await openWorkbench(page)

    // 1. Logo 01 (glass-cloud-01) BrandMark rendered in Sidebar and Agent toggle button
    const brandMarks = page.locator('svg[data-brand-mark="glass-cloud-01"]')
    await expect(brandMarks.first()).toBeVisible()
    expect(await brandMarks.count()).toBeGreaterThanOrEqual(2)

    // 2. Command Palette shows Delta / Iceberg / Lance & Agent group for natural language
    await page.keyboard.press('ControlOrMeta+k')
    const cmdInput = page.locator('input[placeholder*="搜索"], input[placeholder*="Search"]').last()
    await expect(cmdInput).toBeVisible()
    await expect(page.getByText(/Delta \/ Iceberg \/ Lance/)).toBeVisible()
    await cmdInput.fill('find largest files')
    await expect(page.getByText('Agent', { exact: true }).first()).toBeVisible()
    await page.keyboard.press('Escape')

    // 3. Multi-select dock exposes in-place Ask Agent / 交给 Agent button
    const firstCheckbox = page.locator('main input[type="checkbox"]').nth(1)
    await firstCheckbox.check()
    await expect(page.getByRole('button', { name: /交给 Agent|Ask Agent/i })).toBeVisible()
    await firstCheckbox.uncheck()

    // 4. ObjectInspector SQL Studio inline NL-to-SQL bar works out-of-the-box (zero API key)
    await page.getByText('events').first().click()
    await page.getByText('dt=2026-12-25').first().click()
    await page.getByText('part-00000.parquet').first().click()
    await page.getByRole('button', { name: /SQL 查询|SQL Query/i }).first().click()
    const nlInput = page.locator(
      'input[aria-label="自然语言生成 SQL"], input[aria-label="Natural language to SQL"]',
    )
    await expect(nlInput).toBeVisible()
    await nlInput.fill('count total rows')
    await page.getByRole('button', { name: /生成 SQL|Write SQL/i }).click()
    await expect(page.locator('textarea').first()).toHaveValue(/SELECT COUNT\(\*\)/i)

    // 5. Lakehouse table cards expose in-place Ask Agent / 问 Agent button
    await page.getByRole('button', { name: /洞察|Insights/i }).click()
    await page.getByRole('button', { name: /数据湖|Lakehouse/i }).click()
    await page.getByRole('button', { name: /扫描整个存储桶|Scan entire bucket/i }).click()
    await expect(page.getByText('embeddings.lance').first()).toBeVisible()
    await expect(page.getByRole('button', { name: /问 Agent|Ask Agent/i }).first()).toBeVisible()

    // 6. Stopping an in-flight Space scan shows explicit stopped card instead of blank screen (#11)
    await page.route('**/api/analytics/space**', async (route) => {
      await new Promise((r) => setTimeout(r, 4000))
      await route.abort().catch(() => {})
    })
    await page.getByRole('button', { name: /空间成本|Space & Cost/i }).click()
    const stopBtn = page.getByRole('button', { name: /停止|Stop/i }).first()
    await expect(stopBtn).toBeVisible()
    await stopBtn.click()
    await expect(page.getByText(/空间扫描已停止|Space scan stopped/i)).toBeVisible()
    await expect(page.getByRole('button', { name: /重新扫描|Rescan/i }).last()).toBeVisible()
    await page.unroute('**/api/analytics/space**')

    // 7. Stopping an in-flight Lakehouse scan shows explicit stopped card instead of "no tables" (#11)
    await page.route('**/api/lakehouse/inspect**', async (route) => {
      await new Promise((r) => setTimeout(r, 4000))
      await route.abort().catch(() => {})
    })
    await page.getByRole('button', { name: /数据湖|Lakehouse/i }).click()
    const stopLhBtn = page.getByRole('button', { name: /停止|Stop/i }).first()
    await expect(stopLhBtn).toBeVisible()
    await stopLhBtn.click()
    await expect(page.getByText(/数据湖扫描已停止|Lakehouse scan stopped/i)).toBeVisible()
    await page.unroute('**/api/lakehouse/inspect**')

    expect(failedRequests).toEqual([])
    expect(consoleErrors).toEqual([])
  })
})
