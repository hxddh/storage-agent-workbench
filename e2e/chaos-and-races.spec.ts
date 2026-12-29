import { expect, type Page, test } from '@playwright/test'

const TOKEN = process.env.SAGENT_E2E_TOKEN || 'sagent_pw_e2e'

async function openWorkbench(page: Page) {
  await page.goto(`/?token=${TOKEN}`)
  await expect(page.getByText('prod-datalake').first()).toBeVisible()
  await expect(page.getByText('events').first()).toBeVisible()
}

test.describe('Layer 5: Slow-Network Async Races, Error Chaos, Steer Follow-Up & Responsive Guard', () => {
  test('Slow-network object switch race: slow response for Object A NEVER overwrites newer Object B in Inspector', async ({
    page,
  }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    await openWorkbench(page)
    await page.getByText('raw-iot-tiny').first().click()
    await page.getByText('device-00').first().click()
    await expect(page.getByText('msg-0006.json').first()).toBeVisible()
    await expect(page.getByText('msg-0012.json').first()).toBeVisible()

    // Inject asymmetric latency: msg-0006.json takes 650ms, msg-0012.json returns immediately
    await page.route('**/api/objects/preview**', async (route) => {
      const url = route.request().url()
      if (url.includes('msg-0006.json')) {
        await new Promise((r) => setTimeout(r, 650))
      }
      await route.continue()
    })
    await page.route('**/api/objects/stat**', async (route) => {
      const url = route.request().url()
      if (url.includes('msg-0006.json')) {
        await new Promise((r) => setTimeout(r, 650))
      }
      await route.continue()
    })

    // Click A then rapidly switch to B before A resolves
    await page.getByText('msg-0006.json').first().click()
    await page.waitForTimeout(60)
    await page.getByText('msg-0012.json').first().click()

    // Wait until after the delayed msg-0006.json response has definitely settled
    await page.waitForTimeout(900)

    // Inspector MUST stay locked onto msg-0012.json and render seq: 12 (NOT stale seq: 6!)
    await expect(page.getByText('raw-iot-tiny/device-00/msg-0012.json').first()).toBeVisible()
    await expect(page.getByText(/"seq":\s*12/).first()).toBeVisible()
    await expect(page.getByText(/"seq":\s*6\b/)).toHaveCount(0)
    expect(pageErrors).toEqual([])
  })

  test('Governance bucket switch clears old state immediately and surfaces HTTP 500 error without uncaught exceptions', async ({
    page,
  }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    await openWorkbench(page)
    await page.getByRole('button', { name: /治理|Governance/i }).first().click()
    await page.getByRole('button', { name: /桶配置|Bucket Config/i }).first().click()
    await expect(page.getByText(/版本控制|Versioning/i).first()).toBeVisible()

    // Fail /api/governance when switching to media-cdn-assets
    await page.route('**/api/governance**', async (route) => {
      if (route.request().url().includes('media-cdn-assets')) {
        await new Promise((r) => setTimeout(r, 200))
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Simulated governance backend failure (500)' }),
        })
        return
      }
      await route.continue()
    })

    await page.getByText('media-cdn-assets').first().click()
    await expect(
      page.getByText(/Simulated governance backend failure|加载失败|Failed/i).first(),
    ).toBeVisible()
    expect(pageErrors).toEqual([])
  })

  test('Lakehouse HTTP 500 failure surfaces a visible error state instead of blank screen or false empty state', async ({
    page,
  }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    await openWorkbench(page)

    await page.route('**/api/lakehouse/inspect**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Lakehouse metadata read timeout (simulated)' }),
      })
    })

    await page.getByRole('button', { name: /洞察|Insights/i }).first().click()
    await page.getByRole('button', { name: /数据湖|Lakehouse/i }).first().click()
    await expect(
      page.getByText(/Lakehouse metadata read timeout/i).first(),
    ).toBeVisible()
    expect(pageErrors).toEqual([])
  })

  test('Agent SSE done.unconsumedSteers automatically triggers follow-up turn without duplicating user bubble (Codex P2 #1)', async ({
    page,
  }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    // Mark model as configured in /api/state so Agent composer submits directly
    await page.route('**/api/state', async (route) => {
      const res = await route.fetch()
      const json = await res.json()
      json.configured = true
      json.model = 'openai/gpt-4.1-mock'
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) })
    })

    const chatPrompts: string[] = []
    await page.route('**/api/chat', async (route) => {
      const body = route.request().postDataJSON() as { prompt?: string }
      chatPrompts.push(String(body?.prompt || ''))
      if (chatPrompts.length === 1) {
        const sse = [
          'event: session',
          'data: {"sessionId":"sess_steer_e2e"}',
          '',
          'event: text',
          'data: {"delta":"First turn complete."}',
          '',
          'event: done',
          'data: {"sessionId":"sess_steer_e2e","answer":"First turn complete.","inputTokens":10,"outputTokens":5,"aborted":false,"unconsumedSteers":["Follow-up from final step"]}',
          '',
        ].join('\n')
        await route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          body: sse,
        })
        return
      }
      const sse2 = [
        'event: session',
        'data: {"sessionId":"sess_steer_e2e"}',
        '',
        'event: text',
        'data: {"delta":"Second follow-up turn complete."}',
        '',
        'event: done',
        'data: {"sessionId":"sess_steer_e2e","answer":"Second follow-up turn complete.","inputTokens":12,"outputTokens":6,"aborted":false}',
        '',
      ].join('\n')
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        body: sse2,
      })
    })

    await openWorkbench(page)
    // Open the Agent sidebar via topbar Agent button inside <main>
    const agentInput = page.locator('textarea').last()
    if (!(await agentInput.isVisible().catch(() => false))) {
      await page.locator('main').getByRole('button', { name: /^Agent/i }).first().click()
    }
    await expect(agentInput).toBeVisible()
    await agentInput.fill('Check bucket health')
    await agentInput.press('Enter')

    await expect(page.getByText('First turn complete.').first()).toBeVisible()
    await expect(page.getByText('Second follow-up turn complete.').first()).toBeVisible()
    expect(chatPrompts).toEqual(['Check bucket health', 'Follow-up from final step'])
    // The follow-up steer must NOT have rendered a duplicate user bubble
    await expect(page.getByText('Follow-up from final step')).toHaveCount(0)
    expect(pageErrors).toEqual([])
  })

  test('Modal keyboard isolation blocks background view switching and 390px viewport stays overflow-free', async ({
    page,
  }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    await openWorkbench(page)

    // Open Command Palette with Cmd/Ctrl+K
    await page.keyboard.press('Control+k')
    const paletteInput = page.locator('input[placeholder*="搜索"], input[placeholder*="Search"], input[placeholder*="命令"], input[placeholder*="Command"]').last()
    await expect(paletteInput).toBeVisible()

    // While modal is open, Cmd/Ctrl+2 must NOT switch background tab to Insights
    await page.keyboard.press('Control+2')
    await page.keyboard.press('Escape')
    // Background should still be on Files view (showing events folder)
    await expect(page.getByText('events').first()).toBeVisible()

    // Switch to 390px mobile viewport and assert zero horizontal document overflow
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(150)
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)
    expect(pageErrors).toEqual([])
  })
})
