import type { Page } from '@playwright/test'
import { type Change, changeDialog, expect, openGovernance, patchJson, test } from './fixtures'

interface ChatRequest {
  prompt: string
  steerOnly?: boolean
  workbenchContext: { bucket: string; prefix: string; activeTab: string }
}

/** Takes the place of the model: the test sends the events of each turn itself. */
class FakeAgent {
  constructor(private readonly page: Page) {}

  async install() {
    await patchJson(this.page, '**/api/state', (state) => {
      state.configured = true
      state.model = 'e2e/test-model'
    })
    await this.page.addInitScript(() => {
      const w = window as any
      w.agent = { turns: [], steers: [], decisions: [], stream: null }
      const real = window.fetch.bind(window)
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
      window.fetch = async (input, init) => {
        const url = String(input instanceof Request ? input.url : input)
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        if (url.endsWith('/api/approve')) {
          w.agent.decisions.push(body)
          return json({ ok: true })
        }
        if (!url.endsWith('/api/chat')) return real(input, init)
        if (body.steerOnly) {
          w.agent.steers.push(body)
          return json({ ok: true })
        }
        w.agent.turns.push(body)
        return new Response(
          new ReadableStream({
            start: (controller) => {
              w.agent.stream = controller
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
    })
  }

  async ask(text: string) {
    await this.page.keyboard.press('ControlOrMeta+l')
    await this.type(text)
  }

  async type(text: string) {
    await composer(this.page).fill(text)
    await composer(this.page).press('Enter')
  }

  private read = <T>(what: string) => this.page.evaluate((k) => (window as any).agent[k] as T, what)
  turns = () => this.read<ChatRequest[]>('turns')
  steers = () => this.read<ChatRequest[]>('steers')
  decisions = () => this.read<Array<{ id: string; decision: string }>>('decisions')

  /** Sends one event of the turn with this number. */
  async send(turn: number, event: string, data: unknown) {
    await expect.poll(async () => (await this.turns()).length).toBe(turn)
    await this.page.evaluate(
      ([e, d]) => {
        ;(window as any).agent.stream.enqueue(
          new TextEncoder().encode(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`),
        )
      },
      [event, data] as const,
    )
  }

  async finish(turn: number, done: Record<string, unknown> = {}) {
    await this.send(turn, 'done', { sessionId: 's1', unconsumedSteers: 0, ...done })
    await this.page.evaluate(() => (window as any).agent.stream.close())
  }
}

const panel = (page: Page) => page.locator('[data-agent-panel="true"]')
const composer = (page: Page) => panel(page).locator('textarea')
const card = (page: Page) => page.getByTestId('agent-approval-card')
const button = (page: Page, id: string) => card(page).locator(`[data-approval-action="${id}"]`)

let agent: FakeAgent
test.beforeEach(async ({ page, open }) => {
  agent = new FakeAgent(page)
  await agent.install()
  await open()
})

test('a message the turn did not see becomes the next turn, with its own context', async ({
  page,
}) => {
  await agent.ask('Check the bucket')
  await agent.send(1, 'session', { sessionId: 's1' })
  await agent.type('Also look here')
  await expect.poll(async () => (await agent.steers()).length).toBe(1)
  // The person moves on before the turn ends.
  await openGovernance(page)
  await agent.send(1, 'text', { delta: 'First answer.' })
  await agent.finish(1, { unconsumedSteers: 1 })
  await agent.send(2, 'text', { delta: 'Second answer.' })
  await agent.finish(2)
  await expect(panel(page).getByText('Second answer.')).toBeVisible()
  const [first, second] = await agent.turns()
  expect(first!.prompt).toBe('Check the bucket')
  expect(second).toMatchObject({
    prompt: 'Also look here',
    workbenchContext: { bucket: 'prod-datalake', activeTab: 'objects' },
  })
  await expect(panel(page).getByText('Also look here')).toHaveCount(1)
})

test('a message typed before the session exists is sent with the context of that moment', async ({
  page,
}) => {
  await agent.ask('Check the bucket')
  await agent.type('Early note')
  await openGovernance(page)
  await agent.send(1, 'session', { sessionId: 's1' })
  await expect.poll(async () => (await agent.steers()).length).toBe(1)
  expect((await agent.steers())[0]).toMatchObject({
    prompt: 'Early note',
    workbenchContext: { activeTab: 'objects' },
  })
  await agent.finish(1)
})

test('says when an answer stopped early, and says nothing otherwise', async ({ page }) => {
  await agent.ask('Long task')
  await agent.send(1, 'text', { delta: 'Part of it.' })
  await agent.finish(1, { stopReason: 'length' })
  await expect(page.getByTestId('agent-notice')).toHaveCount(1)
  await agent.type('Short task')
  await agent.send(2, 'text', { delta: 'All of it.' })
  await agent.finish(2)
  await expect(panel(page).getByText('All of it.')).toBeVisible()
  await expect(page.getByTestId('agent-notice')).toHaveCount(1)
})

test.describe('approving a change', () => {
  let change: Change
  test.beforeEach(async ({ api }) => {
    change = await api.propose('prod-datalake', {
      type: 'delete',
      items: [{ key: 'reports/storage-cost-summary.csv' }],
    })
    await agent.ask('Clean up')
    await agent.send(1, 'session', { sessionId: 's1' })
    await agent.send(1, 'text', { delta: 'A long line of findings.\n\n'.repeat(60) })
    await agent.send(1, 'approval_request', {
      id: 'approval-1',
      tool: 'propose_change',
      reason: 'Delete a report',
      preview: '',
      change,
    })
  })

  test('shows its risks, is in view, and cannot be allowed for the session', async ({ page }) => {
    await expect(card(page).getByTestId('risk-data_loss')).toBeVisible()
    await expect(card(page).getByTestId('change-diff')).toContainText('storage-cost-summary.csv')
    await expect(button(page, 'allow-session')).toHaveCount(0)
    await expect(button(page, 'allow-once')).toBeInViewport({ ratio: 1 })
    await button(page, 'allow-once').click()
    await expect(card(page)).toHaveCount(0)
    expect(await agent.decisions()).toEqual([{ id: 'approval-1', decision: 'allow-once' }])
    await agent.finish(1)
  })

  test('Esc denies it, but not while a dialog is open', async ({ page }) => {
    await expect(card(page)).toBeVisible()
    await page.getByTestId('open-changes').click()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('changes-modal')).toHaveCount(0)
    await expect(card(page)).toBeVisible()
    expect(await agent.decisions()).toEqual([])
    await page.keyboard.press('Escape')
    await expect(card(page)).toHaveCount(0)
    expect(await agent.decisions()).toEqual([{ id: 'approval-1', decision: 'deny' }])
    await agent.finish(1)
  })

  test('goes away when it was decided elsewhere', async ({ page }) => {
    await expect(card(page)).toBeVisible()
    await agent.send(1, 'change', { change: { ...change, status: 'rejected' } })
    await expect(card(page)).toHaveCount(0)
    await agent.finish(1)
  })
})

test('a step of a plan can be taken out before it is approved', async ({ page, api }) => {
  const remove = (key: string) => ({
    bucket: 'prod-datalake',
    intent: { type: 'delete', items: [{ key }] },
  })
  const change = await api.plan('Clean up', [
    remove('reports/storage-cost-summary.csv'),
    remove('raw-iot-tiny/device-00/msg-0000.json'),
  ])
  await agent.ask('Clean up')
  await agent.send(1, 'approval_request', {
    id: 'approval-3',
    tool: 'propose_change',
    reason: 'Clean up',
    preview: '',
    change,
  })
  await expect(button(page, 'allow-once')).toContainText('执行 2 步')
  await card(page).getByRole('checkbox', { name: '执行第 1 步' }).uncheck()
  await expect(button(page, 'allow-once')).toContainText('执行 1 步')
  await button(page, 'allow-once').click()
  await expect(card(page)).toHaveCount(0)
  expect(await agent.decisions()).toEqual([{ id: 'approval-3', decision: 'allow-once', drop: [0] }])
  await agent.finish(1)
})

test('a session-grantable action can be allowed for the session', async ({ page }) => {
  await agent.ask('Import a local connection')
  await agent.send(1, 'approval_request', {
    id: 'approval-2',
    tool: 'manage_connections',
    reason: 'Import discovered credentials',
    preview: 'import aws-default (us-east-1)',
    sessionGrant: 'connections:import',
  })
  await expect(card(page)).toContainText('import aws-default (us-east-1)')
  await button(page, 'allow-session').click()
  expect(await agent.decisions()).toEqual([{ id: 'approval-2', decision: 'allow-session' }])
  await agent.finish(1)
})

test('a fix card from the agent uses the same dialog', async ({ page, api }) => {
  await agent.ask('Audit')
  await agent.send(1, 'action_card', {
    callId: 'c1',
    card: {
      kind: 'fix',
      connectionId: 'sandbox',
      bucket: 'prod-datalake',
      fix: 'enable_bpa',
      code: 'BPA_INCOMPLETE',
      title: 'Turn on Block Public Access',
      severity: 'critical',
    },
  })
  await agent.finish(1)
  await panel(page).getByRole('button', { name: '查看并修复' }).click()
  await expect(changeDialog(page)).toBeVisible()
  await page.getByTestId('change-confirm').click()
  await expect(changeDialog(page)).toHaveCount(0)
  expect(Object.values((await api.config('prod-datalake')).publicAccessBlock)).not.toContain(false)
})

test('locks the history while it answers, and clears the token count of the old chat', async ({
  page,
}) => {
  await page.route('**/api/sessions', (route) =>
    route.fulfill({
      json: { sessions: [{ id: 'old', title: 'Old chat', updatedAt: '2026-12-27T08:00:00Z' }] },
    }),
  )
  await page.route('**/api/sessions/old', (route) =>
    route.fulfill({
      json: {
        meta: { id: 'old' },
        messages: [
          { role: 'user', content: 'Old question' },
          { role: 'assistant', content: 'Old answer' },
        ],
      },
    }),
  )
  await agent.ask('Hello')
  await agent.send(1, 'usage', { inputTokens: 100, outputTokens: 50 })
  await expect(panel(page).getByTitle('新建对话')).toBeDisabled()
  await expect(panel(page).getByTitle('历史会话')).toBeDisabled()
  await expect(composer(page)).toBeEnabled()
  await agent.finish(1)
  await expect(panel(page).getByText('150 tok')).toBeVisible()
  await panel(page).getByTitle('历史会话').click()
  await panel(page)
    .getByRole('button', { name: /Old chat/ })
    .click()
  await expect(panel(page).getByText('Old answer')).toBeVisible()
  await expect(panel(page).getByText('150 tok')).toHaveCount(0)
})
